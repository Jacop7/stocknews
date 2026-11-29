// Overseas company feed discovery tool (docs/overseas-company-plan.md §2). Usage: node discover.mjs us-domains.json out.jsonl [TICKERS]
// Discovery of overseas company press-release feeds (read-only, polite: robots.txt per host, one request at a time per
// host, 1.5 s between requests to the same host, 8 s timeout, 512 KiB cap). Output: one JSON line per ticker.
import { readFileSync, appendFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(new URL('../../../workers/ai-processing/package.json', import.meta.url));
const robotsParser = require('robots-parser');
const AGENT = 'JudojuNews-OriginalReview/1.0';
const [, , domainsFile, outFile, onlyArg] = process.argv;
const domains = JSON.parse(readFileSync(domainsFile, 'utf8'));
const done = new Set(existsSync(outFile) ? readFileSync(outFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l).ticker) : []);
const only = onlyArg ? new Set(onlyArg.split(',')) : null;
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function get(url) {
  const ctl = AbortSignal.timeout(8000);
  try {
    const res = await fetch(url, { headers: { 'User-Agent': AGENT, Accept: '*/*' }, redirect: 'follow', signal: ctl });
    const reader = res.body?.getReader(); let size = 0; const chunks = [];
    if (reader) while (true) { const { done, value } = await reader.read(); if (done) break; size += value.length; chunks.push(value); if (size > 512 * 1024) { reader.cancel(); break; } }
    return { status: res.status, url: res.url, type: res.headers.get('content-type') ?? '', text: Buffer.concat(chunks).toString('utf8') };
  } catch (e) { return { status: 0, error: String(e.cause?.code ?? e.name) }; }
}
const FEED_PATHS = ['/rss/news-releases.xml', '/rss/pressrelease.aspx', '/news-releases/rss', '/press-releases/rss', '/feed', '/rss'];
function feedInfo(text, host) {
  if (!/<(rss|feed|rdf:RDF)[\s>]/i.test(text.slice(0, 4000))) return null;
  const items = text.split(/<item[\s>]|<entry[\s>]/i).slice(1, 60);
  const links = items.map(i => (i.match(/<link[^>]*>\s*(?:<!\[CDATA\[)?\s*(https?:\/\/[^<\s\]]+)/i)?.[1]) ?? (i.match(/<link[^>]*href="(https?:\/\/[^"]+)"/i)?.[1])).filter(Boolean);
  const dates = items.map(i => Date.parse((i.match(/<(pubDate|updated|published|dc:date)[^>]*>([^<]+)</i)?.[2] ?? '').trim())).filter(Number.isFinite);
  const same = links.filter(l => { try { return new URL(l).hostname === host; } catch { return false; } }).length;
  return { items: items.length, links: links.length, sameHost: same, newest: dates.length ? new Date(Math.max(...dates)).toISOString().slice(0, 10) : null, title: (text.match(/<title[^>]*>\s*(?:<!\[CDATA\[)?([^<\]]{0,80})/i)?.[1] ?? '').trim() };
}
async function probeHost(host) {
  const out = { host, feeds: [] };
  const rb = await get(`https://${host}/robots.txt`);
  if (rb.status === 0) { out.error = rb.error; return out; }
  if (new URL(rb.url).hostname !== host) out.robotsRedirect = new URL(rb.url).hostname;
  const robots = robotsParser(`https://${host}/robots.txt`, rb.status === 200 ? rb.text : '');
  out.sitemaps = robots.getSitemaps().slice(0, 5);
  const allowed = p => robots.isAllowed(`https://${host}${p}`, AGENT) !== false;
  if (!allowed('/')) out.rootDisallowed = true;
  await sleep(1500);
  const home = allowed('/') ? await get(`https://${host}/`) : { status: -1 };
  out.home = home.status; if (home.url) out.homeFinal = new URL(home.url).hostname;
  if (home.status === 403 || /just a moment|cf-chl|captcha/i.test(home.text ?? '')) out.blocked = true;
  out.homeTitle = (home.text?.match(/<title[^>]*>([^<]{0,90})/i)?.[1] ?? '').trim();
  const announced = [...(home.text ?? '').matchAll(/<link[^>]+type="application\/(?:rss|atom)\+xml"[^>]*>/gi)].map(m => m[0].match(/href="([^"]+)"/i)?.[1]).filter(Boolean).slice(0, 3);
  const candidates = [...new Set([...announced.map(h => { try { return new URL(h, `https://${host}/`).href; } catch { return null; } }).filter(Boolean), ...FEED_PATHS.map(p => `https://${host}${p}`)])];
  for (const url of candidates) {
    const u = new URL(url);
    if (u.hostname !== host || !allowed(u.pathname + u.search)) continue;
    await sleep(1500);
    const r = await get(url);
    if (r.status !== 200 || !r.text) continue;
    const finalHost = new URL(r.url).hostname; const info = feedInfo(r.text, finalHost);
    if (info) { out.feeds.push({ url, final: r.url, ...info }); if (info.items >= 3 && out.feeds.length >= 2) break; }
  }
  return out;
}
const PREFIX = ['investors.', 'investor.', 'ir.', 'news.', 'newsroom.', 'media.', 'press.', 'www.'];
async function probeTicker(ticker, domain) {
  const res = { ticker, domain, hosts: [] };
  for (const p of PREFIX) {
    const host = p + domain;
    const r = await probeHost(host);
    if (r.error === 'ENOTFOUND') continue;
    res.hosts.push(r);
  }
  return res;
}
const queue = Object.entries(domains).filter(([t]) => !done.has(t) && (!only || only.has(t)));
let i = 0; const keep = setInterval(() => {}, 1000);
const withLimit = (p, t, d) => Promise.race([p, new Promise(r => setTimeout(() => r({ ticker: t, domain: d, hosts: [], timeout: true }), 150000))]);
await Promise.all(Array.from({ length: 10 }, async () => {
  while (i < queue.length) { const [t, d] = queue[i++]; const r = await withLimit(probeTicker(t, d), t, d); appendFileSync(outFile, JSON.stringify(r) + '\n'); }
}));
clearInterval(keep); console.log('done', queue.length);
