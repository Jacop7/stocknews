// Unexplained movers (docs/news-match-plan.md §2): explanation check, Finlight/GNews search, Google only after both answered
// NONE, the Google ledger and cooldowns surviving a restart, only the company's own press/IR pages kept, no prices stored.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { BacklogStore } from '../workers/ai-processing/runtime/store.mjs';
import { unexplainedMovers, moverStep, gnewsMover, recordSearch, googleEligible, reserveGoogle, officialLinks, ensureMoverTables, GOOGLE_PER_DAY, MOVE_MIN } from '../workers/ai-processing/runtime/movers.mjs';
import { createSerperClient } from '../workers/ai-processing/runtime/google.mjs';
import { createGnewsClient, loadSectorQueries } from '../workers/ai-processing/runtime/gnews.mjs';

const hour = 3600_000, day = 24 * hour;
const NOW = Date.parse('2026-11-30T02:00:00Z'); // 11:00 KST Monday
const hynix = { companyId: 'c-hynix', name: 'SK하이닉스', stockCode: '000660', pct: 7.2 };
const ecopro = { companyId: 'c-ecopro', name: '에코프로', stockCode: '086520', pct: -9.1 };
const index = { names: ['SK하이닉스', '에코프로', '삼성전자'].sort((a, b) => b.length - a.length), hosts: new Map([['news.skhynix.co.kr', 'SK하이닉스'], ['ecopro.co.kr', '에코프로']]) };
function withStore(t) { const store = new BacklogStore(':memory:'); t.after(() => store.close()); ensureMoverTables(store.db); return store; }

test('explained by a recent titled signal, a ticker, or a DART filing dated today (KST); yesterday re-listed is not', t => {
  const store = withStore(t);
  assert.deepEqual(unexplainedMovers(store.db, [hynix, ecopro], index.names, NOW).map(m => m.name), ['에코프로', 'SK하이닉스'], 'largest move first');
  store.recordNewsSignals([{ sourceId: 'gnews:search', url: 'https://www.yna.co.kr/a', title: 'SK하이닉스, HBM 수주', lastSeen: NOW - hour, expiresAt: NOW + day }], NOW - hour);
  assert.deepEqual(unexplainedMovers(store.db, [hynix, ecopro], index.names, NOW).map(m => m.name), ['에코프로']);
  // A DART filing received yesterday, re-listed (re-sighted) today, does not explain today's move.
  store.importLinks([{ sourceId: 'dart:list', url: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261129000001', title: '에코프로 주요사항보고서', lastSeen: NOW, expiresAt: NOW + day }], NOW);
  assert.deepEqual(unexplainedMovers(store.db, [ecopro], index.names, NOW).map(m => m.name), ['에코프로']);
  store.importLinks([{ sourceId: 'dart:list', url: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261130000002', title: '에코프로 유상증자결정', lastSeen: NOW, expiresAt: NOW + day }], NOW);
  assert.deepEqual(unexplainedMovers(store.db, [ecopro], index.names, NOW), []);
  // Report signals do not explain; a Finlight ticker does.
  const other = withStore(t);
  other.recordNewsSignals([{ sourceId: 'finlight:kr', url: 'https://www.mk.co.kr/b', title: '메모리 가격 반등', tickers: ['XKRX:000660'], lastSeen: NOW - hour, expiresAt: NOW + day }], NOW - hour);
  assert.deepEqual(unexplainedMovers(other.db, [hynix], index.names, NOW), []);
  assert.equal(MOVE_MIN, 5);
});

test('Finlight first, then Google only after Finlight and GNews both answered NONE; only own press/IR pages are kept', async t => {
  const store = withStore(t); const imported = [], googled = [], recorded = [];
  const finlight = { search: async name => ({ entries: [{ title: '반도체 업황', url: 'https://www.yna.co.kr/x', tickers: [] }] }) };
  const google = { search: async name => { googled.push(name); return [{ url: 'https://news.skhynix.co.kr/press/1', title: '보도자료' }, { url: 'https://blog.example.com/hynix', title: 'blog' },
    { url: 'http://news.skhynix.co.kr/press/2', title: 'http' }, { url: 'https://ecopro.co.kr/ir/1', title: '다른 회사' }]; } };
  const step = at => moverStep({ db: store.db, movers: [hynix], index, finlight, google, record: e => recorded.push(...e), importLinks: l => imported.push(...l), now: () => at });
  let r = await step(NOW);
  assert.equal(r.finlight, 'NONE'); assert.equal(r.google, null, 'GNews has not answered yet');
  recordSearch(store.db, hynix.companyId, 'gnews', 'NONE', NOW + 60_000);
  r = await step(NOW + 2 * 60_000);
  assert.equal(r.finlight, null, 'Finlight is not asked again within two hours');
  assert.equal(r.google, 'FOUND'); assert.deepEqual(googled, ['SK하이닉스']);
  assert.deepEqual(imported.map(l => [l.sourceId, l.url]), [['company:news.skhynix.co.kr', 'https://news.skhynix.co.kr/press/1']], 'only https pages of the company\'s own host');
  r = await step(NOW + 3 * hour);
  assert.equal(googled.length, 1, 'Google waits four hours for the same company');
  assert.equal(recorded.length, 2, 'Finlight results are recorded as signals');
  const rows = store.db.prepare('SELECT * FROM mover_searches').all();
  assert.ok(rows.every(row => !Object.values(row).some(v => String(v).includes('7.2'))), 'no change stored');
});

test('a failed or missing news-API answer never unlocks Google', async t => {
  for (const [f, g] of [['FAILED', 'NONE'], ['NONE', 'FAILED'], ['FOUND', 'NONE'], [null, 'NONE'], ['NONE', null]]) {
    const store = withStore(t);
    if (f) recordSearch(store.db, hynix.companyId, 'finlight', f, NOW); if (g) recordSearch(store.db, hynix.companyId, 'gnews', g, NOW);
    assert.equal(googleEligible(store.db, hynix.companyId, NOW + 1000), false, f + '/' + g);
  }
  const store = withStore(t);
  recordSearch(store.db, hynix.companyId, 'finlight', 'NONE', NOW); recordSearch(store.db, hynix.companyId, 'gnews', 'NONE', NOW);
  assert.equal(googleEligible(store.db, hynix.companyId, NOW + 1000), true);
  assert.equal(googleEligible(store.db, hynix.companyId, NOW + 2 * hour + 1000), false, 'the NONE answers are older than two hours');
  // Finlight failing (budget, HTTP, timeout) is recorded as FAILED and Google is not called.
  const googled = [];
  const r = await moverStep({ db: store.db, movers: [ecopro], index, finlight: { search: async () => { throw new Error('FINLIGHT_BUDGET'); } },
    google: { search: async n => { googled.push(n); return []; } }, record: () => {}, importLinks: () => {}, now: () => NOW });
  assert.equal(r.finlight, 'FAILED'); assert.deepEqual(googled, []);
});

test('the Google ledger: 50 a UTC day, reserved before the call, kept across a restart; a new UTC day starts again', t => {
  const file = `${process.env.TEMP ?? '/tmp'}/movers-${process.pid}-${Date.now()}.sqlite`;
  let store = new BacklogStore(file); ensureMoverTables(store.db);
  for (let i = 0; i < GOOGLE_PER_DAY - 1; i++) assert.equal(reserveGoogle(store.db, NOW), true);
  recordSearch(store.db, hynix.companyId, 'google', 'NONE', NOW);
  store.close();
  store = new BacklogStore(file); ensureMoverTables(store.db); t.after(() => { store.close(); for (const x of ['', '-wal', '-shm']) rmSync(file + x, { force: true }); });
  assert.equal(reserveGoogle(store.db, NOW), true); assert.equal(reserveGoogle(store.db, NOW), false, 'the 50th was the last');
  recordSearch(store.db, hynix.companyId, 'finlight', 'NONE', NOW + hour); recordSearch(store.db, hynix.companyId, 'gnews', 'NONE', NOW + hour);
  assert.equal(googleEligible(store.db, hynix.companyId, NOW + hour + 1000), false, 'the 4-hour Google cooldown survives the restart');
  assert.equal(reserveGoogle(store.db, NOW + day), true, 'a new UTC day');
});

test('GNews: an unexplained mover takes the last move-ordered sector slot; headlines, the oldest slot and macro stay; same request count', async t => {
  const store = withStore(t);
  const queries = loadSectorQueries(readFileSync(new URL('../data/sector-queries.json', import.meta.url), 'utf8'));
  const ko = queries.filter(q => q.locale === 'ko' && q.topic !== 'MACRO');
  const moves = new Map([[ko[5].topic, -4.2], [ko[9].topic, 1.1], [ko[2].topic, 3.0]]);
  const run = async company => {
    const s = new BacklogStore(':memory:'); t.after(() => s.close()); const calls = [], results = [];
    const client = createGnewsClient({ apiKey: '0123456789abcdef0123456789abcdef', db: s.db, now: () => NOW, queries, market: () => ({ mode: 'KR', moves }),
      fetchImpl: async url => { calls.push(new URL(String(url))); return { ok: true, json: async () => ({ articles: [{ title: 'SK하이닉스 급등', url: 'https://www.yna.co.kr/m/' + calls.length, publishedAt: '2026-11-30T01:00:00Z' }] }) }; },
      mover: () => company, onMover: (c, found) => results.push([c?.name, found?.length ?? null]) });
    const even = await client.pass({ record: () => {} }), odd = await client.pass({ record: () => {} });
    return { calls, results, even, odd };
  };
  const base = await run(null), with_ = await run(hynix);
  assert.equal(with_.calls.length, base.calls.length, 'same number of requests');
  assert.deepEqual(with_.even.slots.map(s => s.kind), ['headline', 'headline', 'sector', 'sector', 'sector', 'mover']);
  assert.deepEqual(with_.odd.slots.map(s => s.kind), ['headline', 'headline', 'sector', 'sector', 'mover', 'macro'], 'macro kept on odd rounds');
  assert.equal(with_.even.slots[2].queryId, base.even.slots[2].queryId, 'the oldest sector slot is kept');
  assert.equal(with_.calls.find(u => u.searchParams.get('q') === '"SK하이닉스"')?.searchParams.get('lang'), 'ko');
  assert.deepEqual(with_.results[0], ['SK하이닉스', 1]);
  // Outside KR the mover is not asked.
  let asked = 0; const us = createGnewsClient({ apiKey: '0123456789abcdef0123456789abcdef', db: store.db, now: () => NOW, queries, market: () => ({ mode: 'US', moves: new Map() }),
    fetchImpl: async () => ({ ok: true, json: async () => ({ articles: [] }) }), mover: () => { asked++; return hynix; } });
  await us.pass({ record: () => {} }); assert.equal(asked, 0);
  // The GNews mover respects its two-hour cooldown.
  recordSearch(store.db, hynix.companyId, 'gnews', 'NONE', NOW);
  assert.equal(gnewsMover(store.db, [hynix], index.names, NOW + hour), null);
  assert.equal(gnewsMover(store.db, [hynix], index.names, NOW + 2 * hour)?.name, 'SK하이닉스');
});

test('the Serper client: key only in a header, no redirects, bounded answers; off without a valid key', async () => {
  assert.throws(() => createSerperClient({ apiKey: 'short' }), /GOOGLE_KEY_INVALID/);
  let seen;
  const client = createSerperClient({ apiKey: 'a'.repeat(40), fetchImpl: async (url, init) => { seen = { url: String(url), init }; return { ok: true, text: async () => JSON.stringify({ organic: [
    ...Array.from({ length: 12 }, (_, i) => ({ link: 'https://x.co.kr/' + i, title: 't' })), { link: 'javascript:alert(1)' }] }) }; } });
  const out = await client.search('SK하이닉스');
  assert.equal(out.length, 10); assert.equal(seen.init.redirect, 'error'); assert.equal(seen.init.headers['X-API-KEY'], 'a'.repeat(40));
  assert.ok(!seen.url.includes('a'.repeat(40))); assert.equal(JSON.parse(seen.init.body).q, '"SK하이닉스"');
  const big = createSerperClient({ apiKey: 'a'.repeat(40), fetchImpl: async () => ({ ok: true, text: async () => 'x'.repeat(1024 * 1024 + 1) }) });
  await assert.rejects(big.search('삼성전자'), /GOOGLE_RESPONSE_TOO_LARGE/);
  const bad = createSerperClient({ apiKey: 'a'.repeat(40), fetchImpl: async () => ({ ok: false, status: 403 }) });
  await assert.rejects(bad.search('삼성전자'), /GOOGLE_HTTP_403/);
  await assert.rejects(client.search('a"b'), /GOOGLE_QUERY_INVALID/);
  assert.deepEqual(officialLinks([{ url: 'https://www.news.skhynix.co.kr/p', title: 'x' }], hynix, index.hosts, NOW).map(l => l.sourceId), ['company:news.skhynix.co.kr']);
});

test('what the service logs and stores for movers has no company name, price or change', async t => {
  const store = withStore(t);
  const r = await moverStep({ db: store.db, movers: [hynix, ecopro], index, finlight: { search: async () => ({ entries: [] }) }, google: null,
    record: () => {}, importLinks: () => {}, now: () => NOW });
  const text = JSON.stringify(r);
  for (const v of ['SK하이닉스', '에코프로', '7.2', '9.1', '000660']) assert.ok(!text.includes(v), 'log has ' + v);
  const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('mover_searches','google_ledger')").all().map(x => x.name);
  for (const table of tables) for (const row of store.db.prepare('SELECT * FROM ' + table).all())
    for (const v of Object.values(row)) assert.ok(!['7.2', '-9.1', 'SK하이닉스', '에코프로', '000660', '086520'].includes(String(v)), table + ' has ' + v);
  // Exact columns: nothing beyond who was searched, by which provider, when and the outcome; the daily Google count.
  assert.deepEqual(store.db.prepare('PRAGMA table_info(mover_searches)').all().map(c => c.name), ['company_id', 'provider', 'last_at', 'outcome']);
  assert.deepEqual(store.db.prepare('PRAGMA table_info(google_ledger)').all().map(c => c.name), ['day', 'used']);
});
