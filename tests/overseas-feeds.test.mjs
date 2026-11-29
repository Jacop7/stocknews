// Overseas company press-release feeds (docs/overseas-company-plan.md rev 3 §3, §6): registered feed paths only, robots,
// conditional requests, back-off, quarantine, first-scan window, fixed-rate dispatcher, budget cap. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BacklogStore, OVERSEAS_DAILY_CALLS } from '../workers/ai-processing/runtime/store.mjs';
import { createOverseasFeeds, offsetOf, EVERY, CONCURRENCY, BACKOFF, quarantine, isQuarantined } from '../workers/ai-processing/runtime/overseas-feeds.mjs';
import { createBacklogProcessor } from '../workers/ai-processing/runtime/pipeline.mjs';
import { config as backlogConfig } from './backlog-fixtures.mjs';
import { createCompanyFeedDiscovery } from '../workers/ai-processing/runtime/company-feeds.mjs';
import { validateConfig, VERSION } from '../workers/ai-processing/runtime/contracts.mjs';

const day = 86400000, NOW = Date.parse('2026-11-30T03:00:00Z');
const grant = (host, extra = {}) => ({ host, id: 'g-' + host, version: 'v', name: host, status: 'ENABLED', kind: 'OFFICIAL', basis: 'EXPLICIT_INTERNAL_REVIEW',
  publicationAuthorized: false, evidence: ['test'], expiresAt: null, revokedAt: null, retentionDays: 7, provenanceVerified: true, originGroupId: null, newsroomId: null, ownerGroupId: null, ...extra });
const ov = (host, feeds = ['/rss/news.xml']) => grant(host, { feeds, issuerId: 'us-' + host.split('.')[1], country: 'US' });
const config = sources => ({ readOriginals: true, excludedDomains: [], excludedUrls: [], sources });
const rss = items => '<rss><channel>' + items.map(([url, at, title = 't']) => `<item><title>${title}</title><link>${url}</link><pubDate>${new Date(at).toUTCString()}</pubDate></item>`).join('') + '</channel></rss>';

function site(pages) {
  const calls = [];
  const transport = async (url, limits) => {
    calls.push({ url, headers: limits.requestHeaders ?? {} });
    const page = typeof pages[url] === 'function' ? pages[url](limits) : pages[url];
    if (!page) return { status: 404, body: Buffer.alloc(0), contentType: 'text/html' };
    return { status: page.status ?? 200, contentType: page.type ?? 'application/rss+xml', body: Buffer.from(page.body ?? ''), etag: page.etag ?? null, lastModified: page.lastModified ?? null, retryAfter: page.retryAfter ?? null };
  };
  return { transport, calls };
}
async function withStore(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'ov-'));
  const store = new BacklogStore(join(dir, 'p.sqlite'));
  try { return await fn(store); } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
}
const feeds = (store, transport, clock) => createOverseasFeeds({ transport, store, now: () => clock.t, sleep: async ms => { clock.t += ms; } });
const robots = { type: 'text/plain', body: 'User-agent: *\nDisallow: /private\n' };

test('config: feeds, issuer and country are validated; up to 1,500 sources', () => {
  const base = { version: VERSION, mode: 'BACKLOG_ONLY', readOriginals: true, callModels: false, maxDailyCalls: 10, catalog: { version: 'c', sectors: [], entities: [] },
    models: { triage: 'a', draft: 'b', verify: 'c' }, excludedDomains: [], excludedUrls: [] };
  const check = sources => { try { validateConfig({ ...base, sources }); return 'ok'; } catch (e) { return e.message; } };
  assert.equal(check([]), 'ok');
  assert.equal(check([ov('ir.a.com')]), 'ok');
  assert.match(check([ov('ir.a.com', ['//evil.com/x'])]), /INVALID_FEEDS/);
  assert.match(check([ov('ir.a.com', ['https://ir.a.com/x'])]), /INVALID_FEEDS/);
  for (const bad of ['/', '/?x=1', '/sitemap.xml', '/news/sitemap-1.xml', '/feed.xml.gz', '/%73itemap.xml', '/feed.xml%2egz', '/%2f', '/%252f', '/%E0%A4%A', '/%7f', '/%C2%80', '/%252e%252e/', '/a/../', '/a/../feed.xml', '/a/%2e%2e/feed.xml', '/a/./feed.xml']) assert.match(check([ov('ir.a.com', [bad])]), /INVALID_FEEDS/, bad);
  assert.match(check([{ ...ov('ir.a.com'), country: 'XX' }]), /INVALID_COUNTRY/);
  assert.match(check([{ ...ov('ir.a.com'), kind: 'NEWS' }]), /INVALID_OVERSEAS_SOURCE/);
  assert.equal(check(Array.from({ length: 1500 }, (_, i) => grant(`h${i}.example.com`))), 'ok');
  assert.match(check(Array.from({ length: 1501 }, (_, i) => grant(`h${i}.example.com`))), /./);
});

test('a scan reads only the registered feed paths (never / or sitemaps), keeps same-host items, upgrades http, 48 h first window', () => withStore(async store => {
  const host = 'ir.acme.com', clock = { t: NOW };
  const { transport, calls } = site({
    [`https://${host}/robots.txt`]: robots,
    [`https://${host}/rss/news.xml`]: { body: rss([[`https://${host}/news/1`, NOW - 3600_000], [`http://${host}/news/2`, NOW - 7200_000], [`https://other.com/x`, NOW - 3600_000],
      [`https://${host}/news/old`, NOW - 3 * day], [`https://${host}/private/p`, NOW - 3600_000], [`https://${host}/`, NOW - 3600_000],
      [`https://${host}/sitemap.xml`, NOW - 3600_000], [`https://${host}/rss/news.xml`, NOW - 3600_000]]), etag: '"v1"' } });
  const f = feeds(store, transport, clock);
  const out = await f.scan({ host, feeds: ['/rss/news.xml'] }, () => config([ov(host)]));
  assert.equal(out.state, 'FOUND');
  assert.deepEqual(out.links.map(l => l.url).sort(), [`https://${host}/news/1`, `https://${host}/news/2`]);
  assert.deepEqual(calls.map(c => c.url), [`https://${host}/robots.txt`, `https://${host}/rss/news.xml`], 'no home page, no sitemap');
  assert.ok(out.links.every(l => l.sourceId === 'overseas:' + host));
  // Next scan: conditional request, 304 means nothing new; the 7-day window applies after a good scan.
  clock.t += EVERY;
  const { transport: t2, calls: c2 } = site({ [`https://${host}/rss/news.xml`]: { status: 304 } });
  const again = await feeds(store, t2, clock).scan({ host, feeds: ['/rss/news.xml'] }, () => config([ov(host)]));
  assert.equal(again.state, 'NO_RECENT');
  assert.equal(c2[0].headers['If-None-Match'], '"v1"');
}));

test('robots disallowing the feed means no request for it', () => withStore(async store => {
  const host = 'ir.closed.com', clock = { t: NOW };
  const { transport, calls } = site({ [`https://${host}/robots.txt`]: { type: 'text/plain', body: 'User-agent: *\nDisallow: /rss\n' } });
  const out = await feeds(store, transport, clock).scan({ host, feeds: ['/rss/news.xml'] }, () => config([ov(host)]));
  assert.equal(out.state, 'FEED_ERROR');
  assert.deepEqual(calls.map(c => c.url), [`https://${host}/robots.txt`]);
}));

test('429 backs off (Retry-After respected, at least 4 h); 403 on the feed quarantines the host for good', () => withStore(async store => {
  const clock = { t: NOW };
  const a = 'ir.busy.com', b = 'ir.denied.com';
  const { transport } = site({ [`https://${a}/robots.txt`]: robots, [`https://${a}/rss/news.xml`]: { status: 429, retryAfter: String(10 * 3600) },
    [`https://${b}/robots.txt`]: robots, [`https://${b}/rss/news.xml`]: { status: 403 } });
  const f = feeds(store, transport, clock);
  assert.equal((await f.scan({ host: a, feeds: ['/rss/news.xml'] }, () => config([ov(a), ov(b)]))).state, 'BACKOFF');
  const row = store.db.prepare('SELECT next_at,fails FROM overseas_feeds WHERE host=?').get(a);
  assert.ok(row.next_at - clock.t >= 10 * 3600_000 - 60_000 && row.fails === 1);
  assert.equal((await f.scan({ host: b, feeds: ['/rss/news.xml'] }, () => config([ov(a), ov(b)]))).state, 'QUARANTINED');
  clock.t += 30 * day;
  assert.equal(f.due(config([ov(b)]), clock.t, new Set()), null, 'a quarantined host is never due again');
  assert.ok(BACKOFF[0] === 4 * 3600_000);
}));

test('an article of the host refused (ACCESS_DENIED) quarantines the host before any feed request', () => withStore(async store => {
  const host = 'ir.articles.com', clock = { t: NOW };
  store.importLinks([{ url: `https://${host}/news/1`, sourceId: 'overseas:' + host, lastSeen: NOW - 1000, expiresAt: NOW + day }], NOW - 1000);
  const job = store.db.prepare('SELECT id FROM jobs').get();
  store.db.prepare("INSERT INTO events(job_id,state,reason,observed_at) VALUES (?,'HOLD_ORIGINAL','ACCESS_DENIED',?)").run(job.id, NOW - 500);
  const { transport, calls } = site({});
  const out = await feeds(store, transport, clock).scan({ host, feeds: ['/rss/news.xml'] }, () => config([ov(host)]));
  assert.equal(out.state, 'QUARANTINED'); assert.equal(calls.length, 0);
}));

test('the domestic sitemap loop leaves hosts with registered feeds to the overseas loop', () => withStore(async store => {
  const { transport, calls } = site({});
  let t = NOW;
  const discover = createCompanyFeedDiscovery({ transport, store, now: () => t, sleep: async ms => { t += ms; } });
  const out = await discover({ loadConfig: () => config([ov('ir.only-overseas.com')]) });
  assert.equal(out.state, 'IDLE'); assert.equal(calls.length, 0);
}));

test('fixed-rate dispatcher: 326 hosts at 60 s each are all scanned within 4 hours, never more than 4 at once or 2 on a host', () => withStore(async store => {
  const hosts = Array.from({ length: 326 }, (_, i) => `ir.c${i}.com`);
  const cfg = config(hosts.map(h => ov(h)));
  const clock = { t: NOW }, waiting = [];
  let inFlight = 0, maxInFlight = 0; const perHost = new Map(), scanned = new Set(), firstScan = new Map();
  // Every request takes 20 s of fake time (robots + feed = 40 s, plus the same-host gap) — close to the 60 s cap.
  const transport = async url => {
    const host = new URL(url).hostname;
    inFlight++; maxInFlight = Math.max(maxInFlight, inFlight); perHost.set(host, (perHost.get(host) ?? 0) + 1);
    assert.ok(perHost.get(host) <= 1, 'one request in flight per host');
    await new Promise(resolve => waiting.push({ until: clock.t + 20_000, resolve }));
    inFlight--; perHost.set(host, perHost.get(host) - 1);
    if (url.endsWith('/robots.txt')) return { status: 404, body: Buffer.alloc(0), contentType: 'text/plain' };
    if (!scanned.has(host)) firstScan.set(host, clock.t);
    scanned.add(host);
    return { status: 200, contentType: 'application/rss+xml', body: Buffer.from(rss([])) };
  };
  const stop = new AbortController();
  const tick = async ms => {
    clock.t += ms;
    for (const w of waiting.splice(0)) if (w.until <= clock.t) w.resolve(); else waiting.push(w);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    if (clock.t - NOW > 4 * 3600_000 + 5 * 60_000) stop.abort();
  };
  const f = createOverseasFeeds({ transport, store, now: () => clock.t, sleep: tick, signal: stop.signal });
  await f.start({ loadConfig: () => cfg, importLinks: () => ({}), log: () => {}, every: 20_000 });
  // First due times are spread over one 4-hour slot; every host must be scanned once within that slot plus 4 hours.
  assert.equal(scanned.size, 326, `scanned ${scanned.size}`);
  assert.ok(Math.max(...firstScan.values()) - NOW <= 4 * 3600_000, `every host within 4 hours (last at ${(Math.max(...firstScan.values()) - NOW) / 60000} min)`);
  assert.ok(maxInFlight <= CONCURRENCY, `max in flight ${maxInFlight}`);
  assert.ok(new Set(hosts.map(offsetOf)).size > 300, 'offsets spread the hosts');
}));

test('model budget: runs over overseas documents stop at 20 a day (MODEL_OVERSEAS_BUDGET); others go on', () => withStore(async store => {
  const db = store.db;
  const doc = (id, country) => {
    db.prepare("INSERT INTO documents(id,title,body,published_at,expires_at) VALUES (?,'t','b',NULL,?)").run(id, NOW + day);
    db.prepare('INSERT INTO document_sources(doc_id,url,payload,expires_at) VALUES (?,?,?,?)').run(id, 'https://x/' + id, JSON.stringify({ kind: 'OFFICIAL', ...(country ? { country } : {}) }), NOW + day);
  };
  doc('o1', 'US'); doc('k1', null);
  for (let i = 0; i < OVERSEAS_DAILY_CALLS; i++) assert.equal(store.beginRun('o' + i, 'o1:t' + i, 'triage', 'm', 150, NOW, NOW + day, ['o1']).state, 'DISPATCH_ONCE');
  assert.equal(store.beginRun('o-over', 'o1:over', 'triage', 'm', 150, NOW, NOW + day, ['o1']).reason, 'MODEL_OVERSEAS_BUDGET');
  assert.equal(store.beginRun('k', 'k1:t', 'triage', 'm', 150, NOW, NOW + day, ['k1']).state, 'DISPATCH_ONCE');
}));

test('robots crawl delay is kept between requests to the host (cached and fresh)', () => withStore(async store => {
  const host = 'ir.slow.com', clock = { t: NOW }, times = [];
  const transport = async url => { times.push([url, clock.t]); return url.endsWith('/robots.txt')
    ? { status: 200, contentType: 'text/plain', body: Buffer.from('User-agent: *\nCrawl-delay: 30\n') }
    : { status: 200, contentType: 'application/rss+xml', body: Buffer.from(rss([])) }; };
  const f = feeds(store, transport, clock);
  await f.scan({ host, feeds: ['/rss/news.xml'] }, () => config([ov(host)]));
  assert.ok(times[1][1] - times[0][1] >= 30_000, 'feed waited for the crawl delay after robots.txt');
  clock.t += EVERY; times.length = 0;
  await f.scan({ host, feeds: ['/rss/a.xml', '/rss/b.xml'] }, () => config([ov(host, ['/rss/a.xml', '/rss/b.xml'])]));
  assert.ok(times.length === 2 && times[1][1] - times[0][1] >= 30_000, 'cached delay applies too');
}));

test('a 60 s scan never starts a wait or request it cannot finish in time', () => withStore(async store => {
  // Each request takes its full 8 s limit; the crawl delay is 30 s: robots 0–8 s, feed a 30–38 s, feed b would be 60–68 s.
  const host = 'ir.edge.com', clock = { t: NOW }, calls = [];
  const transport = async (url, limits) => { calls.push([url, clock.t]); clock.t += limits.timeoutMs; return url.endsWith('/robots.txt')
    ? { status: 200, contentType: 'text/plain', body: Buffer.from('User-agent: *\nCrawl-delay: 30\n') }
    : { status: 200, contentType: 'application/rss+xml', body: Buffer.from(rss([])) }; };
  await feeds(store, transport, clock).scan({ host, feeds: ['/rss/a.xml', '/rss/b.xml'] }, () => config([ov(host, ['/rss/a.xml', '/rss/b.xml'])]));
  const end = Math.max(...calls.map(([, at]) => at + 8000));
  assert.ok(end - NOW <= 60_000, `the last request ended ${(end - NOW) / 1000} s after the start`);
  assert.deepEqual(calls.map(([u]) => new URL(u).pathname), ['/robots.txt', '/rss/a.xml'], 'feed b would end after 60 s and is not started');
}));

test('an old article refusal (two days) still quarantines; the pipeline quarantines on a refusal and then stops reading the host', () => withStore(async store => {
  const host = 'ir.refused.com', clock = { t: NOW };
  store.importLinks([{ url: `https://${host}/news/1`, sourceId: 'overseas:' + host, lastSeen: NOW - 1000, expiresAt: NOW + 7 * day }], NOW - 1000);
  const job = store.db.prepare('SELECT id FROM jobs').get();
  store.db.prepare("INSERT INTO events(job_id,state,reason,observed_at) VALUES (?,'HOLD_ORIGINAL','ACCESS_DENIED',?)").run(job.id, NOW - 2 * day);
  const { transport, calls } = site({});
  assert.equal((await feeds(store, transport, clock).scan({ host, feeds: ['/rss/news.xml'] }, () => config([ov(host)]))).state, 'QUARANTINED');
  assert.equal(calls.length, 0);
  // Pipeline: the first article refused quarantines its host; the next article of the host is not read at all.
  const s = backlogConfig(); const settings = validateConfig(s);
  const other = 'ir.pipe.com';
  settings.sources.push({ ...settings.sources[0], host: other, id: 'pipe', kind: 'OFFICIAL', name: 'Pipe', status: 'ENABLED', feeds: ['/rss/news.xml'], issuerId: 'us-pipe', country: 'US' });
  const reads = [];
  const processor = createBacklogProcessor({ store, loadConfig: () => settings, now: () => NOW, model: async () => { throw new Error('no'); },
    resolveLink: async () => { throw new Error('no'); }, readOriginal: async r => { if (!r.authorize()) return { state: 'HOLD', reason: 'AUTHORITY_CHANGED' }; reads.push(r.url); return { state: 'HOLD', reason: 'ACCESS_DENIED', nextAt: NOW + 3600_000 }; } });
  store.importLinks([{ url: `https://${other}/news/a`, sourceId: 'overseas:' + other, lastSeen: NOW - 10, expiresAt: NOW + 7 * day },
    { url: `https://${other}/news/b`, sourceId: 'overseas:' + other, lastSeen: NOW - 5, expiresAt: NOW + 7 * day }], NOW - 5);
  for (let i = 0; i < 4; i++) await processor.step();
  assert.equal(reads.filter(u => new URL(u).hostname === other).length, 1, 'only the first article of the host was requested (the other is refused before any request)');
  assert.ok(isQuarantined(store.db, other));
  quarantine(store.db, 'ir.manual.com', NOW, 'TEST'); assert.ok(isQuarantined(store.db, 'ir.manual.com'));
}));

test('status covers only enabled hosts and reports today\'s per-host counts and quarantines', () => withStore(async store => {
  const a = 'ir.counted.com', clock = { t: NOW };
  const { transport } = site({ [`https://${a}/robots.txt`]: robots, [`https://${a}/rss/news.xml`]: { body: rss([[`https://${a}/news/1`, NOW - 3600_000]]) } });
  const f = feeds(store, transport, clock);
  await f.scan({ host: a, feeds: ['/rss/news.xml'] }, () => config([ov(a)]));
  quarantine(store.db, 'ir.gone.com', NOW, 'FEED_DENIED');
  const st = f.status(config([ov(a)]), clock.t);
  assert.equal(st.enabled, 1);
  assert.deepEqual(st.quarantined, [], 'a host no longer enabled is not reported');
  assert.equal(st.today.requests, 2); assert.equal(st.today.ok, 2, "robots.txt and the feed"); assert.equal(st.today.links, 1);
  assert.equal(st.hosts[0].host, a);
}));

test('a quarantine is terminal: a scan in flight cannot lift it, and a quarantined host is never scanned', () => withStore(async store => {
  const host = 'ir.race.com', clock = { t: NOW };
  const transport = async url => {
    if (url.endsWith('/rss/news.xml')) quarantine(store.db, host, clock.t, 'ARTICLE_DENIED'); // the pipeline refuses an article meanwhile
    return url.endsWith('/robots.txt') ? { status: 404, body: Buffer.alloc(0), contentType: 'text/plain' }
      : { status: 200, contentType: 'application/rss+xml', body: Buffer.from(rss([[`https://${host}/news/1`, NOW - 3600_000]])) };
  };
  const f = feeds(store, transport, clock);
  const out = await f.scan({ host, feeds: ['/rss/news.xml'] }, () => config([ov(host)]));
  assert.deepEqual([out.state, out.links], ['QUARANTINED', []], 'the scan in flight gives no links once the host is quarantined');
  const row = store.db.prepare('SELECT state,next_at,reason FROM overseas_feeds WHERE host=?').get(host);
  assert.deepEqual([row.state, row.reason], ['QUARANTINED', 'ARTICLE_DENIED']);
  assert.equal(row.next_at, Number.MAX_SAFE_INTEGER);
  let calls = 0;
  const again = await feeds(store, async () => { calls++; return { status: 200, body: Buffer.alloc(0) }; }, clock).scan({ host, feeds: ['/rss/news.xml'] }, () => config([ov(host)]));
  assert.equal(again.state, 'QUARANTINED'); assert.equal(calls, 0);
  assert.ok(isQuarantined(store.db, host));
}));

test('Retry-After is never shortened, however long', () => withStore(async store => {
  const host = 'ir.patience.com', clock = { t: NOW }, twoYears = 2 * 365 * day;
  const { transport } = site({ [`https://${host}/robots.txt`]: robots, [`https://${host}/rss/news.xml`]: { status: 503, retryAfter: String(twoYears / 1000) } });
  await feeds(store, transport, clock).scan({ host, feeds: ['/rss/news.xml'] }, () => config([ov(host)]));
  assert.ok(store.db.prepare('SELECT next_at FROM overseas_feeds WHERE host=?').get(host).next_at >= clock.t + twoYears - 60_000);
  const huge = 'ir.forever.com';
  const { transport: t2 } = site({ [`https://${huge}/robots.txt`]: robots, [`https://${huge}/rss/news.xml`]: { status: 429, retryAfter: '9'.repeat(400) } });
  await feeds(store, t2, clock).scan({ host: huge, feeds: ['/rss/news.xml'] }, () => config([ov(huge)]));
  assert.equal(store.db.prepare('SELECT next_at FROM overseas_feeds WHERE host=?').get(huge).next_at, Number.MAX_SAFE_INTEGER, 'an unrepresentable delay is never shortened');
}));

test('feed items with a backslash, controls or non-ASCII in the raw link are not queued', () => withStore(async store => {
  const host = 'ir.raw.com', clock = { t: NOW };
  const { transport } = site({ [`https://${host}/robots.txt`]: robots, [`https://${host}/rss/news.xml`]: { body: rss([
    [`https://${host}\\news\\item`, NOW - 3600_000], [`https://${host}/news/%7f`, NOW - 3600_000], [`https://${host}/a/../news/x`, NOW - 3600_000], [`https://${host}/a/%2e%2e/news/y`, NOW - 3600_000],
    [`https://${host}/news/ok`, NOW - 3600_000]]) } });
  const out = await feeds(store, transport, clock).scan({ host, feeds: ['/rss/news.xml'] }, () => config([ov(host)]));
  assert.deepEqual(out.links.map(l => l.url), [`https://${host}/news/ok`]);
}));

test('status lists every enabled host, active or not, with 401/403/451 counted apart', () => withStore(async store => {
  const a = 'ir.forbid.com', b = 'ir.idle.com', clock = { t: NOW };
  const { transport } = site({ [`https://${a}/robots.txt`]: robots, [`https://${a}/rss/news.xml`]: { status: 403 } });
  const f = feeds(store, transport, clock);
  await f.scan({ host: a, feeds: ['/rss/news.xml'] }, () => config([ov(a), ov(b)]));
  const st = f.status(config([ov(a), ov(b)]), clock.t);
  assert.deepEqual(st.hosts.map(h => h.host), [a, b]);
  assert.equal(st.today.denied403, 1); assert.equal(st.today.denied401, 0);
  assert.deepEqual(st.quarantined, [{ host: a, reason: 'FEED_DENIED' }]);
}));
