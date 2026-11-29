// Federal Register documents (docs/federal-register-plan.md, owner 2026-11-30): once an hour the official API
// (https://www.federalregister.gov/api/v1/documents.json) is read for documents of the listed agencies published in the
// last 2 days. A document is queued when it is a rule or proposed rule of a core agency (BIS, ITA, USTR, OFAC), a
// presidential document whose title has a trade or industry word (so a commemorative proclamation is not), or when its
// title or abstract names a policy of the reviewed policy → sector table. Only its
// full-text HTML (/documents/full_text/html/...) is queued; the original reader reads it under the usual rules.
// Politeness: robots.txt (its search paths are never requested), one API request per hour, 429 / 5xx back off (Retry-After
// in full, at least 1 hour), a redirect (the site's unblock page) backs off a day, 401 / 403 / 451 quarantines the host.
import robotsParser from 'robots-parser';
import { readFileSync } from 'node:fs';
import { sourceGrant, hostExcluded, FR_HOST, FR_PATH, day } from './contracts.mjs';
import { isQuarantined, quarantine } from './overseas-feeds.mjs';
import { policyLinks } from './sector-links.mjs';
import { retryAfterTime } from '../../../scripts/providers/public-watch.mjs';

export const FR_EVERY = 3600_000, FR_BACKOFF = 3600_000, FR_DAYS = 2, MAX_LINKS = 20, KEEP = 10 * day;
const AGENT_TOKEN = 'JudojuNews-OriginalReview', REQUEST_MS = 15_000, API_BYTES = 4 * 1024 * 1024, DENIED = new Set([401, 403, 451]);
let plan = null;
export function frPlan(text) {
  const p = JSON.parse(text ?? readFileSync(new URL('../../../data/federal-register.json', import.meta.url), 'utf8'));
  const words = (p.presidentialTitleWords ?? []).map(w => new RegExp('(?<![a-z0-9])' + String(w).toLowerCase().split(/\s+/).join('\\s+') + '(?![a-z0-9])'));
  return { issuerId: p.issuerId, agencies: p.agencies.filter(a => /^[a-z0-9-]{2,80}$/.test(a)), core: new Set(p.coreAgencies), coreTypes: new Set(p.coreTypes),
    presidential: title => words.some(re => re.test(String(title ?? '').toLowerCase())) };
}
const thePlan = () => (plan ??= frPlan());
export function ensureFrTables(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS fr_state(id INTEGER PRIMARY KEY CHECK(id=1),next_at INTEGER NOT NULL,state TEXT NOT NULL,fails INTEGER NOT NULL DEFAULT 0,
      last_ok INTEGER,found INTEGER NOT NULL DEFAULT 0,updated_at INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS fr_seen(number TEXT PRIMARY KEY,url TEXT NOT NULL,title TEXT NOT NULL,published_at INTEGER NOT NULL,expires_at INTEGER NOT NULL) STRICT;`);
}
// The API record of a queued document (title, publication date): the full text carries neither in a form the reader trusts.
export function frRecord(db, url) {
  ensureFrTables(db);
  const r = db.prepare('SELECT title,published_at FROM fr_seen WHERE url=?').get(url);
  return r ? { title: r.title, publishedAt: new Date(r.published_at).toISOString() } : null;
}
export function frSource(config, at) {
  const s = (config.sources ?? []).find(x => x.host === FR_HOST);
  return s && s.federalRegister === true && s.kind === 'OFFICIAL' && s.status === 'ENABLED' && !s.revokedAt && (s.expiresAt === null || Date.parse(s.expiresAt) > at)
    && !hostExcluded(config, FR_HOST) ? s : null;
}
export function apiUrl(at, p = thePlan()) {
  const since = new Date(at - FR_DAYS * day).toISOString().slice(0, 10);
  const q = ['per_page=200', 'order=newest', `conditions[publication_date][gte]=${since}`,
    ...['title', 'abstract', 'document_number', 'publication_date', 'type', 'agencies'].map(f => `fields[]=${f}`),
    ...p.agencies.map(a => `conditions[agencies][]=${a}`)];
  return `https://${FR_HOST}/api/v1/documents.json?` + q.join('&');
}
// 00:00 in New York on a calendar date, as UTC milliseconds (the hour that formats as midnight there).
const NY = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23', hour: '2-digit' });
export function easternMidnight(date) {
  for (const h of ['04', '05']) { const t = Date.parse(`${date}T${h}:00:00Z`); if (NY.format(t) === '00') return t; }
  return Date.parse(`${date}T05:00:00Z`);
}
// Which API results are queued (pure; tested).
export function selectDocuments(results, p = thePlan(), links = policyLinks()) {
  const out = [];
  for (const d of Array.isArray(results) ? results : []) {
    const number = String(d?.document_number ?? ''), date = String(d?.publication_date ?? '');
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
    if (!m || !/^(?:[A-Z]\d-)?\d{4}-\d{4,6}$/.test(number)) continue;
    const path = `/documents/full_text/html/${m[1]}/${m[2]}/${m[3]}/${number}.html`;
    if (!FR_PATH.test(path)) continue;
    const slugs = (Array.isArray(d.agencies) ? d.agencies : []).map(a => String(a?.slug ?? ''));
    const core = p.coreTypes.has(d.type) && slugs.some(s => p.core.has(s)) && (d.type !== 'Presidential Document' || p.presidential(d.title));
    const text = `${d.title ?? ''}\n${d.abstract ?? ''}`;
    const policy = links.policies.some(pol => pol.terms.some(match => match(text)));
    if (!core && !policy) continue;
    // Publication date at 00:00 Eastern (04:00 UTC in daylight-saving time, else 05:00); documents go on public inspection before that.
    out.push({ number, url: `https://${FR_HOST}${path}`, title: String(d.title ?? '').slice(0, 300), publishedAt: easternMidnight(date) });
  }
  return out;
}

export function createFederalRegister({ transport, store, now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)), signal }) {
  const db = store.db;
  ensureFrTables(db);
  const row = () => db.prepare('SELECT * FROM fr_state WHERE id=1').get();
  const put = fields => {
    const next = { next_at: 0, state: 'NEW', fails: 0, last_ok: null, found: 0, ...row(), ...fields, updated_at: now() };
    db.prepare(`INSERT INTO fr_state(id,next_at,state,fails,last_ok,found,updated_at) VALUES (1,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      next_at=excluded.next_at,state=excluded.state,fails=excluded.fails,last_ok=excluded.last_ok,found=excluded.found,updated_at=excluded.updated_at`)
      .run(next.next_at, next.state, next.fails, next.last_ok, next.found, next.updated_at);
  };
  const blocked = () => isQuarantined(db, FR_HOST);
  const live = loadConfig => { const c = loadConfig(); return Boolean(c.readOriginals && frSource(c, now()) && !blocked()); };

  async function scan(loadConfig) {
    const at = now(), old = row();
    let requests = 0;
    const finish = (state, fields, links = []) => { put({ state, ...fields }); return { state, requests, links }; };
    const backoff = r => { const until = Math.max(retryAfterTime(r?.retryAfter ?? undefined, now()), now() + FR_BACKOFF);
      store.reserveHost(FR_HOST, now(), until - now(), true); return finish('BACKOFF', { next_at: until, fails: (old?.fails ?? 0) + 1 }); };
    async function get(url, maxBytes) {
      if (!live(loadConfig)) return { stop: 'SOURCE_CHANGED' };
      const slot = store.reserveHost(FR_HOST, now(), 5000);
      if (!slot.allowed) { const wait = slot.nextAt - now(); if (wait > 30_000) return { stop: 'PAUSED' }; await sleep(Math.max(0, wait)); if (!store.reserveHost(FR_HOST, now(), 5000).allowed) return { stop: 'PAUSED' }; }
      requests++;
      return transport(url, { timeoutMs: REQUEST_MS, maxBytes, signal: AbortSignal.any([AbortSignal.timeout(REQUEST_MS), ...(signal ? [signal] : [])]), authorize: () => live(loadConfig) });
    }
    try {
      // robots.txt (shared with the original reader's cache).
      const origin = 'https://' + FR_HOST;
      let stored = store.loadRobots(origin, now());
      if (!stored || stored.until <= now()) {
        const r = await get(origin + '/robots.txt', 262144);
        if (r.stop) return finish(r.stop, { next_at: r.stop === 'PAUSED' ? (old?.next_at ?? at) : at + FR_EVERY });
        if (DENIED.has(r.status)) { quarantine(db, FR_HOST, now(), 'FR_ROBOTS_DENIED'); return finish('QUARANTINED', { next_at: at + FR_EVERY }); }
        if (r.status === 429 || r.status >= 500) return backoff(r);
        if (r.status !== 200 && ![404, 410].includes(r.status)) return finish('ROBOTS_UNAVAILABLE', { next_at: at + FR_EVERY });
        if (r.status === 200 && !/^text\/plain(?:;|$)/i.test(r.contentType ?? '')) return finish('ROBOTS_UNREADABLE', { next_at: at + FR_EVERY });
        stored = { body: r.status === 200 ? r.body.toString('utf8') : '', delay: 0, until: now() + day };
        store.saveRobots(origin, stored);
      }
      const rules = robotsParser(origin + '/robots.txt', stored.body), url = apiUrl(at);
      if (rules.isAllowed(url, AGENT_TOKEN) === false) return finish('ROBOTS_DENIED', { next_at: at + day });
      const r = await get(url, API_BYTES);
      if (r.stop) return finish(r.stop, { next_at: r.stop === 'PAUSED' ? (old?.next_at ?? at) : at + FR_EVERY });
      if (DENIED.has(r.status)) { quarantine(db, FR_HOST, now(), 'FR_DENIED_' + r.status); return finish('QUARANTINED', { next_at: at + FR_EVERY }); }
      if (r.status === 429 || r.status >= 500) return backoff(r);
      // A redirect is the site's unblock page: not followed, retried a day later.
      if ([301, 302, 303, 307, 308].includes(r.status)) return finish('REDIRECTED', { next_at: at + day, fails: (old?.fails ?? 0) + 1 });
      if (r.status !== 200 || !r.body) return finish('HTTP_' + r.status, { next_at: at + FR_EVERY, fails: (old?.fails ?? 0) + 1 });
      const docs = selectDocuments(JSON.parse(r.body.toString('utf8'))?.results);
      const links = [], config = loadConfig();
      for (const d of docs) {
        if (links.length >= MAX_LINKS) break;
        if (db.prepare('SELECT 1 FROM fr_seen WHERE number=?').get(d.number)) continue;
        if (!sourceGrant(config, d.url, now()) || rules.isAllowed(d.url, AGENT_TOKEN) === false) continue;
        db.prepare('INSERT OR IGNORE INTO fr_seen VALUES (?,?,?,?,?)').run(d.number, d.url, d.title, d.publishedAt, now() + KEEP);
        links.push({ sourceId: 'federal-register', url: d.url, title: d.title, publishedAt: d.publishedAt, lastSeen: now(), expiresAt: now() + 7 * day });
      }
      db.prepare('DELETE FROM fr_seen WHERE expires_at<=?').run(now());
      return finish(links.length ? 'FOUND' : 'NO_RECENT', { next_at: at + FR_EVERY, fails: 0, last_ok: at, found: links.length }, links);
    } catch {
      return finish('FAILED', { next_at: at + FR_EVERY, fails: (row()?.fails ?? 0) + 1 });
    }
  }
  function due(config, at) {
    if (!config.readOriginals || !frSource(config, at) || blocked()) return false;
    const r = row();
    if (!r) { put({ next_at: at, state: 'NEW' }); return true; }
    return r.next_at <= at;
  }
  function start({ loadConfig, importLinks, log, every = 60_000 }) {
    return (async () => {
      while (!signal?.aborted) {
        try {
          if (due(loadConfig(), now())) {
            const out = await scan(loadConfig);
            log({ event: 'AI_FEDERAL_REGISTER', state: out.state, requests: out.requests, links: out.links.length, ...(out.links.length ? importLinks(out.links) : {}) });
          }
        } catch { log({ event: 'AI_FEDERAL_REGISTER_FAILED' }); }
        await sleep(every).catch(() => {});
      }
    })();
  }
  function status(config, at = now()) {
    if (!frSource(config, at)) return { enabled: false };
    const r = row();
    return { enabled: true, quarantined: blocked(), state: r?.state ?? 'NEW', nextAt: r?.next_at ?? null, lastOk: r?.last_ok ?? null, found: r?.found ?? 0,
      seen: db.prepare('SELECT count(*) n FROM fr_seen').get().n };
  }
  return { scan, due, start, status };
}
