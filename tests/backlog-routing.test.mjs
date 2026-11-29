import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BacklogStore } from '../workers/ai-processing/runtime/store.mjs';
import { createBacklogProcessor } from '../workers/ai-processing/runtime/pipeline.mjs';
import { createLinkResolver, metaRefreshTarget } from '../workers/ai-processing/runtime/resolver.mjs';
import { routeLink } from '../workers/ai-processing/runtime/routing.mjs';
import { validateConfig } from '../workers/ai-processing/runtime/contracts.mjs';
import { stamp, config, original, originalText } from './backlog-fixtures.mjs';

const day = 86_400_000;
const officialHost = 'ir.orion.co.kr';
function signalConfig() {
  const settings = config();
  settings.newsAsSignalOnly = true;
  settings.excludedDomains = ['hankyung.com'];
  settings.sources.push({ ...settings.sources[0], host: officialHost, id: 'orion-ir', kind: 'OFFICIAL', name: '오리온전자 IR' });
  return validateConfig(settings);
}
const response = (status, extra = {}) => ({ status, body: Buffer.from(extra.body ?? ''), contentType: extra.contentType ?? 'text/plain', ...extra });

test('links route by destination: short links resolve, official/report hosts are evidence, news is a signal, shops are dropped', () => {
  const settings = signalConfig();
  assert.equal(routeLink('https://buly.kr/abc', settings), 'REDIRECT');
  assert.equal(routeLink('https://news.google.com/rss/articles/x', settings), 'REDIRECT');
  assert.equal(routeLink('https://www.amazon.de/dp/1', settings), 'IRRELEVANT');
  assert.equal(routeLink(`https://${officialHost}/news/1`, settings), 'EVIDENCE');
  // A NEWS-kind grant does not make news readable under the signal-only policy.
  assert.equal(routeLink('https://news.publisher.co.kr/article/one', settings), 'SIGNAL');
  assert.equal(routeLink('https://www.reuters.com/markets/x', settings), 'SIGNAL');
  assert.equal(routeLink('https://www.hankyung.com/article/1', settings), 'EXCLUDED');
  assert.equal(routeLink('https://msg.ls-sec.co.kr/r/1', settings), 'EVIDENCE');
  assert.equal(routeLink('https://dart.fss.or.kr/dsaf001/main.do', settings), 'EVIDENCE');
  assert.throws(() => validateConfig({ ...config(), newsAsSignalOnly: 'yes' }), /INVALID_SWITCH/);
});

test('the resolver reads only a redirect target, honours robots and host spacing, and never contacts other hosts', async () => {
  let time = stamp; const requests = [], slots = new Map();
  const replies = { 'https://buly.kr/robots.txt': response(404), 'https://buly.kr/abc': response(302, { location: 'https://www.reuters.com/markets/x?utm_source=tg' }),
    'https://han.gl/robots.txt': response(200, { body: 'User-agent: *\nDisallow: /private' }), 'https://han.gl/private': response(302, { location: 'https://x.co.kr/' }),
    'https://vo.la/robots.txt': response(404), 'https://vo.la/m': response(200, { contentType: 'text/html', body: '<meta http-equiv="refresh" content="0; url=https://dart.fss.or.kr/dsaf001/main.do?rcpNo=1">' }),
    'https://vo.la/n': response(429, { retryAfter: '600' }) };
  const resolve = createLinkResolver({ now: () => time, transport: async target => { requests.push(target); return replies[target] ?? response(500); } });
  const reserveHost = (host, at, delay, extend) => {
    const until = slots.get(host) ?? 0;
    if (!extend && until > at) return { allowed: false, nextAt: until };
    slots.set(host, Math.max(until, at + delay)); return { allowed: true, nextAt: at + delay };
  };
  const run = (url, hops = 0) => resolve({ url, hops, enabled: true, authorize: () => true, reserveHost });
  assert.equal((await run('https://buly.kr/abc')).state, 'DEFER');
  assert.equal((await run('https://buly.kr/abc')).state, 'DEFER'); // the 5s host slot still applies
  time += 5000;
  assert.deepEqual(await run('https://buly.kr/abc'), { state: 'RESOLVED', url: 'https://www.reuters.com/markets/x', hops: 1 });
  await run('https://han.gl/private'); time += 5000;
  assert.equal((await run('https://han.gl/private')).reason, 'ROBOTS_DENIED');
  await run('https://vo.la/m'); time += 5000;
  assert.equal((await run('https://vo.la/m')).url, 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=1');
  time += 5000;
  assert.equal((await run('https://vo.la/n')).reason, 'RATE_LIMIT');
  assert.equal((await run('https://www.reuters.com/markets/x')).reason, 'NOT_A_SHORT_LINK');
  assert.equal((await run('https://buly.kr/abc', 4)).reason, 'REDIRECT_LIMIT');
  assert.equal((await resolve({ url: 'https://buly.kr/abc', enabled: false, authorize: () => true, reserveHost })).reason, 'LINK_RESOLUTION_NOT_ENABLED');
  assert(requests.every(url => /^https:\/\/(buly\.kr|han\.gl|vo\.la)\//.test(url)), requests.join(','));
  assert.equal(metaRefreshTarget('<p>no refresh</p>', 'https://vo.la/x'), null);
});

test('with the signal-only policy, news is recorded without reading and only official destinations are fetched', async t => {
  const store = new BacklogStore(':memory:'); t.after(() => store.close());
  const settings = signalConfig(); const reads = [], resolved = new Map([
    ['https://buly.kr/news', 'https://www.reuters.com/markets/x'], ['https://han.gl/ir', `https://${officialHost}/news/1`]]);
  const processor = createBacklogProcessor({ store, loadConfig: () => settings, now: () => stamp,
    model: async () => ({ classification: 'UNCLEAR', newCatalyst: false, koreanImpact: false, articleKind: 'SECTOR', primaryCompanyId: null, sectorIds: [],
      event: { family: 'OTHER', entityIds: [], date: null, period: null, officialId: null, refs: [] }, facts: [], impacts: [], reason: 'fixture' }),
    resolveLink: async ({ url, hops }) => ({ state: 'RESOLVED', url: resolved.get(url), hops: hops + 1 }),
    readOriginal: async request => { reads.push(request.url); return original(originalText, request.url); } });
  const add = (url, sourceId) => store.importLinks([{ url, sourceId, lastSeen: stamp, expiresAt: stamp + 7 * day }], stamp);
  add('https://buly.kr/news', 'channel-a'); add('https://han.gl/ir', 'channel-a'); add('https://www.amazon.de/dp/1', 'channel-b');
  add('https://www.reuters.com/markets/x', 'channel-b'); add('https://news.publisher.co.kr/article/one', 'channel-c');
  // 2026-11-28: Telegram news links are kept only for outlets the news APIs cover (here: GNews has returned Reuters).
  store.recordNewsSignals([{ sourceId: 'gnews:search', url: 'https://www.reuters.com/other', title: 'covered', lastSeen: stamp, expiresAt: stamp + 7 * day }], stamp);
  const states = []; for (let index = 0; index < 9; index++) { const result = await processor.step(); if (result.state === 'IDLE') break; states.push(result.state); }
  assert.deepEqual(reads, [`https://${officialHost}/news/1`]);
  const signals = store.db.prepare('SELECT url, host, sources FROM news_signals ORDER BY url').all().map(row => ({ ...row, sources: JSON.parse(row.sources) }));
  assert.deepEqual(signals, [
    { url: 'https://www.reuters.com/markets/x', host: 'www.reuters.com', sources: ['channel-a', 'channel-b'] },
    { url: 'https://www.reuters.com/other', host: 'www.reuters.com', sources: ['gnews:search'] }]);
  // The uncovered outlet is excluded (not kept as a signal), beside the irrelevant shopping link.
  assert.equal(store.db.prepare("SELECT count(*) n FROM jobs WHERE state='EXCLUDED'").get().n, 2);
  assert.equal(store.db.prepare("SELECT count(*) n FROM events WHERE reason='NEWS_OUTLET_NOT_COVERED'").get().n, 1);
  assert.equal(store.db.prepare('SELECT count(*) n FROM documents').get().n, 1);
  assert.deepEqual(store.status().newsSignals, { links: 2, topHosts: [{ host: 'www.reuters.com', links: 2 }] });
  assert(states.includes('SIGNAL') && states.includes('TRIAGE'));
  // Signals expire with their links (7 days at most).
  store.maintain(settings, stamp + 8 * day);
  assert.equal(store.db.prepare('SELECT count(*) n FROM news_signals').get().n, 0);
});

test('a Telegram broker report link is a report signal and is never read, even with an enabled REPORT source', async t => {
  const store = new BacklogStore(':memory:'); t.after(() => store.close());
  const settings = signalConfig();
  settings.sources.push({ ...settings.sources[0], host: 'msg.ls-sec.co.kr', id: 'ls-report', kind: 'REPORT', name: 'LS증권 리서치', status: 'ENABLED' });
  const reads = [];
  const processor = createBacklogProcessor({ store, loadConfig: () => settings, now: () => stamp,
    model: async () => { throw new Error('no model'); }, resolveLink: async () => { throw new Error('no resolve'); },
    readOriginal: async request => { reads.push(request.url); return original(originalText, request.url); } });
  // Arrival order 1: the same URL already came from a news API with a title; Telegram brings it later as a report.
  store.recordNewsSignals([{ sourceId: 'gnews:search', url: 'https://msg.ls-sec.co.kr/r/1', title: 'SK하이닉스 리포트', lastSeen: stamp, expiresAt: stamp + 7 * day }], stamp);
  store.importLinks([{ url: 'https://msg.ls-sec.co.kr/r/1', sourceId: 'channel-ls', lastSeen: stamp, expiresAt: stamp + 7 * day, via: 'TELEGRAM' },
    { url: 'https://msg.ls-sec.co.kr/r/2', sourceId: 'channel-ls', lastSeen: stamp, expiresAt: stamp + 7 * day, via: 'TELEGRAM' }], stamp);
  for (let i = 0; i < 4; i++) { if ((await processor.step()).state === 'IDLE') break; }
  assert.deepEqual(reads, [], 'no report is read');
  const rows = store.db.prepare('SELECT url,kind,sources FROM news_signals ORDER BY url').all().map(r => ({ url: r.url, kind: r.kind, sources: JSON.parse(r.sources) }));
  assert.deepEqual(rows, [
    { url: 'https://msg.ls-sec.co.kr/r/1', kind: 'REPORT', sources: ['channel-ls', 'gnews:search', 'report:telegram'] },
    { url: 'https://msg.ls-sec.co.kr/r/2', kind: 'REPORT', sources: ['channel-ls', 'report:telegram'] }]);
  assert.deepEqual(store.db.prepare("SELECT DISTINCT state FROM jobs").all().map(r => r.state), ['HOLD_ORIGINAL']);
  // The enabled REPORT source does not wake them again (no loop of re-recording).
  assert.equal(store.db.prepare("SELECT count(*) n FROM events WHERE reason='SOURCE_GRANT_AVAILABLE'").get().n, 0);
  assert.equal(store.db.prepare("SELECT count(*) n FROM events WHERE reason='ORIGINAL_ACCESS_NOT_ENABLED'").get().n, 2);
  // Arrival order 2: a news API later returns report 2 with a title; it stays a report.
  store.recordNewsSignals([{ sourceId: 'finlight:kr', url: 'https://msg.ls-sec.co.kr/r/2', title: 'SK하이닉스 목표가', tickers: ['XKRX:000660'], lastSeen: stamp, expiresAt: stamp + 7 * day }], stamp);
  assert.equal(store.db.prepare("SELECT kind FROM news_signals WHERE url='https://msg.ls-sec.co.kr/r/2'").get().kind, 'REPORT');
  // Report signals are not used for news matching, whatever their title.
  const { matchIssues, buildCompanyIndex, learnStockCodes } = await import('../workers/ai-processing/runtime/evidence-match.mjs');
  learnStockCodes(store.db, [{ corpCode: '00164779', corpName: 'SK하이닉스', stockCode: '000660' }], stamp);
  store.importLinks([{ sourceId: 'dart:list', url: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261127000001', title: 'SK하이닉스 단일판매ㆍ공급계약체결', lastSeen: stamp, expiresAt: stamp + 6 * day }], stamp);
  const r = matchIssues(store.db, buildCompanyIndex({ catalog: { entities: [{ name: 'SK하이닉스' }] }, sources: [] }, ['SK하이닉스']), stamp + 1000);
  assert.equal(r.matches, 0, 'no match from report signals');
});

test('a web (non-Telegram) report link keeps the old path; held Telegram report links from before get their report signal once', async t => {
  const store = new BacklogStore(':memory:'); t.after(() => store.close());
  const settings = signalConfig();
  // Old held jobs: a Telegram report link held before link_origins existed, then seen again by the Telegram import.
  store.importLinks([{ url: 'https://home.imeritz.com/r/9', sourceId: 'channel-m', lastSeen: stamp, expiresAt: stamp + 7 * day }], stamp);
  store.db.prepare("UPDATE jobs SET state='HOLD_ORIGINAL'").run();
  store.importLinks([{ url: 'https://home.imeritz.com/r/9', sourceId: 'channel-m', lastSeen: stamp, expiresAt: stamp + 7 * day, via: 'TELEGRAM' },
    { url: 'https://www.reuters.com/held', sourceId: 'channel-m', lastSeen: stamp, expiresAt: stamp + 7 * day, via: 'TELEGRAM' }], stamp);
  store.db.prepare("UPDATE jobs SET state='HOLD_ORIGINAL'").run();
  const { isReportHost } = await import('../workers/ai-processing/runtime/routing.mjs');
  assert.equal(store.recordHeldReportSignals(host => isReportHost(host, settings), stamp), 1, 'only the report host');
  assert.equal(store.recordHeldReportSignals(host => isReportHost(host, settings), stamp + 1000), 0, 'once');
  assert.equal(store.db.prepare("SELECT kind FROM news_signals WHERE url='https://home.imeritz.com/r/9'").get().kind, 'REPORT');
  assert.equal(store.db.prepare("SELECT state FROM jobs WHERE url='https://home.imeritz.com/r/9'").get().state, 'HOLD_ORIGINAL');
  // Origins are removed with their jobs.
  store.maintain(settings, stamp + 8 * day);
  assert.equal(store.db.prepare('SELECT count(*) n FROM link_origins').get().n, 0);
  // A web-sourced report link (no Telegram origin) is not turned into a report signal by the pipeline path.
  const web = new BacklogStore(':memory:'); t.after(() => web.close());
  web.importLinks([{ url: 'https://msg.ls-sec.co.kr/r/web', sourceId: 'web-x', lastSeen: stamp, expiresAt: stamp + 7 * day }], stamp);
  assert.equal(web.viaTelegram(web.db.prepare('SELECT id FROM jobs').get().id), false);
});

test('a registered host matches with or without www', () => {
  const settings = signalConfig();
  settings.sources.push({ ...settings.sources[0], host: 'reports.example.com', id: 'rep-x', kind: 'REPORT', name: 'x' });
  assert.equal(routeLink('https://www.reports.example.com/r/1', settings), 'EVIDENCE');
  assert.equal(routeLink('https://reports.example.com/r/1', settings), 'EVIDENCE');
});
