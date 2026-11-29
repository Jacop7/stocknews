// Foreign-issue re-matching (docs/foreign-issue-plan.md rev 4): term table, Korean detection with anchors, reuse before
// search, the GNews foreign budget, STRONG/RELATED links, the representative source, expiry and metrics.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BacklogStore } from '../workers/ai-processing/runtime/store.mjs';
import { loadForeignTerms, validateTerms, detectCandidates, linkCandidates, nextSearchTerm, recordTermSearch, sourceForSignal, cleanupForeign, foreignStatus,
  FOREIGN_TERMS_SHA256 } from '../workers/ai-processing/runtime/foreign.mjs';
import { createGnewsClient, MAX_PER_DAY, FOREIGN_PER_DAY, REGULAR_PER_DAY } from '../workers/ai-processing/runtime/gnews.mjs';

const hour = 3600_000, day = 24 * hour, NOW = Date.parse('2026-11-30T03:00:00Z');
const text = readFileSync(new URL('../data/foreign-terms.json', import.meta.url), 'utf8');
const terms = loadForeignTerms(text);
const store = t => { const s = new BacklogStore(':memory:'); t.after(() => s.close()); return s; };
const sig = (s, sourceId, url, title, at) => s.recordNewsSignals([{ sourceId, url, title, lastSeen: at, expiresAt: at + 7 * day }], at);

test('the term table is pinned and fully validated', () => {
  assert.ok(terms.length >= 40); assert.equal(loadForeignTerms(text.replace('Nvidia', 'NVIDIA'), FOREIGN_TERMS_SHA256), null, 'any changed byte');
  const table = JSON.parse(text);
  assert.equal(validateTerms({ ...table, terms: [...table.terms, { ...table.terms[0], termId: 'nvidia-2' }] }), null, 'an alias owned by two terms');
  assert.equal(validateTerms({ ...table, terms: [{ ...table.terms[0], kind: 'POLICY' }] }), null, 'POLICY must require an anchor');
  assert.equal(validateTerms({ ...table, terms: [{ ...table.terms[0], termId: 'Bad ID' }] }), null);
  assert.equal(validateTerms({ ...table, terms: [{ ...table.terms[0], ko: [] }] }), null);
});

test('Korean detection: company terms alone, policy terms only with a US/China anchor; other words, reports and English titles are not candidates', t => {
  const s = store(t);
  sig(s, 'finlight:kr', 'https://www.yna.co.kr/1', '엔비디아 실적 발표…SK하이닉스 수혜', NOW - hour);
  sig(s, 'finlight:kr', 'https://www.yna.co.kr/2', '관세 인상 우려', NOW - hour);           // policy without an anchor
  sig(s, 'finlight:kr', 'https://www.yna.co.kr/3', '美 관세 인상에 자동차주 약세', NOW - hour); // anchored
  sig(s, 'finlight:kr', 'https://www.yna.co.kr/4', '관세청, 밀수 단속 강화', NOW - hour);     // another word
  sig(s, 'gnews:headlines-kr-business', 'https://www.mk.co.kr/5', '연준이 금리 동결', NOW - hour); // particle
  sig(s, 'gnews:sector-en', 'https://www.reuters.com/a', 'Nvidia beats', NOW - hour);         // English title
  sig(s, 'telegram-only', 'https://www.yna.co.kr/6', '엔비디아 급등', NOW - hour);             // no API source
  s.db.prepare("UPDATE news_signals SET kind='REPORT' WHERE url='https://www.yna.co.kr/1'").run();
  sig(s, 'finlight:kr', 'https://www.yna.co.kr/7', '테슬라 신차', NOW - 3 * hour);            // older than two hours
  detectCandidates(s.db, terms, NOW);
  assert.deepEqual(s.db.prepare('SELECT ko_url,term_id FROM foreign_candidates').all().map(r => [r.ko_url.slice(-1), r.term_id]).sort(),
    [['3', 'tariff-us'], ['5', 'fed']]);
});

test('reuse first: a recent English signal on the same term links without a search; policy terms need a region word in English', t => {
  const s = store(t);
  sig(s, 'gnews:macro-en', 'https://www.reuters.com/fed', 'Fed holds rates steady as Powell signals patience', NOW - 2 * hour);
  sig(s, 'gnews:sector-en', 'https://www.cnbc.com/tariff', 'Tariffs hit European carmakers', NOW - 2 * hour);
  sig(s, 'finlight:kr', 'https://www.yna.co.kr/fed', '연준 파월 "인내심"…금리 동결', NOW - hour);
  sig(s, 'finlight:kr', 'https://www.yna.co.kr/tariff', '미국 관세 확대 우려', NOW - hour);
  detectCandidates(s.db, terms, NOW);
  assert.ok(linkCandidates(s.db, terms, NOW).links >= 1);
  const links = s.db.prepare('SELECT ko_url,en_url,strength,via FROM foreign_links ORDER BY ko_url').all();
  assert.ok(links.some(l => l.ko_url.endsWith('/fed') && l.en_url.endsWith('/fed') && l.strength === 'STRONG' && l.via === 'REUSE'), 'Fed+Powell on both sides, English first');
  assert.ok(!links.some(l => l.en_url.endsWith('/tariff')), 'an English tariff title without a US marker is not linked');
  // The settled candidate is not searched; the unmatched one waits for a search.
  assert.equal(nextSearchTerm(s.db, terms, NOW)?.termId, 'tariff-us');
  // Representative source: the STRONG English original first, the Korean article second.
  assert.deepEqual(sourceForSignal(s.db, 'https://www.yna.co.kr/fed', NOW), { representative: 'https://www.reuters.com/fed', secondary: ['https://www.yna.co.kr/fed'], related: [] });
});

test('STRONG needs two shared terms and the English article first within 12 hours; otherwise RELATED and the Korean article stays representative', t => {
  const s = store(t);
  sig(s, 'gnews:sector-en', 'https://www.en-news.com/one-term', 'Nvidia unveils new chip', NOW - 2 * hour);
  sig(s, 'gnews:sector-en', 'https://www.en-news.com/later', 'Nvidia China sales curbs', NOW - 10 * 60_000);
  sig(s, 'finlight:kr', 'https://www.ko-news.co.kr/1', '엔비디아 중국 판매 제한', NOW - hour);
  detectCandidates(s.db, terms, NOW); linkCandidates(s.db, terms, NOW);
  const rows = Object.fromEntries(s.db.prepare('SELECT en_url,strength FROM foreign_links').all().map(r => [r.en_url, r.strength]));
  assert.equal(rows['https://www.en-news.com/one-term'], 'RELATED', 'only one shared term');
  assert.equal(rows['https://www.en-news.com/later'], 'RELATED', 'two terms but published after the Korean article');
  assert.deepEqual(sourceForSignal(s.db, 'https://www.ko-news.co.kr/1', NOW).representative, 'https://www.ko-news.co.kr/1');
  assert.equal(sourceForSignal(s.db, 'https://www.ko-news.co.kr/1', NOW).related.length, 2);
});

test('the oldest waiting term is searched first, at most once in three hours; a search settles its candidates; at most three links per article', t => {
  const s = store(t);
  sig(s, 'finlight:kr', 'https://www.ko-news.co.kr/a', '화웨이 신형 칩 공개', NOW - 90 * 60_000);
  sig(s, 'finlight:kr', 'https://www.ko-news.co.kr/b', '테슬라 판매 부진', NOW - 30 * 60_000);
  detectCandidates(s.db, terms, NOW - 30 * 60_000); detectCandidates(s.db, terms, NOW);
  s.db.prepare("UPDATE foreign_candidates SET detected_at=? WHERE term_id='huawei'").run(NOW - 80 * 60_000);
  assert.equal(nextSearchTerm(s.db, terms, NOW).termId, 'huawei');
  for (let i = 0; i < 5; i++) sig(s, 'gnews:foreign-en', 'https://www.en-news.com/h' + i, 'Huawei launches chip ' + i, NOW - hour + i);
  assert.equal(linkCandidates(s.db, terms, NOW, { termId: 'huawei', via: 'SEARCH' }).links, 3, 'three per article');
  recordTermSearch(s.db, 'huawei', 'FOUND', NOW);
  assert.equal(nextSearchTerm(s.db, terms, NOW + hour).termId, 'tesla', 'huawei settled; tesla next');
  recordTermSearch(s.db, 'tesla', 'NONE', NOW + hour);
  assert.equal(nextSearchTerm(s.db, terms, NOW + 2 * hour), null, 'tesla searched (its candidate stays pending only if no search) — cooldown');
});

test('GNews foreign budget: 60 a day of its own, regular 840 from the split day, total 900; the upgrade day sends no foreign search', async t => {
  const s = store(t); const calls = [];
  const fetchImpl = async url => { calls.push(new URL(String(url))); return { ok: true, json: async () => ({ articles: [] }) }; };
  const term = terms.find(x => x.termId === 'nvidia');
  const make = at => createGnewsClient({ apiKey: '0123456789abcdef0123456789abcdef', db: s.db, now: () => at, fetchImpl, foreign: () => term, onForeign: () => {} });
  const r0 = await make(NOW).pass({ record: () => {} });
  assert.equal(r0.slots.at(-1).failed, 'GNEWS_FOREIGN_BUDGET', 'upgrade day: no foreign search');
  const next = NOW + day, d2 = new Date(next).toISOString().slice(0, 10);
  const client = make(next);
  s.db.prepare('INSERT INTO gnews_ledger VALUES (?,?,0)').run(d2, REGULAR_PER_DAY - 1);
  const r1 = await client.pass({ record: () => {} });
  assert.equal(r1.slots.filter(x => x.kind !== 'foreign' && !x.failed).length, 1, 'regular stops at 840');
  assert.equal(r1.slots.at(-1).kind, 'foreign'); assert.ok(!r1.slots.at(-1).failed);
  assert.equal(calls.at(-1).searchParams.get('q'), 'Nvidia'); assert.equal(calls.at(-1).searchParams.get('lang'), 'en');
  s.db.prepare('UPDATE gnews_foreign_ledger SET used=? WHERE day=?').run(FOREIGN_PER_DAY, d2);
  assert.equal((await client.pass({ record: () => {} }).catch(e => ({ slots: [{ failed: e.message }] }))).slots.at(-1).failed, 'GNEWS_FOREIGN_BUDGET');
  s.db.prepare('UPDATE gnews_ledger SET used=? WHERE day=?').run(MAX_PER_DAY, d2);
  s.db.prepare('UPDATE gnews_foreign_ledger SET used=0 WHERE day=?').run(d2);
  await assert.rejects(client.pass({ record: () => {} }), /GNEWS_DAILY_BUDGET/, 'total 900 holds for everything');
});

test('expiry, cascade and 24-hour metrics without URLs', t => {
  const s = store(t);
  sig(s, 'gnews:macro-en', 'https://www.en-news.com/fed', 'Fed and Powell hold', NOW - 2 * hour);
  sig(s, 'finlight:kr', 'https://www.ko-news.co.kr/fed', '연준 파월 동결', NOW - hour);
  detectCandidates(s.db, terms, NOW); linkCandidates(s.db, terms, NOW);
  const status = foreignStatus(s.db, NOW);
  assert.equal(status.strong.korean, 1); assert.equal(status.reuseLinks >= 1, true);
  assert.ok(!JSON.stringify(status).includes('https://'));
  const keep = s.db.prepare('SELECT expires_at-linked_at n FROM foreign_links').get().n;
  assert.ok(keep <= 7 * day);
  s.maintain({ sources: [] }, NOW + 8 * day); cleanupForeign(s.db, NOW + 8 * day);
  assert.equal(s.db.prepare('SELECT count(*) n FROM foreign_links').get().n, 0);
  assert.equal(s.db.prepare('SELECT count(*) n FROM foreign_candidates').get().n, 0);
  assert.equal(s.db.prepare('SELECT count(*) n FROM foreign_events').get().n, 0, 'events kept 7 days');
});

test('STRONG counts only terms anchored on both sides; two real terms with the English article first make it STRONG', t => {
  const s = store(t);
  sig(s, 'gnews:sector-en', 'https://www.en-news.com/no-us', 'Nvidia tariffs weigh on chip stocks', NOW - 3 * hour);
  sig(s, 'gnews:sector-en', 'https://www.en-news.com/us', 'Nvidia hit by new U.S. export controls', NOW - 3 * hour);
  sig(s, 'finlight:kr', 'https://www.ko-news.co.kr/x', '엔비디아, 美 수출규제·관세 이중고', NOW - hour);
  detectCandidates(s.db, terms, NOW); linkCandidates(s.db, terms, NOW);
  const rows = Object.fromEntries(s.db.prepare("SELECT en_url,strength FROM foreign_links WHERE term_id='nvidia'").all().map(r => [r.en_url, r.strength]));
  assert.equal(rows['https://www.en-news.com/no-us'], 'RELATED', 'tariffs without a US marker do not count as a second term');
  assert.equal(rows['https://www.en-news.com/us'], 'STRONG', 'Nvidia + US export controls on both sides');
  assert.equal(sourceForSignal(s.db, 'https://www.ko-news.co.kr/x', NOW).representative, 'https://www.en-news.com/us');
});

test('short English aliases keep their case: "Fed" links, "fed up" does not', t => {
  const s = store(t);
  sig(s, 'gnews:macro-en', 'https://www.en-news.com/fedup', 'Investors fed up with volatility', NOW - 2 * hour);
  sig(s, 'gnews:macro-en', 'https://www.en-news.com/fed', "Fed's Powell signals cut", NOW - 2 * hour);
  sig(s, 'finlight:kr', 'https://www.ko-news.co.kr/f', '연준 금리 인하 신호', NOW - hour);
  detectCandidates(s.db, terms, NOW); linkCandidates(s.db, terms, NOW);
  assert.deepEqual(s.db.prepare('SELECT en_url FROM foreign_links').all().map(r => r.en_url), ['https://www.en-news.com/fed']);
});

test('the pass links English results it just recorded before choosing a search, and the attempt is written with the charge', async t => {
  const { reserveTermAttempt } = await import('../workers/ai-processing/runtime/foreign.mjs');
  const s = store(t); const next = NOW + day; const calls = [];
  sig(s, 'finlight:kr', 'https://www.ko-news.co.kr/n', '엔비디아 신제품 공개', next - hour);
  // The regular headline call returns an English Nvidia story: it is reused, so no foreign search is made.
  const fetchImpl = async url => { const u = new URL(String(url)); calls.push(u);
    return { ok: true, json: async () => ({ articles: u.searchParams.get('lang') === 'en' && !u.searchParams.get('q') ? [{ title: 'Nvidia unveils chip', url: 'https://www.en-news.com/r', publishedAt: new Date(next - 2 * hour).toISOString() }] : [] }) }; };
  const callbacks = { foreign: () => { detectCandidates(s.db, terms, next); linkCandidates(s.db, terms, next); return nextSearchTerm(s.db, terms, next); },
    onForeignReserve: term => reserveTermAttempt(s.db, term.termId, next), onForeign: () => {} };
  createGnewsClient({ apiKey: '0123456789abcdef0123456789abcdef', db: s.db, now: () => NOW, fetchImpl: async () => ({ ok: true, json: async () => ({ articles: [] }) }) }); // upgrade day passes
  const client = createGnewsClient({ apiKey: '0123456789abcdef0123456789abcdef', db: s.db, now: () => next, fetchImpl, ...callbacks });
  const r = await client.pass({ record: (entries, topic) => s.recordNewsSignals(entries, next, topic) });
  assert.ok(!r.slots.some(x => x.kind === 'foreign'), 'reused, no extra search');
  assert.equal(s.db.prepare("SELECT via FROM foreign_links").get().via, 'REUSE');
  // With nothing to reuse, a failing search still leaves its attempt (cooldown) and the charge.
  sig(s, 'finlight:kr', 'https://www.ko-news.co.kr/h', '화웨이 칩 공개', next - hour);
  const failing = createGnewsClient({ apiKey: '0123456789abcdef0123456789abcdef', db: s.db, now: () => next, ...callbacks,
    fetchImpl: async url => (new URL(String(url)).searchParams.get('q') === 'Huawei' ? { ok: false, status: 500 } : { ok: true, json: async () => ({ articles: [] }) }) });
  const r2 = await failing.pass({ record: (entries, topic) => s.recordNewsSignals(entries, next, topic) });
  assert.equal(r2.slots.at(-1).failed, 'GNEWS_HTTP_500');
  assert.ok(s.db.prepare("SELECT last_attempted FROM foreign_term_searches WHERE term_id='huawei'").get().last_attempted === next);
  assert.equal(s.db.prepare('SELECT used FROM gnews_foreign_ledger').get().used, 1);
  assert.equal(nextSearchTerm(s.db, terms, next + hour), null, 'cooldown holds after the failure');
});

test('the representative-source lookup is read-only: it creates no table', t => {
  const s = new BacklogStore(':memory:'); t.after(() => s.close());
  const before = s.db.prepare("SELECT count(*) n FROM sqlite_master WHERE name LIKE 'foreign_%'").get().n;
  assert.deepEqual(sourceForSignal(s.db, 'https://www.ko-news.co.kr/z', NOW), { representative: 'https://www.ko-news.co.kr/z', secondary: [], related: [] });
  assert.equal(s.db.prepare("SELECT count(*) n FROM sqlite_master WHERE name LIKE 'foreign_%'").get().n, before);
});
