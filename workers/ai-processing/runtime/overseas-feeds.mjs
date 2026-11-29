// Overseas company press-release feeds (docs/overseas-company-plan.md rev 3 §3). Only the registered feed paths of an
// enabled OFFICIAL source with `feeds` are read — never the home page or sitemaps — and new same-host items are queued
// as ordinary jobs (each article is then read by the original reader under the usual rules).
// Politeness: robots.txt per request (shared cache) and its crawl delay (at least 5 s between requests to the host), each
// host at most every 4 hours with a fixed per-host offset, one scan in flight per host, at most 4 hosts at a time, a new
// scan started every 20 s (not waiting for the previous one), each scan cut at 60 s and 3 requests. Conditional requests
// (ETag / Last-Modified). 429 and 5xx back off (Retry-After respected in full, at least 4 h → 8 h → 24 h). 401, 403 or 451
// on a feed — or on an article of the host (pipeline) — quarantines the host for good: no feed or article request until it
// is re-verified and released by hand. No browser identity, cookies, sessions or challenge solving.
import robotsParser from 'robots-parser';
import { createHash } from 'node:crypto';
import { urlKey, sourceGrant, fetchGrant, day, forbiddenPath, feedPathOk } from './contracts.mjs';
import { parseFeed, AGENT } from './company-feeds.mjs';

export const EVERY = 4 * 3600_000, DISPATCH = 20_000, CONCURRENCY = 4, SCAN_LIMIT = 60_000, MAX_REQUESTS = 3, MAX_LINKS = 20;
export const FIRST_WINDOW = 48 * 3600_000, WINDOW = 7 * day, BACKOFF = [4 * 3600_000, 8 * 3600_000, 24 * 3600_000];
const SKEW = 3600_000, GAP = 5000, FEED_BYTES = 4 * 1024 * 1024, MAX_DELAY = 60_000, REQUEST_MS = 8000;
const DENIED = new Set([401, 403, 451]);
const QUARANTINE_AT = Number.MAX_SAFE_INTEGER;

// Root, sitemap and compressed paths are never requested or queued (shared with the config check in contracts.mjs).
export { forbiddenPath, feedPathOk };

// A fixed offset per host in [0, 4 h − 15 min), so the hosts do not all come due together and every first scan of a
// fresh start (with the dispatch lag) falls inside four hours.
export const SPREAD = EVERY - 15 * 60_000;
export function offsetOf(host) { return parseInt(createHash('sha256').update(host).digest('hex').slice(0, 8), 16) % SPREAD; }

export function overseasHosts(config, at) {
  return config.sources.filter(s => s.kind === 'OFFICIAL' && s.status === 'ENABLED' && !s.revokedAt && Array.isArray(s.feeds) && s.feeds.length
    && sourceGrant(config, `https://${s.host}/`, at)).map(s => ({ host: s.host, feeds: s.feeds.filter(feedPathOk).slice(0, MAX_REQUESTS), issuerId: s.issuerId, country: s.country }));
}

export function ensureOverseasTables(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS overseas_feeds(host TEXT PRIMARY KEY,next_at INTEGER NOT NULL,state TEXT NOT NULL,fails INTEGER NOT NULL DEFAULT 0,
    validators TEXT NOT NULL DEFAULT '{}',last_ok INTEGER,found INTEGER NOT NULL DEFAULT 0,requests INTEGER NOT NULL DEFAULT 0,updated_at INTEGER NOT NULL,
    stats TEXT NOT NULL DEFAULT '{}',reason TEXT) STRICT`);
  const columns = db.prepare('PRAGMA table_info(overseas_feeds)').all().map(c => c.name);
  if (!columns.includes('stats')) db.exec("ALTER TABLE overseas_feeds ADD COLUMN stats TEXT NOT NULL DEFAULT '{}'");
  if (!columns.includes('reason')) db.exec('ALTER TABLE overseas_feeds ADD COLUMN reason TEXT');
}
export function isQuarantined(db, host) {
  ensureOverseasTables(db);
  return db.prepare("SELECT 1 FROM overseas_feeds WHERE host=? AND state='QUARANTINED'").get(host) !== undefined;
}
// Durable quarantine (feed or article refusal). Released only by hand after re-verification.
export function quarantine(db, host, at, reason) {
  ensureOverseasTables(db);
  db.prepare(`INSERT INTO overseas_feeds(host,next_at,state,updated_at,reason) VALUES (?,?,'QUARANTINED',?,?)
    ON CONFLICT(host) DO UPDATE SET state='QUARANTINED',next_at=excluded.next_at,updated_at=excluded.updated_at,reason=excluded.reason`).run(host, QUARANTINE_AT, at, reason);
}
const kstDay = at => new Date(at + 9 * 3600_000).toISOString().slice(0, 10);

export function createOverseasFeeds({ transport, store, now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)), signal }) {
  ensureOverseasTables(store.db);
  const db = store.db;
  const row = host => db.prepare('SELECT * FROM overseas_feeds WHERE host=?').get(host);
  const put = (host, fields) => {
    const at = now(), old = row(host);
    const next = { next_at: 0, state: 'NEW', fails: 0, validators: '{}', last_ok: null, found: 0, requests: 0, stats: '{}', reason: null, ...old, ...fields, updated_at: at };
    // A quarantine is terminal: nothing written here (a scan in flight finishing later) can lift it.
    db.prepare(`INSERT INTO overseas_feeds(host,next_at,state,fails,validators,last_ok,found,requests,updated_at,stats,reason) VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(host) DO UPDATE SET
        next_at=CASE WHEN overseas_feeds.state='QUARANTINED' THEN overseas_feeds.next_at ELSE excluded.next_at END,
        state=CASE WHEN overseas_feeds.state='QUARANTINED' THEN 'QUARANTINED' ELSE excluded.state END,
        reason=CASE WHEN overseas_feeds.state='QUARANTINED' THEN overseas_feeds.reason ELSE excluded.reason END,
        fails=excluded.fails,validators=excluded.validators,last_ok=excluded.last_ok,found=excluded.found,requests=excluded.requests,
        updated_at=excluded.updated_at,stats=excluded.stats`)
      .run(host, next.next_at, next.state, next.fails, next.validators, next.last_ok, next.found, next.requests, next.updated_at, next.stats, next.reason);
  };
  // Per-host counts for the current KST day (requests, 200, 304, denied, limited, links) — canary evidence (§8).
  const count = (host, key, n = 1) => {
    const r = row(host), today = kstDay(now());
    let stats = {}; try { stats = JSON.parse(r?.stats ?? '{}'); } catch { stats = {}; }
    if (stats.day !== today) stats = { day: today };
    stats[key] = (stats[key] ?? 0) + n;
    db.prepare('UPDATE overseas_feeds SET stats=? WHERE host=?').run(JSON.stringify(stats), host);
  };
  // First due time of a host never seen: first sighting plus its offset (under 4 h − 15 min away).
  const firstDue = (host, at) => at + offsetOf(host);
  // Any retained refusal of an article of the host (the pipeline also quarantines at once; this covers older records).
  const articleDenied = host => Boolean(db.prepare(`SELECT 1 FROM events e JOIN jobs j ON j.id=e.job_id WHERE e.reason='ACCESS_DENIED'
    AND (json_extract(j.payload,'$.fetchUrl') LIKE ? OR json_extract(j.payload,'$.fetchUrl') LIKE ?) LIMIT 1`).get(`https://${host}/%`, `https://${host}?%`));

  function due(config, at, busy) {
    let best = null, bestAt = Infinity;
    for (const h of overseasHosts(config, at)) {
      if (busy.has(h.host)) continue;
      const r = row(h.host);
      if (r?.state === 'QUARANTINED') continue;
      const when = r ? r.next_at : firstDue(h.host, at);
      if (!r) put(h.host, { next_at: when, state: 'NEW' });
      if (when <= at && when < bestAt) { best = h; bestAt = when; }
    }
    return best;
  }

  // One scan of one host. Returns { host, state, requests, links }.
  async function scan(source, loadConfig) {
    const { host } = source, at = now(), origin = `https://${host}`, started = now();
    if (isQuarantined(db, host)) return { host, state: 'QUARANTINED', requests: 0, links: [] };
    put(host, { next_at: at + EVERY, state: 'RUNNING' });
    if (articleDenied(host)) { quarantine(db, host, at, 'ARTICLE_DENIED'); return { host, state: 'QUARANTINED', requests: 0, links: [] }; }
    const deadline = AbortSignal.any([AbortSignal.timeout(SCAN_LIMIT), ...(signal ? [signal] : [])]);
    const remaining = () => SCAN_LIMIT - (now() - started);
    let requests = 0, rules = null, gap = GAP;
    const granted = url => { try { const u = new URL(url); return u.protocol === 'https:' && u.hostname === host && !u.port && Boolean(fetchGrant(loadConfig(), url, now())); } catch { return false; } };
    const allowed = url => granted(url) && (!rules || rules.isAllowed(url, AGENT) !== false);
    async function get(url, maxBytes, headers = {}) {
      if (requests >= MAX_REQUESTS || deadline.aborted || !allowed(url) || isQuarantined(db, host)) return null;
      let slot = store.reserveHost(host, now(), gap);
      if (!slot.allowed) {
        const wait = slot.nextAt - now();
        // The wait and the request must both fit in what is left of the 60 s scan.
        if (wait + REQUEST_MS > remaining()) return null;
        await sleep(Math.max(0, wait)); if (deadline.aborted) return null;
        slot = store.reserveHost(host, now(), gap); if (!slot.allowed) return null;
      }
      if (REQUEST_MS > remaining()) return null;
      requests++; count(host, 'requests');
      const r = await transport(url, { timeoutMs: REQUEST_MS, maxBytes, signal: AbortSignal.any([AbortSignal.timeout(REQUEST_MS), deadline]), requestHeaders: headers,
        authorize: () => allowed(url) && loadConfig().readOriginals && !isQuarantined(db, host) });
      count(host, r.status === 200 ? 'ok' : r.status === 304 ? 'notModified' : DENIED.has(r.status) ? 'denied' + r.status : r.status === 429 ? 'limited' : 'other');
      return r;
    }
    // A host quarantined while this scan was in flight gives no links (and its row stays quarantined).
    const finish = (state, fields, links = []) => { put(host, { state, requests, ...fields });
      return isQuarantined(db, host) ? { host, state: 'QUARANTINED', requests, links: [] } : { host, state, requests, links }; };
    const deny = reason => { put(host, { requests }); quarantine(db, host, now(), reason); return { host, state: 'QUARANTINED', requests, links: [] }; };
    const backoff = (r, old) => {
      const fails = (old?.fails ?? 0) + 1, base = BACKOFF[Math.min(fails - 1, BACKOFF.length - 1)];
      // A delay in seconds too large to represent means "never again by itself", not the default.
      const raw = String(r?.retryAfter ?? '').trim();
      if (/^\d+$/.test(raw) && !Number.isSafeInteger(Number(raw) * 1000)) return { fails, next_at: QUARANTINE_AT };
      const retry = /^\d+$/.test(raw) ? Number(raw) : NaN, retryMs = Number.isFinite(retry) ? retry * 1000 : (Date.parse(raw) - now());
      // Retry-After is respected in full (never shortened); a value too large for the clock means never again by itself.
      const wait = Math.max(base, Number.isFinite(retryMs) ? retryMs : 0);
      return { fails, next_at: Number.isSafeInteger(Math.ceil(now() + wait)) ? Math.ceil(now() + wait) : QUARANTINE_AT };
    };
    try {
      const old = row(host);
      // robots.txt (shared with the original reader's cache) and its crawl delay.
      const stored = store.loadRobots(origin, at);
      if (stored && stored.until > at) {
        rules = robotsParser(origin + '/robots.txt', stored.body); gap = Math.max(GAP, stored.delay ?? 0);
        if (gap > MAX_DELAY) return finish('CRAWL_DELAY_LONG', { next_at: at + day });
      } else {
        const r = await get(origin + '/robots.txt', 65536);
        if (!r) return finish('NOT_REACHED', { next_at: at + EVERY });
        if (DENIED.has(r.status)) return deny('ROBOTS_DENIED');
        if (r.status === 429 || r.status >= 500) return finish('BACKOFF', backoff(r, old));
        if (r.status !== 200 && ![404, 410].includes(r.status)) return finish('ROBOTS_UNAVAILABLE', { next_at: at + EVERY });
        if (r.status === 200 && !/^text\/plain(?:;|$)/i.test(r.contentType ?? '')) return finish('ROBOTS_UNREADABLE', { next_at: at + EVERY });
        const body = r.status === 200 && r.body ? r.body.toString('utf8') : '';
        rules = robotsParser(origin + '/robots.txt', body);
        const delay = (rules.getCrawlDelay(AGENT) ?? 0) * 1000;
        store.saveRobots(origin, { body, delay, until: at + day });
        if (delay > MAX_DELAY) return finish('CRAWL_DELAY_LONG', { next_at: at + day });
        gap = Math.max(GAP, delay);
        // The site's crawl delay applies from this request on (the robots.txt reservation used 5 s).
        store.reserveHost(host, now(), gap, true);
      }
      const validators = JSON.parse(old?.validators ?? '{}');
      const since = at - (old?.last_ok ? WINDOW : FIRST_WINDOW), until = at + SKEW, found = new Map();
      let any = false;
      for (const path of source.feeds.filter(feedPathOk)) {
        if (found.size >= MAX_LINKS) break;
        const url = origin + path;
        if (!allowed(url)) continue;
        const v = validators[path] ?? {}, headers = {};
        if (v.etag) headers['If-None-Match'] = v.etag;
        if (v.lastModified) headers['If-Modified-Since'] = v.lastModified;
        const r = await get(url, FEED_BYTES, headers);
        if (!r) continue;
        if (DENIED.has(r.status)) return deny('FEED_DENIED');
        if (r.status === 429 || r.status >= 500) return finish('BACKOFF', backoff(r, old));
        if (r.status === 304) { any = true; continue; }
        if (r.status !== 200 || !r.body) continue;
        any = true;
        validators[path] = { ...(r.etag ? { etag: String(r.etag).slice(0, 200) } : {}), ...(r.lastModified ? { lastModified: String(r.lastModified).slice(0, 200) } : {}) };
        const feed = parseFeed(r.body.toString('utf8'));
        if (feed.kind === 'INDEX' || feed.kind === 'UNKNOWN') continue;
        for (const item of feed.items) {
          let u;
          try {
            // The raw link is checked before URL parsing (which would turn a backslash into a slash).
            if (typeof item.url !== 'string' || !/^[\x21-\x7e]+$/.test(item.url) || item.url.includes('\\')) continue;
            // Its raw path too (dot segments, encoded root or sitemap), before normalization.
            const rawPath = /^https?:\/\//i.test(item.url) ? (item.url.replace(/^https?:\/\/[^/?#]*/i, '').split(/[?#]/)[0] || '/') : item.url.split(/[?#]/)[0];
            if (forbiddenPath(rawPath)) continue;
            const parsed = new URL(item.url, origin);
            if (parsed.protocol === 'http:' && parsed.hostname === host && !parsed.port) parsed.protocol = 'https:';
            if (forbiddenPath(parsed.pathname) || source.feeds.includes(parsed.pathname + parsed.search)) continue;
            u = urlKey(parsed.href);
          } catch { continue; }
          if (!allowed(u) || item.at === null || item.at < since || item.at > until) continue;
          if (found.size < MAX_LINKS && !found.has(u)) found.set(u, { title: item.title ?? '', at: item.at });
        }
      }
      if (!any) return finish('FEED_ERROR', { next_at: at + EVERY, fails: (old?.fails ?? 0) + 1 });
      const links = [...found].map(([url, item]) => ({ sourceId: 'overseas:' + host, url, title: String(item.title).slice(0, 300), publishedAt: item.at, lastSeen: at, expiresAt: at + WINDOW }));
      if (links.length) count(host, 'links', links.length);
      return finish(links.length ? 'FOUND' : 'NO_RECENT', { next_at: at + EVERY, fails: 0, last_ok: at, found: links.length, validators: JSON.stringify(validators) }, links);
    } catch {
      return finish('FAILED', { next_at: at + EVERY, fails: (row(host)?.fails ?? 0) + 1 });
    }
  }

  // Fixed-rate dispatcher: every 20 s at most one due host is started; at most 4 in flight, one per host.
  function start({ loadConfig, importLinks, log, every = DISPATCH }) {
    const busy = new Set();
    return (async () => {
      while (!signal?.aborted) {
        try {
          const config = loadConfig();
          if (config.readOriginals && busy.size < CONCURRENCY) {
            const source = due(config, now(), busy);
            if (source) {
              busy.add(source.host);
              scan(source, loadConfig).then(out => {
                log({ event: 'AI_OVERSEAS_FEED', host: out.host, state: out.state, requests: out.requests, links: out.links.length, ...(out.links.length ? importLinks(out.links) : {}) });
              }).catch(() => log({ event: 'AI_OVERSEAS_FEED_FAILED', host: source.host })).finally(() => busy.delete(source.host));
            }
          }
        } catch { log({ event: 'AI_OVERSEAS_FEED_FAILED' }); }
        await sleep(every).catch(() => {});
      }
    })();
  }

  // Canary evidence (§8), limited to the hosts enabled now: states, due backlog, quarantined hosts, today's per-host counts.
  function status(config, at = now()) {
    const enabled = new Set(overseasHosts(config, at).map(h => h.host));
    const rows = db.prepare('SELECT host,state,next_at,stats,reason FROM overseas_feeds').all().filter(r => enabled.has(r.host));
    const today = kstDay(at), states = {}, totals = { requests: 0, ok: 0, notModified: 0, denied401: 0, denied403: 0, denied451: 0, limited: 0, other: 0, links: 0 };
    let dueCount = 0, oldest = null;
    const hosts = [], seen = new Set();
    for (const r of rows) {
      seen.add(r.host);
      states[r.state] = (states[r.state] ?? 0) + 1;
      if (r.state !== 'QUARANTINED' && r.next_at <= at) { dueCount++; oldest = oldest === null ? r.next_at : Math.min(oldest, r.next_at); }
      let s = {}; try { s = JSON.parse(r.stats); } catch { s = {}; }
      const todays = s.day === today ? s : {};
      for (const k of Object.keys(totals)) totals[k] += todays[k] ?? 0;
      // Every enabled host is listed, active today or not (canary evidence for each one).
      hosts.push({ host: r.host, state: r.state, nextAt: r.next_at, ...Object.fromEntries(Object.keys(totals).map(k => [k, todays[k] ?? 0])) });
    }
    for (const host of enabled) if (!seen.has(host)) { states.NEW = (states.NEW ?? 0) + 1; hosts.push({ host, state: 'NEW', nextAt: null, ...Object.fromEntries(Object.keys(totals).map(k => [k, 0])) }); }
    return { enabled: enabled.size, states, due: dueCount, oldestDueMs: oldest === null ? null : at - oldest, quarantined: rows.filter(r => r.state === 'QUARANTINED').map(r => ({ host: r.host, reason: r.reason })),
      today: totals, hosts: hosts.sort((a, b) => a.host.localeCompare(b.host)) };
  }
  return { scan, due, start, status };
}
