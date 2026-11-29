// SEC EDGAR current reports (docs/sec-edgar-plan.md, owner 2026-11-30): for each filer of the www.sec.gov source
// (data/sec-filers.json, the planning sheet's US companies) the SEC's own submissions API is read, and a new 8-K with a
// listed item (1.01, 2.01, 2.02, 7.01, 8.01) has its filing index read once to find the press-release exhibit (EX-99.x),
// which is queued as an ordinary job (read later by the original reader under the usual rules). A foreign private issuer's
// 6-K (no items; docs/sec-edgar-plan.md rev 2) is taken the same way: its EX-99.x, else the 6-K document itself.
// Politeness: the SEC contact User-Agent (original.mjs; no request without it), robots.txt of each host, one filer at a
// time with a new one started at most every 15 s, each filer every 2 hours, at most 2 filing indexes per filer scan,
// 1 s between requests to data.sec.gov and 5 s to www.sec.gov (far below the SEC's 10 requests per second). 429 or 5xx
// pauses all SEC requests (Retry-After respected in full, at least 1 hour); 401, 403 or 451 quarantines www.sec.gov for
// good (the overseas quarantine table; released only by hand). The paths /cgi-bin and /search, which robots.txt forbids,
// are never requested.
import robotsParser from 'robots-parser';
import { createHash } from 'node:crypto';
import { sourceGrant, hostExcluded, SEC_HOST, SEC_PATH, day } from './contracts.mjs';
import { isQuarantined, quarantine } from './overseas-feeds.mjs';
import { secContactSet, pauseSec } from './original.mjs';
import { retryAfterTime } from '../../../scripts/providers/public-watch.mjs';
import { parse } from 'parse5';

export const SEC_EVERY = 2 * 3600_000, SEC_DISPATCH = 15_000, SEC_BACKOFF = 3600_000, INDEX_PER_SCAN = 2;
export const FIRST_WINDOW = 48 * 3600_000, WINDOW = 7 * day, ITEMS = new Set(['1.01', '2.01', '2.02', '7.01', '8.01']);
const API = 'data.sec.gov', API_GAP = 1000, SITE_GAP = 5000, REQUEST_MS = 10_000, JSON_BYTES = 8 * 1024 * 1024, INDEX_BYTES = 1024 * 1024, SKEW = 3600_000;
const DENIED = new Set([401, 403, 451]);
const AGENT_TOKEN = 'JudojuNews';
const kstDay = at => new Date(at + 9 * 3600_000).toISOString().slice(0, 10);

export function ensureSecTables(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS sec_filers(cik TEXT PRIMARY KEY,next_at INTEGER NOT NULL,state TEXT NOT NULL,fails INTEGER NOT NULL DEFAULT 0,
      last_ok INTEGER,found INTEGER NOT NULL DEFAULT 0,updated_at INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS sec_seen(accession TEXT PRIMARY KEY,cik TEXT NOT NULL,exhibit TEXT,accepted_at INTEGER,expires_at INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS sec_daily(day TEXT PRIMARY KEY,stats TEXT NOT NULL) STRICT;`);
}
// The SEC acceptance time of an exhibit this scanner found (EDGAR exhibits carry no date of their own): the publication time
// of the document. Null for any other URL (for example a Telegram link to a filing), which then stays held for its date.
export function secAcceptedAt(db, url) {
  ensureSecTables(db);
  const at = db.prepare('SELECT max(accepted_at) at FROM sec_seen WHERE exhibit=?').get(url)?.at;
  return Number.isSafeInteger(at) ? new Date(at).toISOString() : null;
}
export const secOffset = cik => parseInt(createHash('sha256').update('sec:' + cik).digest('hex').slice(0, 8), 16) % SEC_EVERY;
export function secSource(config, at) {
  const s = (config.sources ?? []).find(x => x.host === SEC_HOST);
  return s && s.kind === 'OFFICIAL' && Array.isArray(s.secFilers) && s.status === 'ENABLED' && !s.revokedAt && (s.expiresAt === null || Date.parse(s.expiresAt) > at)
    && !hostExcluded(config, SEC_HOST) && !hostExcluded(config, 'data.sec.gov') ? s : null;
}
// The press-release exhibit of a filing index page: the row whose type is EX-99.1 (else the first EX-99.x; for a 6-K, else
// the 6-K document itself), its link a document of the same filing.
export function exhibitOf(html, cik, accession, form = '8-K') {
  const dir = `/Archives/edgar/data/${Number(cik)}/${accession.replace(/-/g, '')}/`;
  const rows = [], stack = [parse(html)];
  const text = n => n.nodeName === '#text' ? n.value : (n.childNodes ?? []).map(text).join('');
  while (stack.length) {
    const n = stack.pop();
    if (n.tagName === 'tr') {
      const cells = (n.childNodes ?? []).filter(c => c.tagName === 'td');
      const type = cells.map(c => text(c).trim()).find(t => /^EX-99(?:\.\d{1,2})?$/i.test(t) || (form === '6-K' && t === '6-K'));
      const links = []; const inner = [...cells];
      while (inner.length) { const c = inner.pop(); if (c.tagName === 'a') links.push(c.attrs?.find(a => a.name === 'href')?.value ?? ''); for (const k of [...(c.childNodes ?? [])].reverse()) inner.push(k); }
      const href = links.find(h => /\.html?$/i.test(h));
      if (type && href) rows.push({ type: type.toUpperCase(), href });
    }
    // Children in reverse so rows are visited in document order ("first" EX-99.x is the first in the filing).
    for (const c of [...(n.childNodes ?? [])].reverse()) stack.push(c);
  }
  const ok = r => { try { const u = new URL(r.href, 'https://' + SEC_HOST); return u.hostname === SEC_HOST && !u.search && u.pathname.startsWith(dir) && SEC_PATH.test(u.pathname) ? 'https://' + SEC_HOST + u.pathname : null; } catch { return null; } };
  const pick = rows.find(r => r.type === 'EX-99.1' && ok(r)) ?? rows.find(r => r.type.startsWith('EX-99') && ok(r)) ?? rows.find(r => r.type === '6-K' && ok(r));
  return pick ? ok(pick) : null;
}

export function createSecFilings({ transport, store, now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)), signal }) {
  const db = store.db;
  ensureSecTables(db);
  const row = cik => db.prepare('SELECT * FROM sec_filers WHERE cik=?').get(cik);
  const put = (cik, fields) => {
    const old = row(cik), next = { next_at: 0, state: 'NEW', fails: 0, last_ok: null, found: 0, ...old, ...fields, updated_at: now() };
    db.prepare(`INSERT INTO sec_filers(cik,next_at,state,fails,last_ok,found,updated_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(cik) DO UPDATE SET
      next_at=excluded.next_at,state=excluded.state,fails=excluded.fails,last_ok=excluded.last_ok,found=excluded.found,updated_at=excluded.updated_at`)
      .run(cik, next.next_at, next.state, next.fails, next.last_ok, next.found, next.updated_at);
  };
  const count = (key, n = 1) => {
    const today = kstDay(now()); let stats = {};
    try { stats = JSON.parse(db.prepare('SELECT stats FROM sec_daily WHERE day=?').get(today)?.stats ?? '{}'); } catch { stats = {}; }
    stats[key] = (stats[key] ?? 0) + n;
    db.prepare('INSERT INTO sec_daily VALUES (?,?) ON CONFLICT(day) DO UPDATE SET stats=excluded.stats').run(today, JSON.stringify(stats));
  };
  const robots = new Map();
  const blocked = () => isQuarantined(db, SEC_HOST);

  function due(config, at) {
    const source = secSource(config, at);
    if (!source || !config.readOriginals || !secContactSet() || blocked()) return null;
    // While SEC requests are paused (429 / 5xx), no filer is started.
    if ((db.prepare('SELECT next_at FROM host_slots WHERE host=?').get(API)?.next_at ?? 0) > at + 30_000) return null;
    let best = null, bestAt = Infinity;
    for (const f of source.secFilers) {
      const r = row(f.cik), when = r ? r.next_at : at + secOffset(f.cik);
      if (!r) put(f.cik, { next_at: when, state: 'NEW' });
      if (when <= at && when < bestAt) { best = f; bestAt = when; }
    }
    return best;
  }

  // One filer. Returns { cik, state, requests, links }.
  async function scan(filer, loadConfig) {
    const at = now(), old = row(filer.cik);
    let requests = 0;
    const live = () => { const c = loadConfig(); return c.readOriginals && secSource(c, now()) && !blocked(); };
    put(filer.cik, { next_at: at + SEC_EVERY, state: 'RUNNING' });
    const pause = r => pauseSec((...a) => store.reserveHost(...a), now(), retryAfterTime(r?.retryAfter, now()));
    // GET with the per-host gap; null when the gap cannot be had now or the source changed.
    async function get(url, maxBytes) {
      const host = new URL(url).hostname;
      if (!live()) return { stop: 'SOURCE_CHANGED' };
      const rules = await rulesFor(host);
      if (rules === null) return { stop: 'ROBOTS_UNAVAILABLE' };
      if (rules.isAllowed(url, AGENT_TOKEN) === false) return { stop: 'ROBOTS_DENIED' };
      if (!(await slotFor(host))) return { stop: 'PAUSED' };
      requests++; count('requests');
      const r = await transport(url, { timeoutMs: REQUEST_MS, maxBytes, signal: AbortSignal.any([AbortSignal.timeout(REQUEST_MS), ...(signal ? [signal] : [])]),
        authorize: () => Boolean(live()) && (host === API || Boolean(sourceGrant(loadConfig(), url, now()))) });
      count(r.status === 200 ? 'ok' : r.status === 429 ? 'limited' : DENIED.has(r.status) ? 'denied' : 'other');
      if (DENIED.has(r.status)) { quarantine(db, SEC_HOST, now(), 'SEC_DENIED_' + r.status); return { stop: 'QUARANTINED' }; }
      if (r.status === 429 || r.status >= 500) { pause(r); return { stop: 'BACKOFF' }; }
      return r;
    }
    // The per-host gap, waiting at most 30 s for it.
    async function slotFor(host) {
      const gap = host === API ? API_GAP : SITE_GAP;
      let slot = store.reserveHost(host, now(), gap);
      if (slot.allowed) return true;
      const wait = slot.nextAt - now();
      if (wait > 30_000) return false;
      await sleep(Math.max(0, wait));
      return store.reserveHost(host, now(), gap).allowed;
    }
    async function rulesFor(host) {
      const origin = 'https://' + host, cached = robots.get(origin);
      if (cached && cached.until > now()) return cached.rules;
      const stored = store.loadRobots(origin, now());
      if (stored && stored.until > now()) { const rules = robotsParser(origin + '/robots.txt', stored.body); robots.set(origin, { rules, until: stored.until }); return rules; }
      if (!(await slotFor(host))) return null;
      requests++; count('requests');
      const r = await transport(origin + '/robots.txt', { timeoutMs: REQUEST_MS, maxBytes: 262144, signal: AbortSignal.timeout(REQUEST_MS), authorize: () => Boolean(live()) });
      if (DENIED.has(r.status)) { quarantine(db, SEC_HOST, now(), 'SEC_ROBOTS_DENIED'); return null; }
      if (r.status === 429 || r.status >= 500) { pause(r); return null; }
      if (r.status !== 200 && ![404, 410].includes(r.status)) return null;
      if (r.status === 200 && !/^text\/plain(?:;|$)/i.test(r.contentType ?? '')) return null;
      const body = r.status === 200 ? r.body.toString('utf8') : '';
      const record = { body, delay: 0, until: now() + day };
      store.saveRobots(origin, record);
      const rules = robotsParser(origin + '/robots.txt', body);
      robots.set(origin, { rules, until: record.until });
      return rules;
    }
    const finish = (state, fields = {}, links = []) => { put(filer.cik, { state, ...fields }); if (links.length) count('links', links.length); return { cik: filer.cik, state, requests, links }; };
    try {
      const r = await get(`https://${API}/submissions/CIK${filer.cik}.json`, JSON_BYTES);
      // A pause (no slot) keeps the filer due; a backoff waits it out; anything else waits for the next round.
      if (r.stop) return finish(r.stop, { next_at: r.stop === 'PAUSED' ? (old?.next_at ?? at) : r.stop === 'BACKOFF' ? now() + SEC_BACKOFF : at + SEC_EVERY, fails: (old?.fails ?? 0) + (r.stop === 'BACKOFF' ? 1 : 0) });
      if (r.status !== 200 || !r.body) return finish('HTTP_' + r.status, { next_at: at + SEC_EVERY, fails: (old?.fails ?? 0) + 1 });
      const recent = JSON.parse(r.body.toString('utf8'))?.filings?.recent ?? {};
      const since = at - (old?.last_ok ? WINDOW : FIRST_WINDOW), until = at + SKEW, candidates = [];
      const n = Math.min(Array.isArray(recent.accessionNumber) ? recent.accessionNumber.length : 0, 200);
      for (let i = 0; i < n; i++) {
        const accession = recent.accessionNumber[i], when = Date.parse(recent.acceptanceDateTime?.[i]);
        const form = recent.form?.[i];
        if (!['8-K', '6-K'].includes(form) || typeof accession !== 'string' || !/^\d{10}-\d{2}-\d{6}$/.test(accession)) continue;
        if (!Number.isFinite(when) || when < since || when > until) continue;
        const items = String(recent.items?.[i] ?? '').split(',').map(s => s.trim()).filter(Boolean);
        if (form === '8-K' && !items.some(x => ITEMS.has(x))) continue;
        if (db.prepare('SELECT 1 FROM sec_seen WHERE accession=?').get(accession)) continue;
        candidates.push({ accession, when, items, form });
      }
      candidates.sort((a, b) => b.when - a.when);
      const links = [];
      for (const c of candidates.slice(0, INDEX_PER_SCAN)) {
        const index = await get(`https://${SEC_HOST}/Archives/edgar/data/${Number(filer.cik)}/${c.accession.replace(/-/g, '')}/${c.accession}-index.htm`, INDEX_BYTES);
        if (index.stop) { if (['BACKOFF', 'QUARANTINED', 'SOURCE_CHANGED'].includes(index.stop)) break; continue; }
        // A missing index (404/410) is remembered like a filing without an exhibit; other answers are tried next round.
        if ([404, 410].includes(index.status)) { db.prepare('INSERT OR IGNORE INTO sec_seen(accession,cik,exhibit,accepted_at,expires_at) VALUES (?,?,NULL,?,?)').run(c.accession, filer.cik, c.when, now() + WINDOW + day); continue; }
        if (index.status !== 200 || !index.body) continue;
        const exhibit = exhibitOf(index.body.toString('utf8'), filer.cik, c.accession, c.form);
        db.prepare('INSERT OR IGNORE INTO sec_seen(accession,cik,exhibit,accepted_at,expires_at) VALUES (?,?,?,?,?)').run(c.accession, filer.cik, exhibit, c.when, now() + WINDOW + day);
        if (exhibit && sourceGrant(loadConfig(), exhibit, now())) links.push({ sourceId: 'sec:' + filer.cik, url: exhibit,
          title: (c.form === '6-K' ? `${filer.name} 6-K` : `${filer.name} 8-K (Items ${c.items.join(', ')})`).slice(0, 300), publishedAt: c.when, lastSeen: now(), expiresAt: now() + WINDOW });
      }
      db.prepare('DELETE FROM sec_seen WHERE expires_at<=?').run(now());
      return finish(links.length ? 'FOUND' : 'NO_RECENT', { next_at: at + SEC_EVERY, fails: 0, last_ok: at, found: links.length }, links);
    } catch {
      return finish('FAILED', { next_at: at + SEC_EVERY, fails: (row(filer.cik)?.fails ?? 0) + 1 });
    }
  }

  // One filer at a time; a new one at most every 15 s.
  function start({ loadConfig, importLinks, log, every = SEC_DISPATCH }) {
    return (async () => {
      while (!signal?.aborted) {
        try {
          const filer = due(loadConfig(), now());
          if (filer) {
            const out = await scan(filer, loadConfig);
            if (out.links.length || !['NO_RECENT', 'FOUND'].includes(out.state)) log({ event: 'AI_SEC_FILER', cik: out.cik, state: out.state, requests: out.requests, links: out.links.length, ...(out.links.length ? importLinks(out.links) : {}) });
          }
        } catch { log({ event: 'AI_SEC_FAILED' }); }
        await sleep(every).catch(() => {});
      }
    })();
  }

  function status(config, at = now()) {
    const source = secSource(config, at);
    if (!source) return { enabled: 0 };
    const ciks = new Set(source.secFilers.map(f => f.cik)), states = {};
    let dueCount = 0;
    for (const r of db.prepare('SELECT cik,state,next_at FROM sec_filers').all()) {
      if (!ciks.has(r.cik)) continue;
      states[r.state] = (states[r.state] ?? 0) + 1;
      if (r.next_at <= at) dueCount++;
    }
    let today = {}; try { today = JSON.parse(db.prepare('SELECT stats FROM sec_daily WHERE day=?').get(kstDay(at))?.stats ?? '{}'); } catch { today = {}; }
    return { enabled: ciks.size, contact: secContactSet(), quarantined: blocked(), states, due: dueCount, today };
  }
  return { scan, due, start, status };
}
