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

export const BASE = 'https://openapi.koreainvestment.com:9443', EVERY = 5 * 60_000, BATCH = 30, MIN_COVERAGE = 0.8, PRE_OPEN_MIN_COVERAGE = 0.5;
export const REQUEST_TIMEOUT_MS = 20_000;
export const MARKET_CODE = 'UN', CALL_GAP_MS = 1000, RATE_RETRY_MS = 1000;
// US basis (홈순위-운영개정안 v1.0 §2: outside the KR window and all day on a Korean holiday). Each related US company of
// data/us-sector-members.json is quoted one by one (KIS overseas price, 1 s apart, about 6 minutes for 326 tickers) every
// 15 minutes; the change is the last regular-session change KIS reports (a closed market keeps the last session's
// change; it is never presented as a new price). The exchange of each ticker (NAS/NYS/AMS) is found once and kept in a
// small non-secret file. Only sector averages are kept, in memory.
export const US_SECTOR_MEMBERS_SHA256 = '6aee00c93cbf623641589e60eb36cdaa38cc77f3fd523c26f42c974f655db0de';
// US session: the latest regular-session date (xymd) of a benchmark ticker from the KIS overseas daily price, with the
// New York clock. OPEN only on that date between 09:30 and 16:00 New York time; otherwise CLOSED, and the round's
// changes are that completed session's returns (recorded with its date, never presented as new). An early close
// (13:00) is still labelled OPEN until 16:00; the changes are final then, so the search order is unaffected.
export const US_BENCHMARK = { EXCD: 'NAS', SYMB: 'NVDA' };
export function nyClock(ms) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return { day: p.year + p.month + p.day, minute: Number(p.hour) * 60 + Number(p.minute) };
}
export function usSessionOf(tradingDay, ms) {
  const ny = nyClock(ms);
  if (!/^\d{8}$/.test(tradingDay ?? '') || tradingDay > ny.day) return null;
  return tradingDay === ny.day && ny.minute >= 570 && ny.minute < 960 ? 'OPEN' : 'CLOSED';
}
export const US_EVERY = 15 * 60_000, US_FRESH_MS = 40 * 60_000, US_MIN_COVERAGE = 0.7, US_EXCHANGES = ['NAS', 'NYS', 'AMS'];
export const OPEN_MINUTE = 8 * 60 + 10, CLOSE_MINUTE = 20 * 60, ISSUE_RETRY_MS = 10 * 60_000, TOKEN_MARGIN_MS = 3600_000;
const kst = ms => new Date(ms + 9 * 3600_000);
export const kstDay = ms => kst(ms).toISOString().slice(0, 10).replaceAll('-', '');
export const inSession = ms => { const d = kst(ms), m = d.getUTCHours() * 60 + d.getUTCMinutes(); return m >= OPEN_MINUTE && m < CLOSE_MINUTE; };

// A KR market view outside 08:10–20:00 KST is replaced by US (no moves): the basis switches at 20:00 whatever its source.
export const krOnlyInWindow = (m, at) => (m?.mode === 'KR' && !inSession(at) ? { mode: 'US', reason: 'OUTSIDE_KR_WINDOW', moves: new Map() } : m);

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

// Signed change in percent from one KIS overseas price answer, or null (unknown symbol on that exchange gives empty fields).
export function usRowPct(o) {
  const rate = String(o?.rate ?? '').trim(), last = String(o?.last ?? '').trim(), tvol = String(o?.tvol ?? '').trim();
  if (!/^[+-]?\d+(\.\d+)?$/.test(rate) || !/^\d+(\.\d+)?$/.test(last) || Number(last) <= 0 || !/^\d+$/.test(tvol) || Number(tvol) === 0) return null;
  const v = Number(rate); return Math.abs(v) > 50 ? null : v;
}

// US sector averages: same rule as the Korean one (≥70% and ≥min(3,N) of a sector's tickers read).
export function computeUsMoves(pctByTicker, usMembers) {
  const all = new Set(usMembers.sectors.flatMap(s => s.tickers)), moves = new Map();
  for (const s of usMembers.sectors) {
    const values = s.tickers.filter(t => pctByTicker.has(t)).map(t => pctByTicker.get(t)), n = s.tickers.length;
    const covered = n > 0 && values.length >= 0.7 * n && values.length >= Math.min(3, n);
    moves.set(s.sectorId, covered ? Math.round(values.reduce((a, b) => a + b, 0) / values.length * 100) / 100 : null);
  }
  return { moves, coverage: Math.round([...all].filter(t => pctByTicker.has(t)).length / all.size * 1000) / 1000 };
}

const code = (prefix, value) => prefix + '_' + (String(value ?? '').replace(/[^A-Z0-9]/gi, '').toUpperCase().slice(0, 20) || 'UNKNOWN');

export function createKisClient({ appkey, appsecret, tokenFile, master, members, fetchImpl = fetch, now = Date.now, signal, pause = async () => {}, strictMode = process.platform !== 'win32', timeoutMs = REQUEST_TIMEOUT_MS, usMembers = null, exchangesFile = null, onOpenDay = () => {} }) {
  if (!/^[A-Za-z0-9]{20,64}$/.test(appkey ?? '') || !/^[A-Za-z0-9+/=]{100,400}$/.test(appsecret ?? '') || appkey === appsecret) throw new Error('KIS_KEY_INVALID');
  const codes = master.companies.map(c => c.stockCode);
  let token = null, nextIssue = 0, current = null, last = { state: 'NOT_RUN', at: null }, tokenPersisted = null;
  // Every call: no redirects (the key and secret must never reach another origin) and a bounded wait.
  const options = () => ({ redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs) });
  const openDays = new Map();
  const usTickers = usMembers ? [...new Set(usMembers.sectors.flatMap(x => x.tickers))].sort() : [];
  let usCurrent = null, usLast = { state: usMembers ? 'NOT_RUN' : 'OFF', at: null }, nextUs = 0;
  // Exchange of each ticker, and tickers no exchange answered (tried again after a day). Not secret; a damaged file is ignored.
  const venues = (() => { try { const v = JSON.parse(readFileSync(exchangesFile, 'utf8')); return { exchanges: new Map(Object.entries(v.exchanges ?? {}).filter(([t, e]) => usTickers.includes(t) && US_EXCHANGES.includes(e))),
    missed: new Map(Object.entries(v.missed ?? {}).filter(([t, at]) => usTickers.includes(t) && Number.isFinite(at))) }; } catch { return { exchanges: new Map(), missed: new Map() }; } })();
  const saveVenues = () => { if (!exchangesFile) return; const temp = exchangesFile + '.tmp-' + process.pid;
    try { writeFileSync(temp, JSON.stringify({ exchanges: Object.fromEntries(venues.exchanges), missed: Object.fromEntries(venues.missed) })); renameSync(temp, exchangesFile); } catch { rmSync(temp, { force: true }); } };
  // Inside 08:10–20:00 KST the KR basis applies unless the day is a known Korean holiday (the KR round checks the calendar).
  const krActive = at => inSession(at) && openDays.get(kstDay(at)) !== false;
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
    await pause(CALL_GAP_MS); // the token call counts toward the per-second limit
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
    // Kept durably too (market-basis.mjs): the selection basis of drafts follows the trading calendar.
    try { onOpenDay(day, row.opnd_yn === 'Y', now()); } catch { /* the quote round does not depend on it */ }
    await pause(CALL_GAP_MS); // a fresh lookup counts toward the per-second limit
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
    // 08:10–09:00 only NXT trades: a lower bar (50%) so the KR basis can start at 08:10 (full review 2026-11-29).
    const minute = (finishedAt + 9 * 3600_000) % 86400000 / 60000;
    if (coverage < (minute < 9 * 60 ? PRE_OPEN_MIN_COVERAGE : MIN_COVERAGE)) return (last = { state: 'COVERAGE_LOW', at: finishedAt, coverage });
    // Movers (|change| >= 5%) for the unexplained-mover search: company, name, code and change, in memory only.
    const movers = master.companies.filter(c => pct.has(c.stockCode) && Math.abs(pct.get(c.stockCode)) >= 5)
      .map(c => ({ companyId: c.companyId, name: c.name, stockCode: c.stockCode, pct: pct.get(c.stockCode) }));
    current = { mode: 'KR', reason: null, source: 'KIS', moves, movers, finishedAt, coverage };
    return (last = { state: 'OK', at: finishedAt, coverage });
  }
  // One US quote: the known exchange, or each exchange in turn the first time. A token error stops the round.
  async function usQuote(ticker) {
    const order = venues.exchanges.has(ticker) ? [venues.exchanges.get(ticker)] : US_EXCHANGES;
    let errored = false;
    for (const ex of order) {
      let j = null;
      try { j = await get('/uapi/overseas-price/v1/quotations/price', 'HHDFS00000300', { AUTH: '', EXCD: ex, SYMB: ticker.replace('.', '/') }); }
      catch (error) { await pause(CALL_GAP_MS); if (/^KIS_TOKEN/.test(error?.message ?? '') || error?.message === 'KIS_RT_EGW00201') throw error; errored = true; continue; }
      await pause(CALL_GAP_MS);
      const v = usRowPct(j.output);
      if (v !== null) { if (venues.exchanges.get(ticker) !== ex) { venues.exchanges.set(ticker, ex); venues.missed.delete(ticker); } return v; }
    }
    // Only a clean "not on this exchange" answer changes the venue record; a failed call is just missing this round.
    if (!errored) { if (venues.exchanges.has(ticker)) venues.exchanges.delete(ticker); else venues.missed.set(ticker, now()); }
    return null;
  }
  async function usAttempt() {
    const startedAt = now(); nextUs = startedAt + US_EVERY;
    if (krActive(startedAt)) return (usLast = { state: 'KR_WINDOW', at: startedAt });
    // Session first: an unverifiable trading date gives no US view.
    const daily = await get('/uapi/overseas-price/v1/quotations/dailyprice', 'HHDFS76240000', { AUTH: '', ...US_BENCHMARK, GUBN: '0', BYMD: '', MODP: '0' });
    await pause(CALL_GAP_MS);
    const tradingDay = Array.isArray(daily.output2) ? String(daily.output2[0]?.xymd ?? '') : '', session = usSessionOf(tradingDay, now());
    if (!session) { usCurrent = null; return (usLast = { state: 'SESSION_UNKNOWN', at: now() }); }
    // A closed market whose completed session was already read: nothing changed, the same view is confirmed.
    if (session === 'CLOSED' && usCurrent?.session === 'CLOSED' && usCurrent.tradingDay === tradingDay) {
      usCurrent = { ...usCurrent, checkedAt: now() };
      return (usLast = { state: 'UNCHANGED', at: now(), coverage: usCurrent.coverage, tradingDay, session });
    }
    const pct = new Map();
    for (const t of usTickers) {
      if (krActive(now())) { saveVenues(); return (usLast = { state: 'KR_WINDOW', at: now() }); }
      if (!venues.exchanges.has(t) && now() - (venues.missed.get(t) ?? 0) < 86400000) continue;
      const v = await usQuote(t); if (v !== null) pct.set(t, v);
    }
    saveVenues();
    const finishedAt = now(), { moves, coverage } = computeUsMoves(pct, usMembers);
    if (coverage < US_MIN_COVERAGE) return (usLast = { state: 'COVERAGE_LOW', at: finishedAt, coverage });
    usCurrent = { mode: 'US', reason: null, source: 'KIS_US', moves, finishedAt, checkedAt: finishedAt, coverage, tradingDay, session };
    return (usLast = { state: 'OK', at: finishedAt, coverage, tradingDay, session });
  }
  async function usRound() {
    try { return await usAttempt(); }
    catch (error) { usLast = { state: 'FAILED', at: now(), reason: /^KIS_[A-Z_0-9]+$/.test(error?.message ?? '') ? error.message : 'KIS_FAILED' }; throw error; }
    finally { saveVenues(); } // exchanges learned so far survive a failed round
  }
  async function round() {
    try { return await attempt(); }
    catch (error) { last = { state: 'FAILED', at: now(), reason: /^KIS_[A-Z_0-9]+$/.test(error?.message ?? '') ? error.message : 'KIS_FAILED' }; throw error; }
  }
  return {
    round, usRound,
    usDue: () => Boolean(usMembers) && now() >= nextUs,
    // The US view (outside the KR window, or a Korean holiday) while the last good US round is fresh.
    currentUs: () => (usCurrent && now() - usCurrent.checkedAt <= US_FRESH_MS && !krActive(now()) ? usCurrent : null),
    // The KR market view while the last good round is fresh; otherwise null (the caller falls back to US).
    current: () => (current && now() - current.finishedAt <= FRESH_MS && inSession(now()) ? current : null),
    status: () => ({ ...last, tokenPersisted, us: { ...usLast, exchanges: venues.exchanges.size, missed: venues.missed.size } }),
  };
}

export function startKisLoop({ client, log, signal, sleep, every = EVERY }) {
  return (async () => {
    while (!signal.aborted) {
      let state = null;
      try { const r = await client.round(); state = r.state; if (r.state !== 'OUT_OF_SESSION') log({ event: 'AI_KIS', state: r.state, coverage: r.coverage ?? null }); }
      catch (error) { if (!signal.aborted) log({ event: 'AI_KIS_FAILED', reason: /^KIS_[A-Z_0-9]+$/.test(error?.message ?? '') ? error.message : 'KIS_FAILED' }); }
      // US basis: outside the KR window or on a Korean holiday, every 15 minutes.
      if ((state === 'OUT_OF_SESSION' || state === 'HOLIDAY') && client.usDue?.() && !signal.aborted) {
        try { const u = await client.usRound(); log({ event: 'AI_KIS_US', state: u.state, coverage: u.coverage ?? null }); }
        catch (error) { if (!signal.aborted) log({ event: 'AI_KIS_US_FAILED', reason: /^KIS_[A-Z_0-9]+$/.test(error?.message ?? '') ? error.message : 'KIS_FAILED' }); }
      }
      await sleep(every).catch(() => {});
    }
  })();
}
