// Foreign-issue re-matching (docs/foreign-issue-plan.md rev 4, owner 2026-11-29: "한국 뉴스에서 이슈가 미국이나 중국 이슈라면
// GNews를 다시 매칭", "출처가 한국보다는 해외로 남기는 게 나을 것 같아서"). A recent Korean news signal whose title names a
// US/China term (data/foreign-terms.json) becomes a candidate; English GNews signals that match the same term are linked to
// it — first from searches already made, otherwise by one extra English search (own 60 a day). A STRONG link (two or
// more shared terms, English article first and within 12 hours) makes the English original the representative source.
// Titles only: no news page is read (decision B). Links are candidates, not confirmed same events, and no evidence.
import { createHash } from 'node:crypto';

const hour = 3600_000, day = 24 * hour;
export const FOREIGN_TERMS_SHA256 = 'ea555e4e68cf380d1b6e31b88a91a5676e78c39e411113e3f8d38c4a9b2b70d9';
export const DETECT_WINDOW = 2 * hour, PENDING_MAX = 24 * hour, TERM_COOLDOWN = 3 * hour, REUSE_WINDOW = 24 * hour, STRONG_WINDOW = 12 * hour;
export const LINKS_PER_ARTICLE = 3, LINK_KEEP = 7 * day, EVENT_KEEP = 7 * day;
export const KO_SOURCES = ['finlight:kr', 'gnews:headlines-kr-business', 'gnews:sector-ko', 'gnews:macro-ko', 'gnews:mover-ko'];
export const EN_SOURCES = ['gnews:headlines-us-business', 'gnews:sector-en', 'gnews:macro-en', 'gnews:search', 'gnews:foreign-en'];
const HANGUL = /[가-힣]/, WORD = /[가-힣A-Za-z0-9]/;
const PARTICLE = /^(가|이|은|는|을|를|의|와|과|도|로|에|만|측|에서|으로|까지|부터|보다|처럼|이다|와의|과의|발|산)(?![가-힣A-Za-z0-9])/;
const REGION_KO = { US: ['미국', '美', '미중', '워싱턴'], CN: ['중국', '中', '미중', '베이징'] };
// Region words with letter boundaries ("U.S." ends in a dot, which \b would not close).
const REGION_EN = { US: /(?<![A-Za-z])(US|U\.S\.?|American|Washington|United States)(?![A-Za-z])/, CN: /(?<![A-Za-z])(China|Chinese|Beijing)(?![A-Za-z])/ };
const fold = text => String(text ?? '').normalize('NFKC').toLocaleLowerCase('und');
const key = url => createHash('sha256').update(url).digest('hex').slice(0, 16);

// Loads and validates the term table; any violation turns the feature off (null).
export function loadForeignTerms(text, pinned = FOREIGN_TERMS_SHA256) {
  if (typeof text !== 'string' || createHash('sha256').update(text).digest('hex') !== pinned) return null;
  return validateTerms(JSON.parse(text));
}
export function validateTerms(table) {
  if (table?.format !== 'FOREIGN_TERMS_V1' || !Array.isArray(table.terms) || !table.terms.length) return null;
  const ids = new Set(), owner = new Map();
  for (const t of table.terms) {
    if (!/^[a-z0-9-]{2,40}$/.test(t?.termId ?? '') || ids.has(t.termId)) return null;
    ids.add(t.termId);
    if (!Array.isArray(t.ko) || !t.ko.length || !Array.isArray(t.en) || !t.en.length) return null;
    if (typeof t.query !== 'string' || t.query.length < 2 || t.query.length > 80 || /["\\]/.test(t.query)) return null;
    if (!['US', 'CN'].includes(t.region) || !['COMPANY', 'PERSON', 'INSTITUTION', 'POLICY'].includes(t.kind) || t.requiresAnchor !== (t.kind === 'POLICY')) return null;
    // One alias name space for Korean and English forms together: a folded name belongs to one term only.
    for (const alias of [...t.ko, ...t.en]) {
      if (typeof alias !== 'string' || alias.trim().length < 2 || alias.length > 30) return null;
      const f = fold(alias); if (owner.has(f) && owner.get(f) !== t.termId) return null; owner.set(f, t.termId);
    }
  }
  return table.terms;
}

// Korean-side alias in a title: no word before; after it only a boundary or a Korean particle (so 관세 is not 관세청).
function koHas(title, alias) {
  const text = String(title).normalize('NFKC');
  for (let i = text.indexOf(alias); i >= 0; i = text.indexOf(alias, i + 1)) {
    const end = i + alias.length;
    if (i > 0 && WORD.test(text[i - 1])) continue;
    if (end < text.length && WORD.test(text[end]) && !(HANGUL.test(alias) && PARTICLE.test(text.slice(end)))) continue;
    return true;
  }
  return false;
}
// English-side alias: word boundaries, optional plural or possessive; aliases of four letters or fewer keep their case
// (so "Fed" is not "fed up").
function enHas(title, alias) {
  const text = String(title).normalize('NFKC'), esc = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('(^|[^A-Za-z0-9])' + esc + "('s|s)?(?![A-Za-z0-9])", alias.length <= 4 ? '' : 'i').test(text);
}
const koTerms = (title, terms) => terms.filter(t => t.ko.some(a => koHas(title, a)) || t.en.some(a => enHas(title, a)));
const enTerms = (title, terms) => terms.filter(t => t.en.some(a => enHas(title, a)));
const anchoredKo = (title, t, found) => !t.requiresAnchor || REGION_KO[t.region].some(m => String(title).includes(m)) || found.some(o => o !== t && o.region === t.region && !o.requiresAnchor);
const anchoredEn = (title, t) => !t.requiresAnchor || REGION_EN[t.region].test(String(title));

export function ensureForeignTables(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS foreign_candidates(ko_url TEXT NOT NULL REFERENCES news_signals(url) ON DELETE CASCADE,term_id TEXT NOT NULL,
      detected_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,state TEXT NOT NULL CHECK(state IN ('PENDING','SEARCHED')),PRIMARY KEY(ko_url,term_id)) STRICT;
    CREATE INDEX IF NOT EXISTS foreign_candidates_state ON foreign_candidates(state,detected_at);
    CREATE TABLE IF NOT EXISTS foreign_term_searches(term_id TEXT PRIMARY KEY,last_attempted INTEGER NOT NULL,last_succeeded INTEGER NOT NULL,
      outcome TEXT NOT NULL CHECK(outcome IN ('FOUND','NONE','FAILED'))) STRICT;
    CREATE TABLE IF NOT EXISTS foreign_links(ko_url TEXT NOT NULL REFERENCES news_signals(url) ON DELETE CASCADE,en_url TEXT NOT NULL REFERENCES news_signals(url) ON DELETE CASCADE,
      term_id TEXT NOT NULL,strength TEXT NOT NULL CHECK(strength IN ('RELATED','STRONG')),via TEXT NOT NULL CHECK(via IN ('REUSE','SEARCH')),
      linked_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,PRIMARY KEY(ko_url,en_url,term_id)) STRICT;
    CREATE INDEX IF NOT EXISTS foreign_links_ko ON foreign_links(ko_url);
    CREATE INDEX IF NOT EXISTS foreign_links_expiry ON foreign_links(expires_at);
    CREATE TABLE IF NOT EXISTS foreign_events(id INTEGER PRIMARY KEY,at INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('REUSE_LINK','SEARCH_ATTEMPT','SEARCH_OK','SEARCH_FAIL','LINK')),term_id TEXT NOT NULL,
      strength TEXT NOT NULL CHECK(strength IN ('NONE','RELATED','STRONG')),via TEXT NOT NULL CHECK(via IN ('NONE','REUSE','SEARCH')),
      ko_key TEXT NOT NULL,en_key TEXT NOT NULL) STRICT;
    CREATE INDEX IF NOT EXISTS foreign_events_at ON foreign_events(at)`);
}
const event = (db, at, kind, termId, extra = {}) => db.prepare('INSERT INTO foreign_events(at,kind,term_id,strength,via,ko_key,en_key) VALUES (?,?,?,?,?,?,?)')
  .run(at, kind, termId, extra.strength ?? 'NONE', extra.via ?? 'NONE', extra.ko ?? '', extra.en ?? '');
const sourcesOf = row => { try { const s = JSON.parse(row.sources); return Array.isArray(s) ? s : []; } catch { return []; } };

// Recent Korean news signals that name a US/China term become PENDING candidates (one per article and term).
export function detectCandidates(db, terms, now) {
  ensureForeignTables(db);
  const insert = db.prepare("INSERT OR IGNORE INTO foreign_candidates VALUES (?,?,?,?,'PENDING')");
  let added = 0;
  for (const row of db.prepare("SELECT url,title,sources,expires_at FROM news_signals WHERE first_seen>? AND kind<>'REPORT' AND coalesce(title,'')<>''").all(now - DETECT_WINDOW)) {
    if (!HANGUL.test(row.title) || !sourcesOf(row).some(s => KO_SOURCES.includes(s))) continue;
    const found = koTerms(row.title, terms);
    for (const t of found) if (anchoredKo(row.title, t, found)) added += Number(insert.run(row.url, t.termId, now, Math.min(row.expires_at, now + PENDING_MAX)).changes);
  }
  return added;
}

// Links PENDING candidates of one term (or all terms) to matching English signals; via = REUSE or SEARCH.
export function linkCandidates(db, terms, now, { termId = null, via = 'REUSE' } = {}) {
  ensureForeignTables(db);
  const byId = new Map(terms.map(t => [t.termId, t]));
  const english = db.prepare("SELECT url,title,sources,first_seen,expires_at FROM news_signals WHERE first_seen>? AND kind<>'REPORT' AND coalesce(title,'')<>''").all(now - REUSE_WINDOW)
    .filter(r => !HANGUL.test(r.title) && sourcesOf(r).some(s => EN_SOURCES.includes(s)));
  const pending = db.prepare(`SELECT c.ko_url,c.term_id,n.title,n.first_seen,n.expires_at FROM foreign_candidates c JOIN news_signals n ON n.url=c.ko_url
    WHERE c.state='PENDING' AND c.expires_at>?${termId ? ' AND c.term_id=?' : ''}`).all(...(termId ? [now, termId] : [now]));
  const insert = db.prepare('INSERT OR IGNORE INTO foreign_links VALUES (?,?,?,?,?,?,?)');
  let links = 0; const linkedKo = new Set();
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const c of pending) {
      const t = byId.get(c.term_id); if (!t) continue;
      const koAll = koTerms(c.title, terms), koFound = new Set(koAll.filter(x => anchoredKo(c.title, x, koAll)).map(x => x.termId));
      const candidates = english.filter(e => enTerms(e.title, terms).some(x => x.termId === t.termId) && anchoredEn(e.title, t)).map(e => {
        const shared = enTerms(e.title, terms).filter(x => koFound.has(x.termId) && anchoredEn(e.title, x)).length;
        const strong = shared >= 2 && e.first_seen <= c.first_seen && c.first_seen - e.first_seen <= STRONG_WINDOW;
        return { ...e, strength: strong ? 'STRONG' : 'RELATED' };
      }).sort((a, b) => (a.strength === b.strength ? b.first_seen - a.first_seen : a.strength === 'STRONG' ? -1 : 1));
      const existing = db.prepare('SELECT count(*) n FROM foreign_links WHERE ko_url=?').get(c.ko_url).n;
      for (const e of candidates.slice(0, Math.max(0, LINKS_PER_ARTICLE - existing))) {
        if (insert.run(c.ko_url, e.url, t.termId, e.strength, via, now, Math.min(c.expires_at, e.expires_at, now + LINK_KEEP)).changes) {
          links++; linkedKo.add(c.ko_url + '|' + t.termId);
          event(db, now, 'LINK', t.termId, { strength: e.strength, via, ko: key(c.ko_url), en: key(e.url) });
          if (via === 'REUSE') event(db, now, 'REUSE_LINK', t.termId);
        }
      }
      // A reused link settles the candidate; after a search the candidate is settled whatever was found.
      if (via === 'SEARCH' || linkedKo.has(c.ko_url + '|' + t.termId)) db.prepare("UPDATE foreign_candidates SET state='SEARCHED' WHERE ko_url=? AND term_id=?").run(c.ko_url, t.termId);
    }
    db.exec('COMMIT');
  } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
  return { links };
}

// The term to search next: the oldest PENDING candidate whose term was not tried in the last three hours.
export function nextSearchTerm(db, terms, now) {
  ensureForeignTables(db);
  const byId = new Map(terms.map(t => [t.termId, t]));
  for (const c of db.prepare("SELECT term_id FROM foreign_candidates WHERE state='PENDING' AND expires_at>? ORDER BY detected_at,ko_url").all(now)) {
    const last = db.prepare('SELECT last_attempted FROM foreign_term_searches WHERE term_id=?').get(c.term_id)?.last_attempted ?? 0;
    if (now - last >= TERM_COOLDOWN && byId.has(c.term_id)) return byId.get(c.term_id);
  }
  return null;
}
export function reserveTermAttempt(db, termId, now) {
  ensureForeignTables(db);
  db.prepare("INSERT INTO foreign_term_searches VALUES (?,?,0,'FAILED') ON CONFLICT(term_id) DO UPDATE SET last_attempted=excluded.last_attempted,outcome='FAILED'").run(termId, now);
  event(db, now, 'SEARCH_ATTEMPT', termId);
}
export function recordTermSearch(db, termId, outcome, now) {
  ensureForeignTables(db);
  if (!['FOUND', 'NONE', 'FAILED'].includes(outcome)) throw new Error('FOREIGN_OUTCOME_INVALID');
  db.prepare(`INSERT INTO foreign_term_searches VALUES (?,?,?,?) ON CONFLICT(term_id) DO UPDATE SET last_attempted=excluded.last_attempted,
    last_succeeded=CASE WHEN excluded.outcome='FAILED' THEN foreign_term_searches.last_succeeded ELSE excluded.last_succeeded END,outcome=excluded.outcome`)
    .run(termId, now, outcome === 'FAILED' ? 0 : now, outcome);
  event(db, now, outcome === 'FAILED' ? 'SEARCH_FAIL' : 'SEARCH_OK', termId);
}

// Representative source of a Korean signal: the earliest STRONG English original, the Korean article second; RELATED
// English articles are only "related foreign coverage".
export function sourceForSignal(db, koUrl, now = Date.now()) {
  // Read-only (the home preview reads with it): no table is created; without the table there is no foreign link.
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='foreign_links'").get()) return { representative: koUrl, secondary: [], related: [] };
  const rows = db.prepare('SELECT l.en_url url,l.strength,n.first_seen FROM foreign_links l JOIN news_signals n ON n.url=l.en_url WHERE l.ko_url=? AND l.expires_at>? ORDER BY n.first_seen').all(koUrl, now);
  const strong = rows.find(r => r.strength === 'STRONG');
  // One English article may be linked under several terms: each URL appears once.
  return { representative: strong ? strong.url : koUrl, secondary: strong ? [koUrl] : [], related: [...new Set(rows.map(r => r.url))].filter(url => url !== strong?.url) };
}

export function cleanupForeign(db, now) {
  ensureForeignTables(db);
  db.prepare('DELETE FROM foreign_candidates WHERE expires_at<=?').run(now);
  db.prepare('DELETE FROM foreign_links WHERE expires_at<=?').run(now);
  db.prepare('DELETE FROM foreign_events WHERE at<=?').run(now - EVENT_KEEP);
  db.prepare('DELETE FROM foreign_term_searches WHERE last_attempted<=?').run(now - EVENT_KEEP);
}

// 24-hour counts from the append-only events (no URLs).
export function foreignStatus(db, now) {
  ensureForeignTables(db);
  const since = now - day, one = (sql, ...a) => db.prepare(sql).get(...a).n;
  return {
    pending: one("SELECT count(*) n FROM foreign_candidates WHERE state='PENDING' AND expires_at>?", now),
    reuseLinks: one("SELECT count(*) n FROM foreign_events WHERE kind='LINK' AND via='REUSE' AND at>?", since),
    searchLinks: one("SELECT count(*) n FROM foreign_events WHERE kind='LINK' AND via='SEARCH' AND at>?", since),
    searches: one("SELECT count(*) n FROM foreign_events WHERE kind='SEARCH_ATTEMPT' AND at>?", since),
    searchOk: one("SELECT count(*) n FROM foreign_events WHERE kind='SEARCH_OK' AND at>?", since),
    searchFailed: one("SELECT count(*) n FROM foreign_events WHERE kind='SEARCH_FAIL' AND at>?", since),
    strong: { korean: one("SELECT count(DISTINCT ko_key) n FROM foreign_events WHERE kind='LINK' AND strength='STRONG' AND at>?", since),
      english: one("SELECT count(DISTINCT en_key) n FROM foreign_events WHERE kind='LINK' AND strength='STRONG' AND at>?", since) },
    related: { korean: one("SELECT count(DISTINCT ko_key) n FROM foreign_events WHERE kind='LINK' AND strength='RELATED' AND at>?", since),
      english: one("SELECT count(DISTINCT en_key) n FROM foreign_events WHERE kind='LINK' AND strength='RELATED' AND at>?", since) },
  };
}
