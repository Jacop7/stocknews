// Unexplained movers (docs/news-match-plan.md §2, owner 2026-11-29): during the KR window, a company whose change from the
// previous close is at least 5% (KIS round, in memory) and that no recent news signal or today's DART filing explains is
// searched by name — GNews (one moved-sector slot) and Finlight (one search every 5 minutes, its own 45 a day) — and, only when both
// answered with no result naming it, by Google (Serper), keeping only the company's own press/IR pages.
// Stored: when each company was searched by which provider and the outcome (FOUND / NONE / FAILED) — never a price or change.
import { namesInTitle } from './evidence-match.mjs';

const hour = 3600_000, day = 24 * hour;
export const MOVE_MIN = 5, EXPLAIN_WINDOW = 12 * hour, API_COOLDOWN = 2 * hour, GOOGLE_COOLDOWN = 4 * hour, GOOGLE_PER_DAY = 50;
export const OUTCOMES = ['FOUND', 'NONE', 'FAILED'];
const kstDay = ms => new Date(ms + 9 * hour).toISOString().slice(0, 10).replaceAll('-', '');

export function ensureMoverTables(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS mover_searches(company_id TEXT NOT NULL,provider TEXT NOT NULL,last_at INTEGER NOT NULL,outcome TEXT NOT NULL,
      PRIMARY KEY(company_id,provider)) STRICT;
    CREATE TABLE IF NOT EXISTS google_ledger(day TEXT PRIMARY KEY,used INTEGER NOT NULL) STRICT`);
}

// Does a search result name the company? Title with the company name (same boundary rules as matching) or its ticker.
export const namesCompany = (entries, mover, names) => entries.some(e => namesInTitle(e.title, names).includes(mover.name) ||
  (Array.isArray(e.tickers) && e.tickers.some(t => String(t).endsWith(':' + mover.stockCode))));

// Movers no recent titled news signal (12 h) or today's DART filing (receipt date, KST) explains, largest move first.
export function unexplainedMovers(db, movers, names, now) {
  if (!movers?.length) return [];
  const signals = db.prepare("SELECT title,tickers FROM news_signals WHERE last_seen>? AND coalesce(title,'')<>'' AND kind<>'REPORT'").all(now - EXPLAIN_WINDOW)
    .map(row => ({ title: row.title, tickers: (() => { try { return JSON.parse(row.tickers ?? '[]'); } catch { return []; } })() }));
  const today = kstDay(now);
  const filings = db.prepare("SELECT url,payload FROM jobs WHERE url LIKE 'https://dart.fss.or.kr/%'").all().flatMap(row => {
    const date = /rcpNo=(\d{8})\d{6}/.exec(row.url)?.[1]; if (date !== today) return [];
    try { return [String(JSON.parse(row.payload).title ?? '')]; } catch { return []; }
  });
  return movers.filter(m => !namesCompany(signals, m, names) && !filings.some(title => title.startsWith(m.name + ' ')))
    .sort((a, b) => Math.abs(b.pct) - Math.abs(a.pct) || (a.companyId < b.companyId ? -1 : 1));
}

const last = (db, companyId, provider) => db.prepare('SELECT last_at,outcome FROM mover_searches WHERE company_id=? AND provider=?').get(companyId, provider);
export const dueFor = (db, companyId, provider, now, cooldown = API_COOLDOWN) => { const row = last(db, companyId, provider); return !row || now - row.last_at >= cooldown; };
export function recordSearch(db, companyId, provider, outcome, now) {
  if (!OUTCOMES.includes(outcome)) throw new Error('MOVER_OUTCOME_INVALID');
  db.prepare('INSERT INTO mover_searches VALUES (?,?,?,?) ON CONFLICT(company_id,provider) DO UPDATE SET last_at=excluded.last_at,outcome=excluded.outcome').run(companyId, provider, now, outcome);
}
// Google only after both news APIs answered normally with nothing naming the company in the last two hours.
export function googleEligible(db, companyId, now) {
  const ok = provider => { const row = last(db, companyId, provider); return row?.outcome === 'NONE' && now - row.last_at < API_COOLDOWN; };
  return ok('finlight') && ok('gnews') && dueFor(db, companyId, 'google', now, GOOGLE_COOLDOWN);
}
// Reserves one Google request for the UTC day before it is sent (a crash never under-counts).
export function reserveGoogle(db, now) {
  const today = new Date(now).toISOString().slice(0, 10);
  db.exec('BEGIN IMMEDIATE');
  try {
    const used = db.prepare('SELECT used FROM google_ledger WHERE day=?').get(today)?.used ?? 0;
    if (used >= GOOGLE_PER_DAY) { db.exec('ROLLBACK'); return false; }
    db.prepare('INSERT INTO google_ledger VALUES (?,1) ON CONFLICT(day) DO UPDATE SET used=used+1').run(today);
    db.exec('COMMIT'); return true;
  } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
}
// Google results kept: https pages on a host registered as this company's official site (press/IR), as company links.
export function officialLinks(links, mover, hosts, now) {
  const own = new Set([...hosts].filter(([, company]) => company === mover.name).map(([host]) => host));
  return links.flatMap(link => {
    try {
      const u = new URL(link.url); if (u.protocol !== 'https:') return [];
      const host = u.hostname.toLowerCase().replace(/^www\./, '');
      return own.has(host) ? [{ sourceId: 'company:' + host, url: u.href, title: String(link.title ?? '').slice(0, 300), lastSeen: now, expiresAt: now + 7 * day }] : [];
    } catch { return []; }
  });
}

// One mover step (service loop, every 5 minutes in the KR window): Finlight search for the largest unexplained mover that is
// due, then Google for the largest one that is eligible. GNews takes its mover inside its own pass (gnewsMover below).
export async function moverStep({ db, movers, index, finlight, google, record, importLinks, now = Date.now }) {
  ensureMoverTables(db);
  const at = now(), out = { finlight: null, google: null };
  const open = unexplainedMovers(db, movers, index.names, at);
  const f = finlight ? open.find(m => dueFor(db, m.companyId, 'finlight', at)) : null;
  if (f) {
    let outcome = 'FAILED';
    try { const r = await finlight.search(f.name); record(r.entries); outcome = namesCompany(r.entries, f, index.names) ? 'FOUND' : 'NONE'; } catch { outcome = 'FAILED'; }
    recordSearch(db, f.companyId, 'finlight', outcome, at); out.finlight = outcome;
  }
  const g = google ? unexplainedMovers(db, movers, index.names, now()).find(m => googleEligible(db, m.companyId, now())) : null;
  if (g) {
    if (!reserveGoogle(db, now())) out.google = 'BUDGET';
    else {
      let outcome = 'FAILED', kept = 0;
      try { const links = officialLinks(await google.search(g.name), g, index.hosts, now()); kept = links.length; if (links.length) importLinks(links); outcome = links.length ? 'FOUND' : 'NONE'; }
      catch { outcome = 'FAILED'; }
      recordSearch(db, g.companyId, 'google', outcome, now()); out.google = outcome; out.officialLinks = kept;
    }
  }
  return { unexplained: open.length, ...out };
}

// GNews: the mover for this pass (largest unexplained one due for GNews), and the outcome after the call.
export function gnewsMover(db, movers, names, now) {
  ensureMoverTables(db);
  return unexplainedMovers(db, movers, names, now).find(m => dueFor(db, m.companyId, 'gnews', now)) ?? null;
}
