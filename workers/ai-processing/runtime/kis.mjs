// Korea Investment & Securities (KIS) Open API, quotes only (owner 2026-11-28: "한국투자증권으로 했어"). Replaces the
// PC capture of docs/sector-news-plan.md §3. Window = the KR basis of 홈순위-운영개정안 v1.0 §2 (latest): on a Korean
// open day (KIS holiday API) from 08:10 to before 20:00 KST; otherwise US. Every 5 minutes the change from the previous
// close of the 339 catalog companies is read from the combined KRX+NXT quote (market code UN, one quote per company,
// never two markets averaged) in batches of 30, and only the sector averages
// are kept, in memory, to order the GNews sector searches. Company prices are never stored, logged or shown.
// No order or account endpoint is used. The access token (24 h) is cached in one 0600 file and reused; a failed
// issue waits 10 minutes, because KIS limits how often a token may be issued.
import { readFileSync, writeFileSync, renameSync, lstatSync, rmSync } from 'node:fs';
import { FRESH_MS } from './market.mjs';

export const BASE = 'https://openapi.koreainvestment.com:9443', EVERY = 5 * 60_000, BATCH = 30, MIN_COVERAGE = 0.8;
export const REQUEST_TIMEOUT_MS = 20_000;
export const MARKET_CODE = 'UN', CALL_GAP_MS = 500, RATE_RETRY_MS = 1000;
export const OPEN_MINUTE = 8 * 60 + 10, CLOSE_MINUTE = 20 * 60, ISSUE_RETRY_MS = 10 * 60_000, TOKEN_MARGIN_MS = 3600_000;
const kst = ms => new Date(ms + 9 * 3600_000);
export const kstDay = ms => kst(ms).toISOString().slice(0, 10).replaceAll('-', '');
export const inSession = ms => { const d = kst(ms), m = d.getUTCHours() * 60 + d.getUTCMinutes(); return m >= OPEN_MINUTE && m < CLOSE_MINUTE; };

// Signed change in percent from one multi-quote row, or null. prdy_vrss_sign: 1 limit up, 2 up, 3 flat, 4 limit down, 5 down.
// A company with no trade yet today (acml_vol 0, e.g. 08:10–09:00 for one not traded on NXT) is missing, not 0%:
// plan §2 uses only a real last trade, never the previous close as a current price.
export function rowPct(row) {
  if (!/^\d{6}$/.test(row?.inter_shrn_iscd ?? '') || !/^-?\d+(\.\d+)?$/.test(String(row?.prdy_ctrt ?? '').trim())) return null;
  if (!/^\d+$/.test(String(row?.acml_vol ?? '').trim()) || Number(row.acml_vol) === 0) return null;
  const size = Math.abs(Number(row.prdy_ctrt)), sign = String(row.prdy_vrss_sign ?? '');
  if (!['1', '2', '3', '4', '5'].includes(sign) || size > 30) return null;
  return sign === '4' || sign === '5' ? -size : sign === '3' ? 0 : size;
}

// Sector averages with the rule of plan §3.4: equal weight; a number only with ≥70% and ≥min(3,N) members read.
export function computeMoves(pctByCode, master, members) {
  const byId = new Map(master.companies.map(c => [c.companyId, c.stockCode]));
  const read = master.companies.filter(c => pctByCode.has(c.stockCode)).length;
  const moves = new Map();
  for (const s of members.sectors) {
    const values = s.companyIds.map(id => pctByCode.get(byId.get(id))).filter(v => v !== undefined), n = s.companyIds.length;
    const covered = values.length >= 0.7 * n && values.length >= Math.min(3, n);
    moves.set(s.sectorId, covered ? Math.round(values.reduce((a, b) => a + b, 0) / values.length * 100) / 100 : null);
  }
  return { moves, coverage: Math.round(read / master.companies.length * 1000) / 1000 };
}

const code = (prefix, value) => prefix + '_' + (String(value ?? '').replace(/[^A-Z0-9]/gi, '').toUpperCase().slice(0, 20) || 'UNKNOWN');

export function createKisClient({ appkey, appsecret, tokenFile, master, members, fetchImpl = fetch, now = Date.now, signal, pause = async () => {}, strictMode = process.platform !== 'win32', timeoutMs = REQUEST_TIMEOUT_MS }) {
  if (!/^[A-Za-z0-9]{20,64}$/.test(appkey ?? '') || !/^[A-Za-z0-9+/=]{100,400}$/.test(appsecret ?? '') || appkey === appsecret) throw new Error('KIS_KEY_INVALID');
  const codes = master.companies.map(c => c.stockCode);
  let token = null, nextIssue = 0, current = null, last = { state: 'NOT_RUN', at: null }, tokenPersisted = null;
  // Every call: no redirects (the key and secret must never reach another origin) and a bounded wait.
  const options = () => ({ redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs) });
  const openDays = new Map();
  const readToken = () => {
    try { const st = lstatSync(tokenFile); if (!st.isFile()) return null;
      // A cache that is not private (0600) is not trusted: removed and a new token is issued.
      if (strictMode && (st.mode & 0o777) !== 0o600) { rmSync(tokenFile, { force: true }); return null; }
      const v = JSON.parse(readFileSync(tokenFile, 'utf8'));
      return typeof v?.token === 'string' && Number.isFinite(v.expiresAt) ? v : null; } catch { return null; }
  };
  async function accessToken() {
    token ??= readToken();
    if (token && token.expiresAt - now() > TOKEN_MARGIN_MS) return token.token;
    if (now() < nextIssue) throw new Error('KIS_TOKEN_WAIT');
    nextIssue = now() + ISSUE_RETRY_MS;
    const r = await fetchImpl(BASE + '/oauth2/tokenP', { method: 'POST', ...options(), headers: { 'content-type': 'application/json' }, body: JSON.stringify({ grant_type: 'client_credentials', appkey, appsecret }) });
    const j = await r.json().catch(() => null);
    if (!r.ok || typeof j?.access_token !== 'string' || !Number.isFinite(j.expires_in)) throw new Error(code('KIS_TOKEN', j?.error_code ?? r.status));
    token = { token: j.access_token, expiresAt: now() + j.expires_in * 1000 };
    const temp = tokenFile + '.tmp-' + process.pid;
    // KIS requires the key and secret in this one JSON body (official OAuth flow); everywhere else they are headers.
    try { writeFileSync(temp, JSON.stringify(token), { mode: 0o600 }); renameSync(temp, tokenFile); tokenPersisted = true; } catch { rmSync(temp, { force: true }); tokenPersisted = false; }
    return token.token;
  }
  async function get(path, tr, params, retried = false) {
    const bearer = await accessToken(); // the token first, so each call gets its own full time budget
    const r = await fetchImpl(BASE + path + '?' + new URLSearchParams(params), { ...options(), headers: { authorization: 'Bearer ' + bearer, appkey, appsecret, tr_id: tr, custtype: 'P', 'content-type': 'application/json; charset=utf-8' } });
    const j = await r.json().catch(() => null);
    if (j?.msg_cd === 'EGW00123' || j?.msg_cd === 'EGW00121') { token = null; rmSync(tokenFile, { force: true }); nextIssue = 0; }
    // Calls per second exceeded: one retry after a second, then the round fails.
    if (j?.msg_cd === 'EGW00201' && !retried) { await pause(RATE_RETRY_MS); return get(path, tr, params, true); }
    if (!r.ok || j?.rt_cd !== '0') throw new Error(code('KIS_RT', j?.msg_cd ?? r.status));
    return j;
  }
  async function isOpenDay(day) {
    if (openDays.has(day)) return openDays.get(day);
    const j = await get('/uapi/domestic-stock/v1/quotations/chk-holiday', 'CTCA0903R', { BASS_DT: day, CTX_AREA_NK: '', CTX_AREA_FK: '' });
    const row = Array.isArray(j.output) ? j.output.find(o => o?.bass_dt === day) : null;
    if (!row || !['Y', 'N'].includes(row.opnd_yn)) throw new Error('KIS_HOLIDAY_FORMAT');
    openDays.clear(); openDays.set(day, row.opnd_yn === 'Y');
    return row.opnd_yn === 'Y';
  }
  async function attempt() {
    const startedAt = now();
    if (!inSession(startedAt)) return (last = { state: 'OUT_OF_SESSION', at: startedAt });
    if (!await isOpenDay(kstDay(startedAt))) return (last = { state: 'HOLIDAY', at: startedAt });
    const pct = new Map(), wanted = new Set(codes);
    for (let i = 0; i < codes.length; i += BATCH) {
      const params = {}; codes.slice(i, i + BATCH).forEach((c, k) => { params['FID_COND_MRKT_DIV_CODE_' + (k + 1)] = MARKET_CODE; params['FID_INPUT_ISCD_' + (k + 1)] = c; });
      const j = await get('/uapi/domestic-stock/v1/quotations/intstock-multprice', 'FHKST11300006', params);
      for (const row of Array.isArray(j.output) ? j.output : []) { const v = rowPct(row); if (v !== null && wanted.has(row.inter_shrn_iscd)) pct.set(row.inter_shrn_iscd, v); }
      await pause(CALL_GAP_MS);
    }
    const finishedAt = now(), { moves, coverage } = computeMoves(pct, master, members);
    if (coverage < MIN_COVERAGE) return (last = { state: 'COVERAGE_LOW', at: finishedAt, coverage });
    current = { mode: 'KR', reason: null, source: 'KIS', moves, finishedAt, coverage };
    return (last = { state: 'OK', at: finishedAt, coverage });
  }
  async function round() {
    try { return await attempt(); }
    catch (error) { last = { state: 'FAILED', at: now(), reason: /^KIS_[A-Z_0-9]+$/.test(error?.message ?? '') ? error.message : 'KIS_FAILED' }; throw error; }
  }
  return {
    round,
    // The KR market view while the last good round is fresh; otherwise null (the caller falls back to US).
    current: () => (current && now() - current.finishedAt <= FRESH_MS && inSession(now()) ? current : null),
    status: () => ({ ...last, tokenPersisted }),
  };
}

export function startKisLoop({ client, log, signal, sleep, every = EVERY }) {
  return (async () => {
    while (!signal.aborted) {
      try { const r = await client.round(); if (r.state !== 'OUT_OF_SESSION') log({ event: 'AI_KIS', state: r.state, coverage: r.coverage ?? null }); }
      catch (error) { if (!signal.aborted) log({ event: 'AI_KIS_FAILED', reason: /^KIS_[A-Z_0-9]+$/.test(error?.message ?? '') ? error.message : 'KIS_FAILED' }); }
      await sleep(every).catch(() => {});
    }
  })();
}
