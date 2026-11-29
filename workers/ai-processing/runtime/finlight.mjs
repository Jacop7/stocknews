// Finlight Pro Light (owner subscribed 2026-11-28, $29/month, 10,000 requests a month): Korean market news discovery.
// Decision B: news is a signal only — article URL, title, publication time and the company tickers Finlight resolves
// go straight to news signals (store.recordNewsSignals: no job, no fetch path, no body); summary/content are kept only as news-facts snapshots of listed outlets (docs/news-facts-plan.md).
// Sources: the Korean-language outlets Finlight covers (checked 2026-11-28). One request every 10 minutes for the
// last hour (a second page only when the first is full), at most 300 a UTC day and 9,300 in any rolling 31 days (counted over 32 UTC day buckets, so never under-counted) (Finlight resets
// its 10,000 at the account's billing date, so 300 a day can never exceed it in any billing period), counted in
// the processor database. The API key travels only in the X-API-KEY header to api.finlight.me; redirects are refused;
// errors carry only a status code; requests stop with the service or after 20 seconds.
const API = 'https://api.finlight.me/v2/articles';
export const SOURCES = ['biz.chosun.com', 'news.einfomax.co.kr', 'www.hankyung.com', 'www.mk.co.kr', 'www.newspim.com', 'www.sedaily.com', 'www.yna.co.kr'];
export const EVERY = 10 * 60_000, MAX_PER_DAY = 300, MAX_PER_31_DAYS = 9300;
// Daily split (docs/news-match-plan.md §2): the regular passes stop at 255 (no second page from 230), so at least 45
// requests a UTC day stay for company searches of unexplained movers, which may use up to the 300 cap.
export const REGULAR_CAP = 255, SECOND_PAGE_CAP = 230, MOVER_CAP = 45;
// Separate mover accounting (docs/foreign-issue-plan.md §1): from the UTC day after the upgrade, regular requests are
// counted as (total − mover), so mover searches never eat into the regular 255 and are themselves held to 45 a day.
// On the upgrade day the earlier shared rule applies (that day's total mixes both kinds).

export function createFinlightClient({ apiKey, db, fetchImpl = fetch, now = Date.now, signal }) {
  if (typeof apiKey !== 'string' || !/^[A-Za-z0-9_.-]{20,200}$/.test(apiKey)) throw new Error('FINLIGHT_KEY_INVALID');
  db.exec(`CREATE TABLE IF NOT EXISTS finlight_ledger(day TEXT PRIMARY KEY,used INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS finlight_mover_ledger(day TEXT PRIMARY KEY,used INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS finlight_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT`);
  const today = () => new Date(now()).toISOString().slice(0, 10);
  // The first UTC day of the split accounting: the day after this client first ran with it.
  db.prepare("INSERT OR IGNORE INTO finlight_meta VALUES ('split_from',?)").run(new Date(now() + 86400000).toISOString().slice(0, 10));
  // kind: 'regular' (cap 255, or 230 for a second page) or 'mover'. Total and mover counts rise in one transaction.
  function reserve(kind = 'regular', regularCap = REGULAR_CAP) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const day = today(), since = new Date(now() - 31 * 86400000).toISOString().slice(0, 10);
      const total = db.prepare('SELECT used FROM finlight_ledger WHERE day=?').get(day)?.used ?? 0;
      const mover = db.prepare('SELECT used FROM finlight_mover_ledger WHERE day=?').get(day)?.used ?? 0;
      const usedWindow = db.prepare('SELECT coalesce(sum(used),0) n FROM finlight_ledger WHERE day>=?').get(since).n;
      const split = day >= db.prepare("SELECT value FROM finlight_meta WHERE key='split_from'").get().value;
      const allowed = total < MAX_PER_DAY && usedWindow < MAX_PER_31_DAYS && (kind === 'mover'
        ? (split ? mover < MOVER_CAP : true)
        : (split ? total - mover : total) < regularCap);
      if (!allowed) throw new Error('FINLIGHT_BUDGET');
      db.prepare('INSERT INTO finlight_ledger VALUES (?,1) ON CONFLICT(day) DO UPDATE SET used=used+1').run(day);
      if (kind === 'mover') db.prepare('INSERT INTO finlight_mover_ledger VALUES (?,1) ON CONFLICT(day) DO UPDATE SET used=used+1').run(day);
      db.exec('COMMIT');
    } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
  }
  async function request(query, kind, cap) {
    reserve(kind, cap);
    const response = await fetchImpl(API, { method: 'POST', redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000),
      headers: { 'X-API-KEY': apiKey, 'Content-Type': 'application/json', accept: 'application/json', 'User-Agent': 'JudojuNews-Discovery/1.0' },
      body: JSON.stringify(query) });
    if (!response.ok) throw new Error('FINLIGHT_HTTP_' + response.status);
    const body = await response.json();
    if (!Array.isArray(body?.articles)) throw new Error('FINLIGHT_RESPONSE_INVALID');
    return body.articles.slice(0, 100);
  }
  const page = (n, from) => request({ language: 'ko', sources: SOURCES, includeEntities: true, orderBy: 'createdAt', order: 'DESC', pageSize: 100, page: n, from },
    'regular', n === 1 ? REGULAR_CAP : SECOND_PAGE_CAP);
  // Tickers as EXCHANGE:SYMBOL (e.g. XKRX:078930), at most 10 per article, only well-formed values.
  const tickers = companies => [...new Set((Array.isArray(companies) ? companies : []).flatMap(c => {
    const t = String(c?.primaryListing?.ticker ?? c?.ticker ?? ''), x = String(c?.primaryListing?.exchangeCode ?? c?.exchange ?? '');
    return /^[A-Za-z0-9.]{1,12}$/.test(t) && /^[A-Z0-9]{2,8}$/.test(x) ? [x + ':' + t] : [];
  }))].slice(0, 10);
  const toEntries = (articles, at) => articles.flatMap(a => {
    try {
      const u = new URL(a.link);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return [];
      const published = Date.parse(a.publishDate);
      // The summary (and author) are kept only as a news-facts snapshot of a listed outlet (docs/news-facts-plan.md §1).
      return [{ sourceId: 'finlight:kr', url: u.href, title: String(a.title ?? '').slice(0, 300), tickers: tickers(a.companies),
        ...(typeof a.summary === 'string' ? { summary: a.summary.slice(0, 4000) } : {}),
        ...(typeof a.author === 'string' ? { author: a.author.slice(0, 200) } : Array.isArray(a.authors) ? { author: a.authors.filter(x => typeof x === 'string').join(', ').slice(0, 200) } : {}),
        lastSeen: Number.isFinite(published) ? Math.min(published, at) : at, expiresAt: at + 7 * 86400000 }];
    } catch { return []; }
  });
  return {
    async pass() {
      const at = now(), from = new Date(at - 3600_000).toISOString();
      const first = await page(1, from);
      // A second page that cannot be read (budget, HTTP, timeout) never discards the first page.
      let second = [], partial = null;
      if (first.length === 100) { try { second = await page(2, from); } catch (error) { if (signal?.aborted) throw error; partial = /^FINLIGHT_[A-Z_0-9]+$/.test(error?.message ?? '') ? error.message : 'FINLIGHT_PAGE2_FAILED'; } }
      return { partial, requestsToday: db.prepare('SELECT used FROM finlight_ledger WHERE day=?').get(today())?.used ?? 0, entries: toEntries([...first, ...second], at) };
    },
    // One company search for an unexplained mover (news-match plan §2): the company name as a phrase, the last 24 hours,
    // the same seven outlets; may use the daily allowance up to the 300 cap.
    async search(name) {
      if (typeof name !== 'string' || name.trim().length < 2 || name.length > 40 || /["\\]/.test(name)) throw new Error('FINLIGHT_QUERY_INVALID');
      const at = now();
      const found = await request({ query: '"' + name.trim() + '"', language: 'ko', sources: SOURCES, includeEntities: true, orderBy: 'publishDate', order: 'DESC',
        pageSize: 20, from: new Date(at - 86400000).toISOString() }, 'mover');
      return { entries: toEntries(found, at) };
    },
  };
}

export function startFinlightLoop({ client, record, log, signal, sleep, every = EVERY }) {
  return (async () => {
    while (!signal.aborted) {
      try { const r = await client.pass(); log({ event: 'AI_FINLIGHT', entries: r.entries.length, ...(r.partial ? { partial: r.partial } : {}), withTickers: r.entries.filter(e => e.tickers.length).length, requestsToday: r.requestsToday, ...record(r.entries) }); }
      catch (error) { if (!signal.aborted) log({ event: 'AI_FINLIGHT_FAILED', reason: /^FINLIGHT_[A-Z_0-9]+$/.test(error?.message ?? '') ? error.message : 'FINLIGHT_FAILED' }); }
      await sleep(typeof every === 'function' ? every() : every).catch(() => {});
    }
  })();
}
