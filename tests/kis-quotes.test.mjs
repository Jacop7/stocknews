// KIS quotes (workers/ai-processing/runtime/kis.mjs): session window, holiday check, batching, sign handling,
// sector averages, coverage, token reuse and the issue back-off, freshness, and that nothing is persisted but the token.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, existsSync, statSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createKisClient, rowPct, computeMoves, inSession, BATCH } from '../workers/ai-processing/runtime/kis.mjs';

const master = JSON.parse(readFileSync(new URL('../data/stock-master.json', import.meta.url), 'utf8'));
const members = JSON.parse(readFileSync(new URL('../data/sector-members.json', import.meta.url), 'utf8'));
const APPKEY = 'PSabcdefghijklmnopqrstuvwxyz0123456', SECRET = 'S'.repeat(180);
const OPEN = Date.parse('2026-11-27T01:30:00Z'); // Friday 10:30 KST
const sign = p => (p > 0 ? '2' : p < 0 ? '5' : '3');

function harness(t, { now = OPEN, opnd = 'Y', pct = () => 1.5, skip = new Set(), idle = new Set(), fail = () => null, dir = mkdtempSync(join(tmpdir(), 'kis-')), strictMode } = {}) {
  const calls = [], pauses = [];
  let time = now;
  const fetchImpl = async (url, init) => {
    const u = new URL(String(url)); calls.push({ u, init });
    const f = fail(u, calls.length); if (f) return { ok: f.status === 200, status: f.status, json: async () => f.body };
    if (u.pathname === '/oauth2/tokenP') return { ok: true, status: 200, json: async () => ({ access_token: 'tok' + calls.length, expires_in: 86400 }) };
    if (u.pathname.endsWith('/chk-holiday')) return { ok: true, status: 200, json: async () => ({ rt_cd: '0', msg_cd: 'KIOK0500', output: [{ bass_dt: u.searchParams.get('BASS_DT'), opnd_yn: opnd }] }) };
    const output = [];
    for (let i = 1; u.searchParams.has('FID_INPUT_ISCD_' + i); i++) { const c = u.searchParams.get('FID_INPUT_ISCD_' + i); if (skip.has(c)) continue; const p = pct(c);
      output.push({ inter_shrn_iscd: c, prdy_ctrt: idle.has(c) ? '0.00' : String(Math.abs(p)), prdy_vrss_sign: idle.has(c) ? '3' : sign(p), acml_vol: idle.has(c) ? '0' : '1000', inter2_prpr: '12345' }); }
    return { ok: true, status: 200, json: async () => ({ rt_cd: '0', msg_cd: 'MCA00000', output }) };
  };
  const client = createKisClient({ appkey: APPKEY, appsecret: SECRET, tokenFile: join(dir, 'kis-token.json'), master, members, fetchImpl, now: () => time, strictMode, pause: async ms => { pauses.push(ms); } });
  return { client, calls, dir, pauses, advance: ms => { time += ms; } };
}

test('keys are checked before any call', () => {
  assert.throws(() => createKisClient({ appkey: APPKEY, appsecret: APPKEY, tokenFile: 'x', master, members }), /KIS_KEY_INVALID/);
  assert.throws(() => createKisClient({ appkey: 'short', appsecret: SECRET, tokenFile: 'x', master, members }), /KIS_KEY_INVALID/);
});

test('KR window is 08:10 to before 20:00 KST (home ranking amendment v1.0 §2)', () => {
  assert.equal(inSession(Date.parse('2026-11-26T23:05:00Z')), false, '08:05');
  assert.equal(inSession(Date.parse('2026-11-26T23:10:00Z')), true, '08:10');
  assert.equal(inSession(Date.parse('2026-11-27T10:55:00Z')), true, '19:55');
  assert.equal(inSession(Date.parse('2026-11-27T11:00:00Z')), false, '20:00');
});

test('row parsing uses the sign field and rejects malformed or out-of-range rows', () => {
  assert.equal(rowPct({ inter_shrn_iscd: '005930', prdy_ctrt: '4.79', prdy_vrss_sign: '2', acml_vol: '10' }), 4.79);
  assert.equal(rowPct({ inter_shrn_iscd: '005930', prdy_ctrt: '-2.10', prdy_vrss_sign: '5', acml_vol: '10' }), -2.1);
  assert.equal(rowPct({ inter_shrn_iscd: '005930', prdy_ctrt: '29.9', prdy_vrss_sign: '4', acml_vol: '10' }), -29.9);
  assert.equal(rowPct({ inter_shrn_iscd: '005930', prdy_ctrt: '0.00', prdy_vrss_sign: '3', acml_vol: '10' }), 0);
  assert.equal(rowPct({ inter_shrn_iscd: '005930', prdy_ctrt: '31', prdy_vrss_sign: '2', acml_vol: '10' }), null);
  assert.equal(rowPct({ inter_shrn_iscd: '005930', prdy_ctrt: 'abc', prdy_vrss_sign: '2', acml_vol: '10' }), null);
  assert.equal(rowPct({ inter_shrn_iscd: '5930', prdy_ctrt: '1', prdy_vrss_sign: '2', acml_vol: '10' }), null);
  assert.equal(rowPct({ inter_shrn_iscd: '005930', prdy_ctrt: '1', prdy_vrss_sign: '9', acml_vol: '10' }), null);
  assert.equal(rowPct({ inter_shrn_iscd: '005930', prdy_ctrt: '0.00', prdy_vrss_sign: '3', acml_vol: '0' }), null, 'no trade yet = missing');
  assert.equal(rowPct({ inter_shrn_iscd: '005930', prdy_ctrt: '1', prdy_vrss_sign: '2' }), null, 'no volume field = missing');
});

test('an open round: one token, one holiday check, batches of 30, KR view with sector averages only', async t => {
  const h = harness(t);
  const r = await h.client.round();
  assert.equal(r.state, 'OK'); assert.equal(r.coverage, 1);
  const quotes = h.calls.filter(c => c.u.pathname.endsWith('/intstock-multprice'));
  assert.equal(quotes.length, Math.ceil(master.companies.length / BATCH));
  const asked = quotes.flatMap(c => { const out = []; for (let i = 1; c.u.searchParams.has('FID_INPUT_ISCD_' + i); i++) { assert.equal(c.u.searchParams.get('FID_COND_MRKT_DIV_CODE_' + i), 'UN', 'combined KRX+NXT quote for every company'); out.push(c.u.searchParams.get('FID_INPUT_ISCD_' + i)); } return out; });
  assert.deepEqual([...asked].sort(), master.companies.map(c => c.stockCode).sort(), 'every company asked exactly once');
  assert.deepEqual(h.pauses, [1000, 1000, ...quotes.map(() => 1000)], '1 s after the token, after the holiday lookup and between quote calls');
  assert.ok(quotes.every(c => c.init.headers.tr_id === 'FHKST11300006' && c.init.headers.authorization === 'Bearer tok1'));
  assert.ok(h.calls.every(c => !c.u.href.includes(SECRET) && !c.u.href.includes(APPKEY)), 'keys never in a URL');
  assert.ok(quotes.every(c => c.init.headers.appsecret === SECRET && !('body' in c.init)), 'quote calls carry the keys as headers');
  assert.ok(h.calls.every(c => c.init.redirect === 'error' && c.init.signal instanceof AbortSignal), 'no redirects, bounded wait');
  assert.equal(JSON.parse(h.calls[0].init.body).appsecret, SECRET, 'the OAuth body is the one place the secret is sent (KIS flow)');
  assert.ok(h.calls.every(c => !/order|trading|balance/.test(c.u.pathname)), 'quotes only');
  const view = h.client.current();
  assert.equal(view.mode, 'KR'); assert.equal(view.source, 'KIS');
  assert.equal(view.moves.size, members.sectors.length);
  assert.ok([...view.moves.values()].every(v => v === 1.5));
  assert.ok(!JSON.stringify([...view.moves]).includes('12345'), 'no prices kept');
  // Second round: token and holiday answer reused.
  h.advance(5 * 60_000); await h.client.round();
  assert.equal(h.calls.filter(c => c.u.pathname === '/oauth2/tokenP').length, 1);
  assert.equal(h.calls.filter(c => c.u.pathname.endsWith('/chk-holiday')).length, 1);
  // Only the token file is written.
  assert.ok(existsSync(join(h.dir, 'kis-token.json')));
  if (process.platform !== 'win32') assert.equal(statSync(join(h.dir, 'kis-token.json')).mode & 0o777, 0o600);
});

test('a holiday or out-of-session round makes no quote call and leaves no KR view', async t => {
  const holiday = harness(t, { opnd: 'N' });
  assert.equal((await holiday.client.round()).state, 'HOLIDAY');
  assert.equal(holiday.client.current(), null);
  assert.equal(holiday.calls.filter(c => c.u.pathname.endsWith('/intstock-multprice')).length, 0);
  const night = harness(t, { now: Date.parse('2026-11-27T11:30:00Z') });
  assert.equal((await night.client.round()).state, 'OUT_OF_SESSION');
  assert.equal(night.calls.length, 0);
});

test('low coverage gives no KR view; a sector below 70% read is null', async t => {
  const few = harness(t, { skip: new Set(master.companies.slice(0, 100).map(c => c.stockCode)) });
  assert.equal((await few.client.round()).state, 'COVERAGE_LOW'); assert.equal(few.client.current(), null);
  const s = members.sectors.find(x => x.companyIds.length >= 4), id = s.companyIds[0];
  const pct = new Map(master.companies.filter(c => !s.companyIds.includes(c.companyId) || c.companyId === id).map(c => [c.stockCode, 2]));
  const { moves } = computeMoves(pct, master, members);
  assert.equal(moves.get(s.sectorId), null);
});

test('averages use the signed change', () => {
  const s = members.sectors.find(x => x.companyIds.length === 2) ?? members.sectors[0];
  const codes = s.companyIds.map(id => master.companies.find(c => c.companyId === id).stockCode);
  const pct = new Map(master.companies.map(c => [c.stockCode, 0]));
  pct.set(codes[0], 3); pct.set(codes[1], -1);
  const { moves } = computeMoves(pct, master, members);
  const expected = Math.round(s.companyIds.map(id => pct.get(master.companies.find(c => c.companyId === id).stockCode)).reduce((a, b) => a + b, 0) / s.companyIds.length * 100) / 100;
  assert.equal(moves.get(s.sectorId), expected);
});

test('the KR view expires after 15 minutes and at the close', async t => {
  const h = harness(t, { now: Date.parse('2026-11-27T10:55:00Z') });
  await h.client.round(); assert.ok(h.client.current());
  h.advance(10 * 60_000); assert.equal(h.client.current(), null, 'at 20:00 KST');
  const g = harness(t); await g.client.round(); g.advance(16 * 60_000); assert.equal(g.client.current(), null, 'stale');
});

test('a failed token issue waits 10 minutes; an expired-token answer clears the token', async t => {
  let tokenFails = true;
  const h = harness(t, { fail: u => (u.pathname === '/oauth2/tokenP' && tokenFails ? { status: 403, body: { error_code: 'EGW00133' } } : null) });
  await assert.rejects(h.client.round(), /KIS_TOKEN_EGW00133/);
  assert.equal(h.client.status().state, 'FAILED');
  tokenFails = false; h.advance(5 * 60_000);
  await assert.rejects(h.client.round(), /KIS_TOKEN_WAIT/);
  h.advance(6 * 60_000); assert.equal((await h.client.round()).state, 'OK');
  let expired = true;
  const e = harness(t, { fail: u => (u.pathname.endsWith('/intstock-multprice') && expired ? { status: 500, body: { rt_cd: '1', msg_cd: 'EGW00123' } } : null) });
  await assert.rejects(e.client.round(), /KIS_RT_EGW00123/);
  expired = false; e.advance(5 * 60_000); await e.client.round();
  assert.equal(e.calls.filter(c => c.u.pathname === '/oauth2/tokenP').length, 2, 'a new token after the expired answer');
});

test('a restarted client reuses the token on disk; a non-private cache is not trusted', async t => {
  const first = harness(t); await first.client.round();
  assert.equal(first.client.status().tokenPersisted, true);
  const again = harness(t, { dir: first.dir, strictMode: false }); await again.client.round();
  assert.equal(again.calls.filter(c => c.u.pathname === '/oauth2/tokenP').length, 0, 'no new token after a restart');
  const loose = mkdtempSync(join(tmpdir(), 'kis-'));
  writeFileSync(join(loose, 'kis-token.json'), JSON.stringify({ token: 'old', expiresAt: OPEN + 86400000 }));
  if (process.platform !== 'win32') chmodSync(join(loose, 'kis-token.json'), 0o644);
  const strict = harness(t, { dir: loose, strictMode: true }); await strict.client.round();
  assert.equal(strict.calls.filter(c => c.u.pathname === '/oauth2/tokenP').length, 1, 'the loose cache is replaced by a new token');
  assert.ok(strict.calls.filter(c => c.u.pathname.endsWith('/intstock-multprice')).every(c => c.init.headers.authorization !== 'Bearer old'));
});

test('an unwritable cache is reported, and the round still works', async t => {
  const dir = join(mkdtempSync(join(tmpdir(), 'kis-')), 'missing-folder');
  const h = harness(t, { dir }); assert.equal((await h.client.round()).state, 'OK');
  assert.equal(h.client.status().tokenPersisted, false);
});

test('each call has its own time limit, started after the token; the shutdown signal also stops a call', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'kis-')); let started = 0;
  const hang = (url, init) => new Promise((resolve, reject) => {
    const u = new URL(String(url));
    if (u.pathname === '/oauth2/tokenP') return setTimeout(() => resolve({ ok: true, status: 200, json: async () => ({ access_token: 'tok', expires_in: 86400 }) }), 60);
    started = Date.now(); init.signal.addEventListener('abort', () => reject(init.signal.reason));
  });
  const slow = createKisClient({ appkey: APPKEY, appsecret: SECRET, tokenFile: join(dir, 't.json'), master, members, fetchImpl: hang, now: () => OPEN, timeoutMs: 80 });
  const begin = Date.now(); await assert.rejects(slow.round()); const spent = Date.now() - begin;
  assert.ok(started - begin >= 55, 'the holiday call starts after the 60 ms token call'); assert.ok(spent >= 130, 'and still gets its full 80 ms');
  const stop = new AbortController();
  const c = createKisClient({ appkey: APPKEY, appsecret: SECRET, tokenFile: join(dir, 'u.json'), master, members, fetchImpl: hang, now: () => OPEN, signal: stop.signal, timeoutMs: 60_000 });
  const t0 = Date.now(), p = c.round(); setTimeout(() => stop.abort(), 100);
  await assert.rejects(p, error => error === stop.signal.reason);
  assert.ok(Date.now() - t0 < 2000, 'stopped by the shutdown signal, not by the 60 s limit');
});

test('a per-second limit answer is retried once after a pause; a second one fails the round', async t => {
  let limited = 1;
  const h = harness(t, { fail: u => (u.pathname.endsWith('/intstock-multprice') && limited-- > 0 ? { status: 500, body: { rt_cd: '1', msg_cd: 'EGW00201' } } : null) });
  assert.equal((await h.client.round()).state, 'OK');
  assert.equal(h.pauses[0], 1000, 'one second before the retry');
  limited = 2; const g = harness(t, { fail: u => (u.pathname.endsWith('/intstock-multprice') && limited-- > 0 ? { status: 500, body: { rt_cd: '1', msg_cd: 'EGW00201' } } : null) });
  await assert.rejects(g.client.round(), /KIS_RT_EGW00201/);
});

test('companies with no trade yet are missing, not 0%: coverage drops and the KR view is not formed on too few trades', async t => {
  const codes = master.companies.map(c => c.stockCode);
  const some = harness(t, { idle: new Set(codes.slice(0, 30)), pct: () => 2 });
  const r = await some.client.round(); assert.equal(r.state, 'OK'); assert.ok(r.coverage < 1);
  assert.ok([...some.client.current().moves.values()].every(v => v === null || v === 2), 'idle companies do not pull averages to 0');
  const most = harness(t, { idle: new Set(codes.slice(0, 200)) });
  assert.equal((await most.client.round()).state, 'COVERAGE_LOW'); assert.equal(most.client.current(), null);
});

// ---- US basis (related US companies, KIS overseas price) ----
const usMembers = JSON.parse(readFileSync(new URL('../data/us-sector-members.json', import.meta.url), 'utf8'));
const usTickers = [...new Set(usMembers.sectors.flatMap(s => s.tickers))];
function usHarness(t, { now = Date.parse('2026-11-27T13:00:00Z'), venue = () => 'NAS', rate = () => '+1.50', fail = () => null, opnd = 'Y', tradingDay = () => '20261125', dir = mkdtempSync(join(tmpdir(), 'kis-')) } = {}) {
  const calls = [], pauses = []; let time = now;
  const fetchImpl = async url => {
    const u = new URL(String(url)); calls.push(u);
    const f = fail(u, calls.length); if (f) return { ok: false, status: f.status, json: async () => f.body };
    if (u.pathname === '/oauth2/tokenP') return { ok: true, status: 200, json: async () => ({ access_token: 'tok', expires_in: 86400 }) };
    if (u.pathname.endsWith('/chk-holiday')) return { ok: true, status: 200, json: async () => ({ rt_cd: '0', output: [{ bass_dt: u.searchParams.get('BASS_DT'), opnd_yn: opnd }] }) };
    if (u.pathname.endsWith('/dailyprice')) return { ok: true, status: 200, json: async () => ({ rt_cd: '0', output2: [{ xymd: tradingDay(time), rate: '+1.00' }] }) };
    if (u.pathname.endsWith('/intstock-multprice')) {
      const output = []; for (let i = 1; u.searchParams.has('FID_INPUT_ISCD_' + i); i++) output.push({ inter_shrn_iscd: u.searchParams.get('FID_INPUT_ISCD_' + i), prdy_ctrt: '1', prdy_vrss_sign: '2', acml_vol: '10' });
      return { ok: true, status: 200, json: async () => ({ rt_cd: '0', output }) };
    }
    const sym = u.searchParams.get('SYMB').replace('/', '.'), here = venue(sym) === u.searchParams.get('EXCD');
    return { ok: true, status: 200, json: async () => ({ rt_cd: '0', msg_cd: 'MCA00000', output: here ? { rate: rate(sym), last: '123.45', tvol: '1000', base: '120' } : { rate: '', last: '', tvol: '' } }) };
  };
  const client = createKisClient({ appkey: APPKEY, appsecret: SECRET, tokenFile: join(dir, 'kis-token.json'), master, members, fetchImpl, now: () => time,
    pause: async ms => { pauses.push(ms); time += ms; }, usMembers, exchangesFile: join(dir, 'us.json') });
  return { client, calls, pauses, dir, advance: ms => { time += ms; } };
}
const priceCalls = calls => calls.filter(u => u.pathname.endsWith('/overseas-price/v1/quotations/price'));

test('US round: every related ticker quoted on its exchange, 1 s apart; sector averages only; venues remembered', async t => {
  const venue = s => (s.charCodeAt(0) % 3 === 0 ? 'NYS' : 'NAS');
  const h = usHarness(t, { venue });
  const r = await h.client.usRound();
  assert.equal(r.state, 'OK'); assert.equal(r.coverage, 1);
  const view = h.client.currentUs(); assert.equal(view.mode, 'US'); assert.equal(view.source, 'KIS_US');
  assert.ok([...view.moves.values()].every(v => v === null || v === 1.5));
  assert.ok(!JSON.stringify([...view.moves]).includes('123.45'), 'no prices kept');
  assert.ok(h.pauses.every(ms => ms === 1000), '1 s between calls');
  // After a restart (new client, same folder) the remembered exchange is asked directly: one call per ticker.
  const again = usHarness(t, { venue, dir: h.dir }); await again.client.usRound();
  assert.equal(priceCalls(again.calls).length, usTickers.length);
  if (usTickers.includes('BF.B')) assert.equal(priceCalls(again.calls).filter(u => u.searchParams.get('SYMB') === 'BF/B').length, 1, 'dotted tickers use the KIS slash form');
});

test('US round: a ticker on no exchange is skipped for a day; a failed call does not mark it missing', async t => {
  const gone = usTickers[0];
  const h = usHarness(t, { venue: s => (s === gone ? 'NONE' : 'NAS') });
  await h.client.usRound();
  assert.equal(priceCalls(h.calls).filter(u => u.searchParams.get('SYMB') === gone).length, 3, 'all three exchanges tried once');
  assert.equal(h.client.status().us.missed, 1);
  h.advance(15 * 60_000); await h.client.usRound();
  assert.equal(priceCalls(h.calls).filter(u => u.searchParams.get('SYMB') === gone).length, 3, 'not asked again within a day');
  const flaky = usTickers[1];
  const g = usHarness(t, { fail: u => (u.searchParams.get('SYMB') === flaky ? { status: 500, body: { rt_cd: '1', msg_cd: 'EGW00500' } } : null) });
  await g.client.usRound(); assert.equal(g.client.status().us.missed, 0);
});

test('US round stops when the KR window opens on an open day; the US view is not used inside it', async t => {
  const h = usHarness(t, { now: Date.parse('2026-11-26T23:10:00Z') }); // 08:10 KST, open day
  assert.equal((await h.client.round()).state, 'OK');
  assert.equal((await h.client.usRound()).state, 'KR_WINDOW');
  const n = usHarness(t, { now: Date.parse('2026-11-26T22:30:00Z') }); // 07:30 KST
  assert.equal((await n.client.usRound()).state, 'OK'); assert.ok(n.client.currentUs());
  n.advance(35 * 60_000); assert.equal((await n.client.round()).state, 'OK');
  assert.equal(n.client.currentUs(), null, 'not used inside the KR window');
});

test('US rows: signed rate; empty answers, no volume and absurd values are missing', async () => {
  const { usRowPct } = await import('../workers/ai-processing/runtime/kis.mjs');
  assert.equal(usRowPct({ rate: '+0.80', last: '180.1', tvol: '10' }), 0.8);
  assert.equal(usRowPct({ rate: '-2.25', last: '10', tvol: '10' }), -2.25);
  assert.equal(usRowPct({ rate: '', last: '', tvol: '' }), null);
  assert.equal(usRowPct({ rate: '+60', last: '10', tvol: '10' }), null);
  assert.equal(usRowPct({ rate: '+1', last: '10', tvol: '0' }), null);
});

test('the loop runs the US round outside the KR window, only when due', async () => {
  const { startKisLoop } = await import('../workers/ai-processing/runtime/kis.mjs');
  const stop = new AbortController(), logs = []; let usRuns = 0, ticks = 0, due = true;
  const client = { round: async () => ({ state: 'OUT_OF_SESSION' }), usDue: () => due, usRound: async () => { usRuns++; due = false; return { state: 'OK', coverage: 1 }; } };
  await startKisLoop({ client, log: x => logs.push(x), signal: stop.signal, sleep: async () => { if (++ticks === 3) stop.abort(); } });
  assert.equal(usRuns, 1); assert.equal(logs.filter(l => l.event === 'AI_KIS_US').length, 1);
  const inKr = { round: async () => ({ state: 'OK', coverage: 1 }), usDue: () => true, usRound: async () => { throw new Error('must not run'); } };
  const stop2 = new AbortController(); let k = 0;
  await startKisLoop({ client: inKr, log: () => {}, signal: stop2.signal, sleep: async () => { if (++k === 2) stop2.abort(); } });
});

test('the US members file is generated from the catalog and matches the pinned hash', async () => {
  const { generate } = await import('../scripts/tools/us-sector-members.mjs');
  const { US_SECTOR_MEMBERS_SHA256 } = await import('../workers/ai-processing/runtime/kis.mjs');
  const { createHash } = await import('node:crypto');
  const text = readFileSync(new URL('../data/us-sector-members.json', import.meta.url), 'utf8');
  assert.equal(generate(), text);
  assert.equal(createHash('sha256').update(text).digest('hex'), US_SECTOR_MEMBERS_SHA256);
  assert.equal(usMembers.sectors.length, members.sectors.length);
});

test('US session: OPEN only on the trading date 09:30–16:00 New York; closed session read once, then confirmed without quotes', async t => {
  const { usSessionOf } = await import('../workers/ai-processing/runtime/kis.mjs');
  assert.equal(usSessionOf('20261127', Date.parse('2026-11-27T15:00:00Z')), 'OPEN', '10:00 New York (EST)');
  assert.equal(usSessionOf('20261127', Date.parse('2026-11-27T21:30:00Z')), 'CLOSED', '16:30 New York');
  assert.equal(usSessionOf('20261125', Date.parse('2026-11-26T15:00:00Z')), 'CLOSED', 'a holiday: the date is the last session');
  assert.equal(usSessionOf('20260715', Date.parse('2026-07-15T13:45:00Z')), 'OPEN', '09:45 New York (EDT)');
  assert.equal(usSessionOf('20261128', Date.parse('2026-11-27T15:00:00Z')), null, 'a future date is rejected');
  assert.equal(usSessionOf('', Date.parse('2026-11-27T15:00:00Z')), null);
  // Closed: one full read of the completed session, then later rounds only confirm it (no quote calls).
  const h = usHarness(t, { now: Date.parse('2026-11-28T13:00:00Z'), tradingDay: () => '20261127' }); // Sat 22:00 KST
  assert.equal((await h.client.usRound()).state, 'OK');
  const view = h.client.currentUs(); assert.equal(view.tradingDay, '20261127'); assert.equal(view.session, 'CLOSED');
  const before = priceCalls(h.calls).length; h.advance(15 * 60_000);
  assert.equal((await h.client.usRound()).state, 'UNCHANGED'); assert.equal(priceCalls(h.calls).length, before);
  h.advance(60 * 60_000); await h.client.usRound(); assert.ok(h.client.currentUs(), 'confirmed views stay usable');
  // An unverifiable date gives no view.
  const bad = usHarness(t, { tradingDay: () => 'x' }); assert.equal((await bad.client.usRound()).state, 'SESSION_UNKNOWN'); assert.equal(bad.client.currentUs(), null);
  // A good view followed by an unverifiable date: the old view is dropped at once.
  let day = '20261125'; const drop = usHarness(t, { tradingDay: () => day });
  await drop.client.usRound(); assert.ok(drop.client.currentUs());
  day = ''; drop.advance(15 * 60_000); assert.equal((await drop.client.usRound()).state, 'SESSION_UNKNOWN'); assert.equal(drop.client.currentUs(), null);
  // While open, every round quotes again.
  const open = usHarness(t, { now: Date.parse('2026-11-27T15:00:00Z'), tradingDay: () => '20261127' });
  await open.client.usRound(); const n1 = priceCalls(open.calls).length; open.advance(15 * 60_000); await open.client.usRound();
  assert.ok(priceCalls(open.calls).length > n1); assert.equal(open.client.currentUs().session, 'OPEN');
});

test('an in-flight US round stops at 08:10 even before the calendar is known', async t => {
  // 08:06 KST: with 1 s per call the round crosses 08:10 long before 326 tickers are done.
  const h = usHarness(t, { now: Date.parse('2026-11-26T23:06:00Z') });
  const r = await h.client.usRound();
  assert.equal(r.state, 'KR_WINDOW'); assert.ok(priceCalls(h.calls).length < usTickers.length);
  assert.equal(h.client.currentUs(), null);
  // On a known Korean holiday the US round goes on through the day.
  const hol = usHarness(t, { now: Date.parse('2026-11-26T23:06:00Z'), opnd: 'N' });
  hol.advance(10 * 60_000); assert.equal((await hol.client.round()).state, 'HOLIDAY');
  assert.equal((await hol.client.usRound()).state, 'OK'); assert.ok(hol.client.currentUs());
});

test('a repeated per-second limit stops the US round instead of probing other exchanges', async t => {
  const target = usTickers[0];
  const h = usHarness(t, { fail: u => (u.searchParams.get('SYMB') === target.replace('.', '/') && u.pathname.endsWith('/quotations/price') ? { status: 500, body: { rt_cd: '1', msg_cd: 'EGW00201' } } : null) });
  await assert.rejects(h.client.usRound(), /KIS_RT_EGW00201/);
  assert.equal(priceCalls(h.calls).filter(u => u.searchParams.get('SYMB') === target.replace('.', '/')).length, 2, 'one call and its one retry, no other exchange');
  assert.equal(h.client.status().us.state, 'FAILED'); assert.equal(h.client.status().us.missed, 0);
});

test('a KR view from any source is replaced by US outside 08:10–20:00 KST', async () => {
  const { krOnlyInWindow } = await import('../workers/ai-processing/runtime/kis.mjs');
  const kr = { mode: 'KR', moves: new Map([['x', 1]]) };
  assert.equal(krOnlyInWindow(kr, Date.parse('2026-11-27T10:55:00Z')), kr, '19:55 KST');
  assert.deepEqual(krOnlyInWindow(kr, Date.parse('2026-11-27T11:00:00Z')), { mode: 'US', reason: 'OUTSIDE_KR_WINDOW', moves: new Map() }, '20:00 KST');
  const us = { mode: 'US', moves: new Map() }; assert.equal(krOnlyInWindow(us, Date.parse('2026-11-27T11:00:00Z')), us);
});

test('movers (|change| >= 5%) are kept in the KR view in memory only, never in status', async t => {
  const big = new Set(master.companies.slice(0, 3).map(c => c.stockCode));
  const h = harness(t, { pct: c => (big.has(c) ? -6.5 : 1) });
  await h.client.round();
  const movers = h.client.current().movers;
  assert.deepEqual(movers.map(m => m.stockCode).sort(), [...big].sort());
  assert.ok(movers.every(m => m.pct === -6.5 && typeof m.name === 'string'));
  const status = JSON.stringify(h.client.status());
  for (const m of movers) for (const v of ['6.5', m.name, m.stockCode, m.companyId]) assert.ok(!status.includes(v), 'status has ' + v);
});

test('on a holiday the token and the holiday lookup are each followed by a pause before any further call', async t => {
  const h = harness(t, { opnd: 'N' });
  assert.equal((await h.client.round()).state, 'HOLIDAY');
  assert.deepEqual(h.pauses, [1000, 1000]);
});
