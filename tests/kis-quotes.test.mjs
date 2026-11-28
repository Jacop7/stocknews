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
  assert.deepEqual(h.pauses, quotes.map(() => 500), '500 ms between quote calls');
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
