import { lookup } from 'node:dns/promises';
import { parse } from 'parse5';
import { metaRefreshTarget } from './resolver.mjs';
import robotsParser from 'robots-parser';
import { pinnedHttps, publicAddress } from '../../../scripts/providers/probe.mjs';
import { retryAfterTime } from '../../../scripts/providers/public-watch.mjs';
import { urlKey, digest, sourceGrant, fetchGrant, SEC_HOST, SEC_PATH, FR_HOST, FR_PATH } from './contracts.mjs';

const agent = 'JudojuNews-OriginalReview/1.0';
// SEC hosts (docs/sec-edgar-plan.md §3, owner 2026-11-30): the SEC asks automated clients to name themselves with a contact
// email in the User-Agent. The address is read from a private server file at start-up (never logged or committed); without
// it no SEC request is made.
const SEC_HOSTS = new Set([SEC_HOST, 'data.sec.gov']);
const EMAIL = /^[^\s@]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,}$/i;
let secAgent = null;
export function setSecContact(email) { secAgent = typeof email === 'string' && EMAIL.test(email.trim()) ? 'JudojuNews/1.0 ' + email.trim() : null; return secAgent !== null; }
export const secContactSet = () => secAgent !== null;
// The robots.txt product token for a URL: SEC hosts see the JudojuNews agent, others JudojuNews-OriginalReview.
export const robotsAgentFor = url => SEC_HOSTS.has(new URL(url).hostname) ? 'JudojuNews' : agent;
// 429 or 5xx from any SEC host pauses every SEC request (docs/sec-edgar-plan.md §3): Retry-After in full, at least 1 hour.
export const SEC_PAUSE = 3600_000;
export function pauseSec(reserveHost, at, retryAt) { const until = Math.max(retryAt, at + SEC_PAUSE); for (const h of SEC_HOSTS) reserveHost(h, at, until - at, true); return until; }
export function agentFor(url) {
  if (!SEC_HOSTS.has(new URL(url).hostname)) return agent;
  if (!secAgent) throw new Error('SEC_CONTACT_REQUIRED');
  return secAgent;
}
const attr = (node, name) => node.attrs?.find(item => item.name === name)?.value ?? '';
const classes = node => attr(node, 'class').split(/\s+/);
const unwanted = new Set(['script', 'style', 'noscript', 'template', 'nav', 'footer', 'header', 'aside', 'form']);
// Broker reports (docs/report-plan.md R6'): tables, figures and drawings are dropped before the text is flattened.
const reportUnwanted = new Set(['table', 'figure', 'svg', 'canvas']);
let dropReportParts = false, inlineSpace = false;
function words(node) {
  if (unwanted.has(node.tagName) || (dropReportParts && reportUnwanted.has(node.tagName))) return '';
  if (node.nodeName === '#text') return node.value;
  // SEC exhibits: a block starts and ends a line, its inline pieces are joined with a space.
  if (inlineSpace) { const inner = (node.childNodes ?? []).map(words).join(' '); return ['p', 'div', 'section', 'article', 'br', 'tr', 'li', 'h1', 'h2', 'h3', 'h4'].includes(node.tagName) ? '\n' + inner + '\n' : inner; }
  return (node.childNodes ?? []).map(words).join(['p', 'div', 'section', 'article', 'br'].includes(node.tagName) ? '\n' : '');
}
const clean = value => typeof value === 'string' ? value.replace(/[ \t\r]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim() : '';

// SEC filing exhibits (docs/sec-edgar-plan.md §3): plain EDGAR HTML without article markup. The whole document text is the
// body, tables (financial statements) are dropped, inline pieces are joined with a space, and the title names the filer.
export function parseSecExhibit(html, fetchedUrl, issuerName) {
  dropReportParts = true; inlineSpace = true;
  try {
    const doc = parse(html), stack = [doc];
    let bodyNode = null;
    while (stack.length && !bodyNode) { const n = stack.pop(); if (n.tagName === 'body') bodyNode = n; else for (const c of n.childNodes ?? []) stack.push(c); }
    const body = clean(words(bodyNode ?? doc).replace(/\u00a0/g, ' '));
    if (body.length < 100) return { state: 'HOLD', reason: 'ARTICLE_BODY_NOT_IDENTIFIED' };
    if (body.length > 40000 || Buffer.byteLength(body, 'utf8') > 60000) return { state: 'HOLD', reason: 'BODY_PARTIAL_LIMIT' };
    const file = new URL(fetchedUrl).pathname.split('/').pop();
    return { state: 'ORIGINAL', url: urlKey(fetchedUrl), title: (String(issuerName ?? '').trim() + ' SEC filing ' + file).trim().slice(0, 500), text: body,
      publishedAt: null, bodyHash: digest(body.normalize('NFKC').replace(/\s+/g, ' ')) };
  } finally { dropReportParts = false; inlineSpace = false; }
}
// Federal Register full text (docs/federal-register-plan.md §3): the whole document, tables kept as lines (an Entity List
// rule names the companies in its table). A rule longer than the body limit keeps its beginning (agency, action, summary,
// dates and the first sections) up to a line boundary, marked as cut; the title is set from the API record by the pipeline.
export const FR_CUT_MARK = '\n[Federal Register text continues; cut at the body limit]';
export function parseFrDocument(html, fetchedUrl) {
  inlineSpace = true;
  try {
    const doc = parse(html), stack = [doc];
    let bodyNode = null;
    while (stack.length && !bodyNode) { const n = stack.pop(); if (n.tagName === 'body') bodyNode = n; else for (const c of n.childNodes ?? []) stack.push(c); }
    let body = clean(words(bodyNode ?? doc).replace(/\u00a0/g, ' '));
    if (body.length < 100) return { state: 'HOLD', reason: 'ARTICLE_BODY_NOT_IDENTIFIED' };
    const limit = 40000 - FR_CUT_MARK.length;
    if (body.length > 40000 || Buffer.byteLength(body, 'utf8') > 60000) {
      let cut = body.slice(0, limit);
      while (Buffer.byteLength(cut, 'utf8') > 60000 - 200) cut = cut.slice(0, Math.floor(cut.length * 0.9));
      const line = cut.lastIndexOf('\n');
      body = (line > limit / 2 ? cut.slice(0, line) : cut) + FR_CUT_MARK;
    }
    const number = FR_PATH.exec(new URL(fetchedUrl).pathname)?.[4] ?? '';
    return { state: 'ORIGINAL', url: urlKey(fetchedUrl), title: ('Federal Register ' + number).trim(), text: body,
      publishedAt: null, bodyHash: digest(body.normalize('NFKC').replace(/\s+/g, ' ')) };
  } finally { inlineSpace = false; }
}
export function parseOriginal(html, fetchedUrl, { report = false } = {}) {
  dropReportParts = report;
  try { return parseOriginalBody(html, fetchedUrl); } finally { dropReportParts = false; }
}
function parseOriginalBody(html, fetchedUrl) {
  const nodes = [parse(html)], meta = new Map(), bodies = [], headings = [], jsonArticles = [];
  let restricted = false;
  while (nodes.length) {
    const node = nodes.pop();
    if (classes(node).some(item => /^(?:paywall|subscription-wall|subscriber-only|login-required)$/i.test(item)) ||
        /^(?:paywall|subscription-wall|login-required)$/i.test(attr(node, 'id'))) restricted = true;
    if (node.tagName === 'meta') meta.set(attr(node, 'property') || attr(node, 'name'), attr(node, 'content'));
    if (node.tagName === 'h1') headings.push(clean(words(node)));
    // US government pages (docs/us-government-sources-plan.md): the Federal Reserve uses div#article, WordPress sites such
    // as whitehouse.gov use .entry-content.
    if (node.tagName === 'article' || attr(node, 'itemprop') === 'articleBody' ||
        /^(?:articleBody|article-view-content-div|newsct_article|article)$/.test(attr(node, 'id')) ||
        classes(node).some(item => /^(?:article-body|article_body|article-content|news_body|entry-content)$/.test(item))) bodies.push(clean(words(node)));
    if (node.tagName === 'script' && attr(node, 'type') === 'application/ld+json') {
      try {
        const raw = JSON.parse((node.childNodes ?? []).map(item => item.value ?? '').join(''));
        const pending = Array.isArray(raw) ? [...raw] : [raw];
        while (pending.length) {
          const item = pending.pop();
          if (item && typeof item === 'object') {
            if ([item['@type']].flat().some(type => ['NewsArticle', 'Article', 'Report'].includes(type))) jsonArticles.push(item);
            if (Array.isArray(item['@graph'])) pending.push(...item['@graph']);
          }
        }
      } catch { /* JSON-LD is data; malformed scripts do not execute. */ }
    }
    if (node.tagName !== 'script') for (const child of node.childNodes ?? []) nodes.push(child);
  }
  const linked = jsonArticles.find(item => typeof item.articleBody === 'string');
  if (restricted || jsonArticles.some(item => item.isAccessibleForFree === false || item.isAccessibleForFree === 'false')) return { state: 'HOLD', reason: 'RESTRICTED_ORIGINAL' };
  if (linked) bodies.push(clean(linked.articleBody));
  const title = clean(meta.get('og:title') || headings[0] || linked?.headline || '');
  const body = bodies.filter(value => value.length >= 100).sort((a, b) => b.length - a.length)[0];
  if (!title || !body) return { state: 'HOLD', reason: 'ARTICLE_BODY_NOT_IDENTIFIED' };
  if (body.length > 40000 || Buffer.byteLength(body, 'utf8') > 60000) return { state: 'HOLD', reason: 'BODY_PARTIAL_LIMIT' };
  const rawDate = meta.get('article:published_time') || meta.get('datePublished') || linked?.datePublished;
  const publishedAt = typeof rawDate === 'string' && /T.*(?:Z|[+-]\d\d:\d\d)$/.test(rawDate) && Number.isFinite(Date.parse(rawDate))
    ? new Date(rawDate).toISOString() : null;
  return { state: 'ORIGINAL', url: urlKey(fetchedUrl), title: title.slice(0, 500), text: body,
    publishedAt, bodyHash: digest(body.normalize('NFKC').replace(/\s+/g, ' ')) };
}

export function createOriginalTransport({ lookupHost = lookup, request = pinnedHttps } = {}) {
  return async (url, { authorize, ...limits }) => {
    urlKey(url); agentFor(url);
    limits.signal.throwIfAborted();
    let abort;
    const cancelled = new Promise((_, reject) => {
      abort = () => reject(new Error('TIMEOUT'));
      limits.signal.addEventListener('abort', abort, { once: true });
    });
    try {
      const answers = await Promise.race([lookupHost(new URL(url).hostname, { all: true }), cancelled]);
      limits.signal.throwIfAborted();
      if (!answers.length || answers.some(item => !publicAddress(item.address))) throw new Error('NON_PUBLIC_DNS');
      if (!authorize()) throw new Error('AUTHORITY_CHANGED');
      return await request(url, { ...limits, resolvedAddresses: answers, userAgent: agentFor(url) });
    } finally { limits.signal.removeEventListener('abort', abort); }
  };
}

export function createOriginalReader({ transport = createOriginalTransport(), now = Date.now, extractPdf,
  loadRobots = () => null, saveRobots = () => {} } = {}) {
  const robots = new Map();
  return async ({ url, redirects = 0, maxRedirects = 4, report = false, loadConfig, expectedConfig, authorize, reserveHost }) => {
    // A broker report (a PDF of several MB from a slow file server) may take 8 MB and 20 s; other originals 2 MB and 8 s.
    const maxBytes = report ? 8 * 1024 * 1024 : 2 * 1024 * 1024, timeoutMs = report ? 20000 : 8000;
    try {
      url = urlKey(url);
      const config = loadConfig(), grant = fetchGrant(config, url, now());
      if (digest(config) !== expectedConfig || !grant || !config.readOriginals || !authorize()) return { state: 'HOLD', reason: 'ORIGINAL_ACCESS_NOT_ENABLED' };
      if (report && grant.kind !== 'REPORT') return { state: 'HOLD', reason: 'REPORT_GRANT_REQUIRED' };
      const origin = new URL(url).origin;
      let cached = robots.get(origin);
      if (!cached || cached.until <= now()) {
        const stored = loadRobots(origin, now());
        if (stored && stored.until > now()) cached = { ...stored, rules: robotsParser(origin + '/robots.txt', stored.body) };
      }
      const preflight = !cached || cached.until <= now();
      const token = robotsAgentFor(url);
      if (!preflight && cached.rules.isAllowed(url, token) === false) return { state: 'HOLD', reason: 'ROBOTS_DENIED' };
      const target = preflight ? origin + '/robots.txt' : url;
      const slot = reserveHost(new URL(target).hostname, now(), Math.max(5000, cached?.delay ?? 0));
      if (!slot.allowed) return { state: 'DEFER', nextAt: slot.nextAt, url, redirects };
      const response = await transport(target, { timeoutMs: preflight ? 8000 : timeoutMs, maxBytes: preflight ? 65536 : maxBytes,
        signal: AbortSignal.timeout(preflight ? 8000 : timeoutMs), authorize: () => authorize() && digest(loadConfig()) === expectedConfig && Boolean(fetchGrant(loadConfig(), url, now())) });
      if (!authorize() || digest(loadConfig()) !== expectedConfig) return { state: 'HOLD', reason: 'AUTHORITY_CHANGED' };
      if (SEC_HOSTS.has(new URL(target).hostname) && (response.status === 429 || response.status >= 500)) {
        return { state: 'HOLD', reason: 'RATE_LIMIT', nextAt: pauseSec(reserveHost, now(), retryAfterTime(response.retryAfter, now())) };
      }
      // The Federal Register (docs/federal-register-plan.md §3): 429 or 5xx pauses the host at least 1 hour, Retry-After in full.
      if (new URL(target).hostname === FR_HOST && (response.status === 429 || response.status >= 500)) {
        const nextAt = Math.max(retryAfterTime(response.retryAfter, now()), now() + SEC_PAUSE);
        reserveHost(FR_HOST, now(), nextAt - now(), true);
        return { state: 'HOLD', reason: 'RATE_LIMIT', nextAt };
      }
      if (response.status === 429 || [401, 403, 451].includes(response.status)) {
        const nextAt = Math.max(retryAfterTime(response.retryAfter, now()), now() + (response.status === 429 ? 900000 : 3600000));
        reserveHost(new URL(target).hostname, now(), nextAt - now(), true);
        return { state: 'HOLD', reason: response.status === 429 ? 'RATE_LIMIT' : 'ACCESS_DENIED', nextAt };
      }
      if (preflight) {
        if (![200, 404, 410].includes(response.status)) return { state: 'HOLD', reason: 'ROBOTS_UNAVAILABLE' };
        if (response.status === 200 && !/^text\/plain(?:;|$)/i.test(response.contentType ?? '')) return { state: 'HOLD', reason: 'ROBOTS_UNREADABLE' };
        const body = response.status === 200 ? response.body.toString('utf8') : '';
        const rules = robotsParser(target, body);
        const denied = rules.isAllowed(url, token) === false;
        const delay = (rules.getCrawlDelay(token) ?? 0) * 1000;
        const record = { body, delay, until: now() + 86400000 };
        robots.set(origin, { ...record, rules }); saveRobots(origin, record);
        reserveHost(new URL(target).hostname, now(), Math.max(5000, delay), true);
        return denied ? { state: 'HOLD', reason: 'ROBOTS_DENIED' } : { state: 'DEFER', nextAt: now() + Math.max(5000, delay), url, redirects };
      }
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        if (redirects >= maxRedirects || !response.location) return { state: 'HOLD', reason: 'REDIRECT_LIMIT' };
        const nextUrl = urlKey(new URL(response.location, url).href);
        const nextGrant = fetchGrant(loadConfig(), nextUrl, now());
        if (!nextGrant || (report && nextGrant.kind !== 'REPORT')) return { state: 'HOLD', reason: 'REDIRECT_SOURCE_UNREGISTERED' };
        return { state: 'DEFER', nextAt: now() + 5000, url: nextUrl, redirects: redirects + 1 };
      }
      if (response.status !== 200) return { state: 'HOLD', reason: 'ORIGINAL_HTTP_' + response.status };
      // Some broker download endpoints send a PDF as a generic binary (application/octet-stream, e.g. 흥국증권 download.do);
      // it is read as a PDF only when the bytes themselves start with the PDF signature.
      const pdfBytes = /^application\/(?:octet-stream|x-download|force-download)(?:;|$)/i.test(response.contentType ?? '') && Buffer.isBuffer(response.body) && response.body.subarray(0, 5).toString('latin1') === '%PDF-';
      if (/application\/pdf/i.test(response.contentType ?? '') || pdfBytes) {
        if (!extractPdf) return { state: 'HOLD', reason: 'PDF_EXTRACTOR_REQUIRED' };
        const result = await extractPdf(response.body);
        // The extractor container answered with a reason (unreadable, too large, killed by its limits): held.
        if (result?.error) return { state: 'HOLD', reason: /^PDF_[A-Z_]+$/.test(result.error) ? result.error : 'PDF_UNREADABLE' };
        if (!result || typeof result.text !== 'string' || result.text.length < 100 || result.text.length > 40000 || Buffer.byteLength(result.text, 'utf8') > 60000) return { state: 'HOLD', reason: 'PDF_TEXT_INVALID' };
        return { state: 'ORIGINAL', url, title: String(result.title ?? '').slice(0, 500), text: result.text,
          publishedAt: result.publishedAt ?? null, pdf: { title: String(result.title ?? '').slice(0, 300), creationDate: String(result.creationDate ?? '').slice(0, 40), pages: Number(result.pages) || 0 }, bodyHash: digest(result.text.normalize('NFKC').replace(/\s+/g, ' ')) };
      }
      if (!/^text\/html(?:;|$)/i.test(response.contentType ?? '')) return { state: 'HOLD', reason: 'UNSUPPORTED_ORIGINAL_TYPE' };
      const charset = /charset\s*=\s*["']?([^;\s"']+)/i.exec(response.contentType)?.[1] ?? 'utf-8';
      const html = new TextDecoder(charset, { fatal: true }).decode(response.body);
      // A report relay page that only refreshes to the document counts as one of the (at most three) moves.
      if (report) {
        const next = metaRefreshTarget(html, url);
        if (next) {
          if (redirects >= maxRedirects) return { state: 'HOLD', reason: 'REDIRECT_LIMIT' };
          const nextUrl = urlKey(next);
          if (!/^https:/i.test(nextUrl) || fetchGrant(loadConfig(), nextUrl, now())?.kind !== 'REPORT') return { state: 'HOLD', reason: 'REDIRECT_SOURCE_UNREGISTERED' };
          return { state: 'DEFER', nextAt: now() + 5000, url: nextUrl, redirects: redirects + 1 };
        }
      }
      if (!report && grant.sec === true && new URL(url).hostname === SEC_HOST && SEC_PATH.test(new URL(url).pathname)) return parseSecExhibit(html, url, grant.issuerName);
      if (!report && grant.fr === true && new URL(url).hostname === FR_HOST && FR_PATH.test(new URL(url).pathname)) return parseFrDocument(html, url);
      return parseOriginal(html, url, { report });
    } catch (error) {
      return { state: 'HOLD', reason: ['NON_PUBLIC_DNS', 'AUTHORITY_CHANGED', 'UNSAFE_URL', 'SEC_CONTACT_REQUIRED'].includes(error.message) ? error.message : 'ORIGINAL_READ_FAILED' };
    }
  };
}
