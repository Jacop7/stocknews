// Facts from licensed news as attributed REPORTED sources (docs/news-facts-plan.md rev 4, owner 2026-11-30: "저작권법
// 제7조 제5호·제28조에 맞춰서"). Only the title and summary a paid API returned are used (GNews description, Finlight
// summary); article pages are never fetched (decision B stays for pages). A snapshot becomes a document only when it is
// attached to the triage of an official document; the extractor restates single facts in its own words and names the
// outlet. Risk control, not a legal conclusion.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { digest, urlKey, canonical, day } from './contracts.mjs';
import { sharesRun } from './writer.mjs';

export const NEWS_OUTLETS_SHA256 = '766ffb33b3b523a65dea95a4afe59d28a6cb98bef355895f900bc49968b4bccd';
export const NEWS_DAYS = 7, MAX_PER_TRIAGE = 3, MAX_PER_STORY = 3, MIN_SUMMARY = 40, MAX_TEXT = 1000;
export const COPY_CHARS = 15, COPY_WORDS = 8;
const PROVIDERS = new Set(['gnews', 'finlight']);

// The reviewed outlet list, used only when its bytes match the pinned hash (fail closed: no outlets).
export function newsPlan(text) {
  const empty = { outlets: new Map(), subscriptions: [] };
  try {
    const raw = text ?? readFileSync(new URL('../../../data/news-outlets.json', import.meta.url), 'utf8');
    if (createHash('sha256').update(raw).digest('hex') !== NEWS_OUTLETS_SHA256) return empty;
    const p = JSON.parse(raw);
    return { outlets: new Map(p.outlets.map(o => [o.host, o.name])), subscriptions: p.subscriptions ?? [] };
  } catch { return empty; }
}
let cachedPlan = null;
export const currentPlan = () => (cachedPlan ??= newsPlan());
// A provider may be used while a paid subscription confirmation is on record and not past its validThrough date.
export function subscriptionActive(plan, provider, now) {
  return plan.subscriptions.some(s => s.provider === provider && /^\d{4}-\d{2}-\d{2}$/.test(s.validThrough ?? '') && now < Date.parse(s.validThrough + 'T23:59:59+09:00') + 1000
    && /^\d{4}-\d{2}-\d{2}$/.test(s.confirmedAt ?? '') && Date.parse(s.confirmedAt + 'T00:00:00+09:00') <= now);
}
// One canonical form for storage, hashing and the copy checks: tags and entities removed, controls removed, NFKC, one
// space, then cut at 1,000 characters.
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', middot: '·', hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”' };
export function normalizeNews(value) {
  return String(value ?? '').replace(/<[^>]*>/g, ' ')
    .replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (m, e) => e[0] === '#' ? (() => { const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1)); return n > 31 && n < 0x110000 ? String.fromCodePoint(n) : ' '; })() : ENTITIES[e.toLowerCase()] ?? ' ')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').normalize('NFKC').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
}

export function ensureNewsTables(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS news_snapshots(url TEXT NOT NULL,provider TEXT NOT NULL,title TEXT NOT NULL,summary TEXT NOT NULL,author TEXT,
      published_at INTEGER NOT NULL,sha256 TEXT NOT NULL,fetched_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,PRIMARY KEY(url,provider)) STRICT;
    CREATE TABLE IF NOT EXISTS triage_news(triage_doc_id TEXT NOT NULL,config_hash TEXT NOT NULL,news_doc_id TEXT NOT NULL,news_url TEXT NOT NULL,expires_at INTEGER NOT NULL,
      PRIMARY KEY(triage_doc_id,config_hash,news_doc_id)) STRICT;
    CREATE TABLE IF NOT EXISTS news_stats(day TEXT PRIMARY KEY,stats TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS news_facts(fact_id TEXT PRIMARY KEY,recorded_at INTEGER NOT NULL,expires_at INTEGER NOT NULL) STRICT;`);
}
const kstDay = at => new Date(at + 9 * 3600_000).toISOString().slice(0, 10);
export function countNews(db, key, n = 1, now = Date.now()) {
  ensureNewsTables(db);
  const today = kstDay(now); let stats = {};
  try { stats = JSON.parse(db.prepare('SELECT stats FROM news_stats WHERE day=?').get(today)?.stats ?? '{}'); } catch { stats = {}; }
  stats[key] = (stats[key] ?? 0) + n;
  db.prepare('INSERT INTO news_stats VALUES (?,?) ON CONFLICT(day) DO UPDATE SET stats=excluded.stats').run(today, JSON.stringify(stats));
}

// A licensed API item of a listed outlet: its first title and summary per URL and provider are kept for 7 days (a later
// different text for the same URL and provider is ignored). Returns true when stored.
export const lede = value => String(value).replace(/^\([^()]{1,40}=[^()]{1,30}\)\s*(?:[^=]{0,30}=\s*)?/, '').trim();
export function saveSnapshot(db, entry, now, plan = currentPlan()) {
  const provider = String(entry.sourceId ?? '').split(':')[0];
  if (!PROVIDERS.has(provider) || !subscriptionActive(plan, provider, now)) return false;
  let url; try { url = urlKey(entry.url); } catch { return false; }
  const u = new URL(url);
  if (u.protocol !== 'https:' || u.port || !plan.outlets.has(u.hostname)) return false;
  const title = normalizeNews(entry.title), summary = normalizeNews(entry.summary);
  // Finlight summaries are the article lede (measured 2026-11-30: 65–85 characters with a dateline such as
  // "(마드리드=연합뉴스) 김지연 특파원 ="); the length is counted without that dateline.
  if (!title || lede(summary).length < MIN_SUMMARY) return false;
  const published = Number.isSafeInteger(entry.lastSeen) ? Math.min(entry.lastSeen, now) : now;
  const author = typeof entry.author === 'string' && entry.author.trim() ? normalizeNews(entry.author).slice(0, 80) : null;
  ensureNewsTables(db);
  const sha = digest(canonical({ title, summary, author }));
  const changes = db.prepare('INSERT OR IGNORE INTO news_snapshots VALUES (?,?,?,?,?,?,?,?,?)').run(url, provider, title, summary, author, published, sha, now, now + NEWS_DAYS * day).changes;
  if (changes) countNews(db, 'snapshots:' + provider, 1, now);
  return changes > 0;
}

// Snapshots for an official document's job: listed outlets matched to that job (issue_matches), Finlight before GNews
// for the same URL, newest first, at most 3.
// Only providers whose key is installed (providers) and whose subscription is on record are used.
export function snapshotsForJob(db, jobId, now, plan = currentPlan(), providers = PROVIDERS) {
  ensureNewsTables(db);
  let rows;
  try {
    rows = db.prepare(`SELECT DISTINCT s.* FROM news_snapshots s JOIN issue_matches m ON m.signal_url=s.url WHERE m.job_id=? AND s.expires_at>?`).all(jobId, now);
  } catch { return []; }
  const byUrl = new Map();
  for (const r of rows) {
    if (!providers.has(r.provider) || !plan.outlets.has(new URL(r.url).hostname) || !subscriptionActive(plan, r.provider, now)) continue;
    const prior = byUrl.get(r.url);
    // Finlight's text wins for the same URL whatever the timestamps.
    if (!prior || prior.provider !== 'finlight' && r.provider === 'finlight') byUrl.set(r.url, r);
  }
  return [...byUrl.values()].sort((a, b) => b.published_at - a.published_at || a.url.localeCompare(b.url)).slice(0, MAX_PER_TRIAGE);
}
export const newsText = snap => `${snap.title}\n${snap.summary}`;
// A snapshot as a stored document (title + summary; no page request). The source payload is the outlet's NEWS grant.
export function storeNewsDocument(db, snap, grant, now) {
  const text = newsText(snap), id = digest(text.normalize('NFKC').replace(/\s+/g, ' ')), until = Math.min(snap.expires_at, now + NEWS_DAYS * day);
  const publishedAt = new Date(snap.published_at).toISOString();
  db.prepare(`INSERT INTO documents(id,title,body,published_at,expires_at,body_expires_at) VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
    expires_at=max(expires_at,excluded.expires_at),body_expires_at=max(coalesce(body_expires_at,0),excluded.body_expires_at)`).run(id, snap.title, text, publishedAt, until, until);
  db.prepare('INSERT INTO document_sources VALUES (?,?,?,?) ON CONFLICT(url) DO UPDATE SET doc_id=excluded.doc_id,payload=excluded.payload,expires_at=excluded.expires_at')
    .run(id, snap.url, canonical({ ...grant, url: snap.url, publishedAt, ...(snap.author ? { author: snap.author } : {}), newsSnapshot: snap.sha256 }), until);
  return id;
}
// Fact IDs only news supported (kept 30 days): an update of the story need not carry them again (§6).
export function recordNewsFacts(db, factIds, now) {
  ensureNewsTables(db);
  for (const id of factIds) db.prepare('INSERT INTO news_facts VALUES (?,?,?) ON CONFLICT(fact_id) DO UPDATE SET expires_at=max(expires_at,excluded.expires_at)').run(id, now, now + 30 * day);
}
export function clearNewsFacts(db, factIds) {
  ensureNewsTables(db);
  for (const id of factIds) db.prepare('DELETE FROM news_facts WHERE fact_id=?').run(id);
}
export function newsFactIds(db, now) {
  ensureNewsTables(db);
  return new Set(db.prepare('SELECT fact_id FROM news_facts WHERE expires_at>?').all(now).map(row => row.fact_id));
}
export function recordTriageNews(db, triageDocId, configHash, newsDocs, now) {
  ensureNewsTables(db);
  for (const d of newsDocs) db.prepare('INSERT OR IGNORE INTO triage_news VALUES (?,?,?,?,?)').run(triageDocId, configHash, d.id, d.url, now + NEWS_DAYS * day);
}

// Context projection (§3): the story keeps at most 3 news documents (newest first, then URL), after its official
// documents and within the 8-document limit; facts lose refs to unselected or missing news documents, facts left
// without refs are dropped, and impacts keep only facts that remain (an impact left empty is dropped).
export function selectNews(newsDocs, officialCount, limit = 8) {
  const room = Math.max(0, Math.min(MAX_PER_STORY, limit - officialCount));
  return [...newsDocs].sort((a, b) => String(b.publishedAt).localeCompare(String(a.publishedAt)) || String(a.url).localeCompare(String(b.url))).slice(0, room);
}
export function projectTriage(triage, keptDocIds, newsDocIds) {
  const t = structuredClone(triage);
  t.facts = t.facts.map(f => ({ ...f, refs: f.refs.filter(r => keptDocIds.has(r.docId) || !newsDocIds.has(r.docId)) }))
    .map(f => f.refs.some(r => !newsDocIds.has(r.docId)) ? { ...f, refs: f.refs.filter(r => !newsDocIds.has(r.docId)) } : f)
    .filter(f => f.refs.length > 0 && f.refs.every(r => keptDocIds.has(r.docId)));
  const ids = new Set(t.facts.map(f => f.id));
  t.impacts = (t.impacts ?? []).map(i => ({ ...i, factIds: i.factIds.filter(id => ids.has(id)) })).filter(i => i.factIds.length > 0);
  return t;
}

// Copy check (§5.2) for a news-only fact statement against the news title and summary: 15 shared characters (spaces
// removed) or 8 shared Latin words, after removing the allowed tokens (numbers, catalog names, outlet names).
export function stripAllowed(value, allowed) {
  let out = normalizeNews(value);
  for (const token of [...allowed].filter(Boolean).sort((a, b) => b.length - a.length)) out = out.split(normalizeNews(token)).join(' ');
  return out.replace(/\d+(?:[,.]\d+)*/g, ' ');
}
export function copiesNews(statement, newsTextValue, allowed) {
  const a = stripAllowed(statement, allowed), b = stripAllowed(newsTextValue, allowed);
  // Characters for Korean text (Latin words removed), words for Latin text.
  const hangul = value => value.replace(/[A-Za-z][A-Za-z'-]*/g, ' ');
  if (sharesRun(hangul(a), hangul(b), COPY_CHARS)) return true;
  const words = s => s.toLowerCase().match(/[a-z][a-z'-]*/g) ?? [];
  const left = words(a), right = ` ${words(b).join(' ')} `;
  for (let i = 0; i + COPY_WORDS <= left.length; i++) if (right.includes(` ${left.slice(i, i + COPY_WORDS).join(' ')} `)) return true;
  return false;
}
// Direct quotation ban (§5.3): every quoted span of the draft, normalized with spaces removed and the allowed tokens
// removed, that still has 2+ characters and occurs in a normalized news text (spaces removed) is a direct quotation.
const QUOTES = [['"', '"'], ['“', '”'], ['‘', '’'], ["'", "'"], ['「', '」'], ['『', '』']];
export function quotedSpans(value) {
  const textValue = String(value ?? ''), spans = [];
  for (let i = 0; i < textValue.length; i++) {
    const pair = QUOTES.find(([open]) => textValue[i] === open);
    if (!pair) continue;
    let end = textValue.indexOf(pair[1], i + 1);
    if (end < 0) { const stop = textValue.slice(i + 1).search(/[.!?。\n]/); end = stop < 0 ? textValue.length : i + 1 + stop; }
    spans.push(textValue.slice(i + 1, end)); i = end;
  }
  return spans;
}
export function quotesNews(value, newsTexts, allowed) {
  const squash = s => s.replace(/\s+/g, '');
  // The span is compared as written and with the allowed tokens removed on both sides (so a quote that keeps a company
  // name inside news wording is still a quotation); a span of allowed tokens only, or of one character, passes.
  const raw = newsTexts.map(t => squash(normalizeNews(t))), stripped = newsTexts.map(t => squash(stripAllowed(t, allowed)));
  return quotedSpans(value).some(span => {
    const core = squash(stripAllowed(span, allowed));
    if (core.length < 2) return false;
    const whole = squash(normalizeNews(span));
    return raw.some(s => s.includes(whole)) || stripped.some(s => s.includes(core));
  });
}

// The 7-day purge (§6), separate from the 30-day record expiry: news documents, their sources and links go; triage
// payloads lose their news refs and the facts that only news supported (and impacts left without facts).
// excluded(url): a deletion request (configuration exclusion) removes that article's snapshot, document and facts at once.
export function purgeNewsDocuments(db, now, excluded = () => false) {
  ensureNewsTables(db);
  db.prepare('DELETE FROM news_snapshots WHERE expires_at<=?').run(now);
  for (const row of db.prepare('SELECT DISTINCT url FROM news_snapshots').all()) if (excluded(row.url)) db.prepare('DELETE FROM news_snapshots WHERE url=?').run(row.url);
  db.prepare('DELETE FROM news_facts WHERE expires_at<=?').run(now);
  const gone = db.prepare(`SELECT DISTINCT d.id FROM documents d JOIN document_sources s ON s.doc_id=d.id
    WHERE json_extract(s.payload,'$.newsSnapshot') IS NOT NULL AND s.expires_at<=?`).all(now).map(r => r.id);
  const expiredLinks = db.prepare('SELECT DISTINCT news_doc_id id FROM triage_news WHERE expires_at<=?').all(now).map(r => r.id);
  const excludedLinks = db.prepare('SELECT DISTINCT news_doc_id id,news_url url FROM triage_news').all().filter(r => excluded(r.url)).map(r => r.id);
  const excludedDocs = db.prepare("SELECT DISTINCT doc_id id,url FROM document_sources WHERE json_extract(payload,'$.newsSnapshot') IS NOT NULL").all().filter(r => excluded(r.url)).map(r => r.id);
  const ids = new Set([...gone, ...expiredLinks, ...excludedLinks, ...excludedDocs]);
  if (!ids.size) return 0;
  for (const row of db.prepare('SELECT doc_id,config_hash,payload FROM triages').all()) {
    const t = JSON.parse(row.payload);
    if (!(t.facts ?? []).some(f => f.refs.some(r => ids.has(r.docId)))) continue;
    const projected = projectTriage(t, new Set((t.facts ?? []).flatMap(f => f.refs.map(r => r.docId)).filter(id => !ids.has(id))), ids);
    db.prepare('UPDATE triages SET payload=? WHERE doc_id=? AND config_hash=?').run(canonical(projected), row.doc_id, row.config_hash);
  }
  // In-flight jobs carry their triage too: the same projection.
  for (const job of db.prepare("SELECT id,payload FROM jobs WHERE json_extract(payload,'$.triage') IS NOT NULL").all()) {
    const payload = JSON.parse(job.payload), t = payload.triage;
    if (!(t.facts ?? []).some(f => f.refs.some(r => ids.has(r.docId)))) continue;
    payload.triage = projectTriage(t, new Set((t.facts ?? []).flatMap(f => f.refs.map(r => r.docId)).filter(id => !ids.has(id))), ids);
    db.prepare('UPDATE jobs SET payload=? WHERE id=?').run(canonical(payload), job.id);
  }
  for (const id of ids) {
    db.prepare('DELETE FROM triage_news WHERE news_doc_id=?').run(id);
    db.prepare("DELETE FROM document_sources WHERE doc_id=? AND json_extract(payload,'$.newsSnapshot') IS NOT NULL").run(id);
    db.prepare('DELETE FROM documents WHERE id=? AND NOT EXISTS (SELECT 1 FROM document_sources WHERE doc_id=?)').run(id, id);
  }
  return ids.size;
}

export function newsStatus(db, now) {
  ensureNewsTables(db);
  let today = {}; try { today = JSON.parse(db.prepare('SELECT stats FROM news_stats WHERE day=?').get(kstDay(now))?.stats ?? '{}'); } catch { today = {}; }
  // Holds by news reason in the last 24 hours (copy drops are counted as droppedFacts; attribution holds share the writer's reason).
  let holds = {};
  const reasons = ['NEWS_FACT_IN_HEADLINE', 'NEWS_SHARE_TOO_HIGH', 'NEWS_MACRO_NOT_OFFICIAL', 'NEWS_QUOTE_FORBIDDEN', 'REPORTED_FACT_UNATTRIBUTED'];
  try { holds = Object.fromEntries(db.prepare(`SELECT reason,count(*) n FROM events WHERE observed_at>? AND reason IN (${reasons.map(() => '?').join(',')}) GROUP BY reason`).all(now - day, ...reasons).map(r => [r.reason, r.n])); } catch { holds = {}; }
  return { snapshots: db.prepare('SELECT count(*) n FROM news_snapshots WHERE expires_at>?').get(now).n, attached: db.prepare('SELECT count(DISTINCT news_doc_id) n FROM triage_news WHERE expires_at>?').get(now).n,
    newsFacts: db.prepare('SELECT count(*) n FROM news_facts WHERE expires_at>?').get(now).n, holds, today };
}
