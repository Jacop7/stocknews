// News facts as attributed REPORTED sources (docs/news-facts-plan.md rev 4): pinned outlet list and subscription gate,
// normalized snapshots, fetchGrant never authorizing a page, triage with attached news (no extra model call), fact
// projection, draft checks (headline, share, quotes, macro), Korea-path anchors, 7-day purge, publish mapping, CLOUD20.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { BacklogStore } from '../workers/ai-processing/runtime/store.mjs';
import { createBacklogProcessor } from '../workers/ai-processing/runtime/pipeline.mjs';
import { newsPlan, subscriptionActive, normalizeNews, saveSnapshot, copiesNews, quotesNews, quotedSpans, projectTriage, selectNews,
  purgeNewsDocuments, NEWS_OUTLETS_SHA256, ensureNewsTables } from '../workers/ai-processing/runtime/news-facts.mjs';
import { ensureMatchTables, matchIssues, buildCompanyIndex } from '../workers/ai-processing/runtime/evidence-match.mjs';
import { sourceGrant, fetchGrant, validateConfig, day } from '../workers/ai-processing/runtime/contracts.mjs';
import { createOriginalReader } from '../workers/ai-processing/runtime/original.mjs';
import { validateTriage } from '../workers/ai-processing/runtime/editorial.mjs';
import { toIntakePayload } from '../workers/ai-processing/runtime/publish-map.mjs';
import { base } from './fixtures/ai-snapshot.mjs';
import { stamp, url, config, triage, draft, verification, original, originalText, quote } from './backlog-fixtures.mjs';

const read = p => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const NEWS_URL = 'https://www.yna.co.kr/view/AKR2026112100001';
const plan = { outlets: new Map([['www.yna.co.kr', '연합뉴스'], ['www.mk.co.kr', '매일경제']]),
  subscriptions: [{ provider: 'finlight', plan: 'Pro Light', confirmedAt: '2026-11-01', validThrough: '2026-12-31' }] };
const newsGrant = (host = 'www.yna.co.kr', name = '연합뉴스') => ({ host, id: 'news-' + host, version: 'v', name, status: 'ENABLED', kind: 'NEWS', basis: 'EXPLICIT_INTERNAL_REVIEW',
  publicationAuthorized: false, evidence: ['test'], expiresAt: null, revokedAt: null, retentionDays: 7, provenanceVerified: true, originGroupId: null, newsroomId: null, ownerGroupId: null, apiTextOnly: true });
const NEWS_TITLE = '오리온전자, 국내 협력사와 장비 공급 물량 조율';
const NEWS_SUMMARY = '업계에 따르면 오리온전자는 최근 국내 장비 협력사 두 곳과 내년 상반기 납품 물량을 놓고 막바지 조율을 벌이고 있으며, 회사는 구체적인 계약 규모는 확정되지 않았다고 설명했다.';

test('outlet list: pinned bytes, exact hosts, subscriptions with a validity date', () => {
  const text = read('data/news-outlets.json');
  assert.equal(createHash('sha256').update(text).digest('hex'), NEWS_OUTLETS_SHA256);
  const p = newsPlan(text);
  assert.equal(p.outlets.size, 10); assert.equal(p.outlets.get('www.yna.co.kr'), '연합뉴스');
  assert.equal(newsPlan(text + ' ').outlets.size, 0, 'other bytes → no outlets');
  assert.ok(subscriptionActive(p, 'gnews', Date.parse('2026-12-15T00:00:00Z')));
  assert.ok(!subscriptionActive(p, 'gnews', Date.parse('2027-01-06T00:00:00Z')), 'past validThrough → fail closed');
  assert.ok(!subscriptionActive(p, 'gnews', Date.parse('2026-11-29T00:00:00Z')), 'before the confirmation');
  assert.ok(!subscriptionActive(p, 'other', Date.parse('2026-12-15T00:00:00Z')));
});

test('normalization and snapshots: listed https hosts, summaries of 80+ characters, first value kept, active subscription only', () => {
  assert.equal(normalizeNews('<b>삼성&amp;SK</b>\u0007  ＡＢＣ  &#44032;'), '삼성&SK ABC 가');
  assert.equal(normalizeNews('가'.repeat(1200)).length, 1000);
  const store = new BacklogStore(':memory:');
  try {
    const entry = (u, summary = NEWS_SUMMARY, sourceId = 'finlight:kr') => ({ sourceId, url: u, title: NEWS_TITLE, summary, lastSeen: stamp, expiresAt: stamp + day });
    assert.equal(saveSnapshot(store.db, entry(NEWS_URL), stamp, plan), true);
    assert.equal(saveSnapshot(store.db, { ...entry(NEWS_URL), summary: NEWS_SUMMARY + ' 수정된 요약입니다.' }, stamp, plan), false, 'first value per URL and provider');
    assert.equal(saveSnapshot(store.db, entry('https://www.unlisted.co.kr/a'), stamp, plan), false);
    assert.equal(saveSnapshot(store.db, entry('http://www.yna.co.kr/x'), stamp, plan), false);
    assert.equal(saveSnapshot(store.db, entry('https://m.yna.co.kr/x'), stamp, plan), false, 'no host aliases');
    assert.equal(saveSnapshot(store.db, entry('https://www.yna.co.kr/y', '짧은 요약'), stamp, plan), false);
    assert.equal(saveSnapshot(store.db, entry('https://www.yna.co.kr/z', NEWS_SUMMARY, 'gnews:kr'), stamp, plan), false, 'no GNews subscription in this plan');
    assert.equal(store.db.prepare('SELECT count(*) n FROM news_snapshots').get().n, 1);
  } finally { store.close(); }
});

test('apiTextOnly: the grant stands for records but never authorizes a page request', async () => {
  const cfg = { ...config(), sources: [...config().sources, newsGrant()] };
  assert.ok(sourceGrant(cfg, NEWS_URL, stamp)); assert.equal(fetchGrant(cfg, NEWS_URL, stamp), null);
  assert.throws(() => validateConfig({ ...cfg, sources: [{ ...newsGrant(), kind: 'OFFICIAL' }] }), /INVALID_API_TEXT_SOURCE/);
  const calls = [];
  const reader = createOriginalReader({ now: () => stamp, transport: async target => { calls.push(target); return { status: 200, body: Buffer.alloc(0) }; } });
  const { digest } = await import('../workers/ai-processing/runtime/contracts.mjs');
  const out = await reader({ url: NEWS_URL, loadConfig: () => cfg, expectedConfig: digest(cfg), authorize: () => true, reserveHost: () => ({ allowed: true }) });
  assert.equal(out.reason, 'ORIGINAL_ACCESS_NOT_ENABLED'); assert.equal(calls.length, 0);
});

test('copy and quote checks: 15 characters, 8 words, allowed tokens, quoted spans of 2+ characters', () => {
  const allowed = ['오리온전자', '연합뉴스'];
  assert.equal(copiesNews('국내 장비 협력사 두 곳과 내년 상반기 납품 물량을 조율 중이다.', NEWS_SUMMARY, allowed), true);
  assert.equal(copiesNews('연합뉴스에 따르면 오리온전자가 협력사와 공급 물량을 협의하고 있다.', NEWS_SUMMARY, allowed), false);
  assert.equal(copiesNews('가나다라마바사아자차카타파하 끝', '가나다라마바사아자차카타파하', []), false, '14 characters');
  assert.equal(copiesNews('가나다라마바사아자차카타파하거', '앞 가나다라마바사아자차카타파하거', []), true, '15 characters');
  const en = 'the company said supply talks with two domestic partners continue';
  assert.equal(copiesNews('The firm said supply talks with two domestic partners continue today.', en, []), true, '8 words');
  assert.equal(copiesNews('Analysts note talks with two domestic partners continue.', en, []), false, '7 words');
  assert.deepEqual(quotedSpans('그는 “막바지 조율”이라고 했고 \'계약\' 그리고 「미완'), ['막바지 조율', '계약', '미완']);
  const texts = [NEWS_TITLE, NEWS_SUMMARY];
  assert.equal(quotesNews('회사는 "막바지 조율" 단계다.', texts, allowed), true);
  assert.equal(quotesNews('회사는 \'오리온전자\' 계획을 밝혔다.', texts, allowed), false, 'allowed tokens only');
  assert.equal(quotesNews('“가” 표시', texts, allowed), false, 'one character');
  assert.equal(quotesNews('‘조율’이 남았다.', texts, allowed), true, 'two characters, curly quotes');
  assert.equal(quotesNews('회사는 “supply Acme contract”라고 밝혔다.', ['They will supply Acme contract parts'], ['Acme']), true, 'an allowed name inside quoted news wording is still a quotation');
  assert.equal(quotesNews('“오리온전자는 최근”', texts, allowed), true, 'company name kept inside a quoted news phrase');
});

function officialDoc(id = 'doc-official') { return { id, title: 't', text: originalText, publishedAt: '2026-11-21T00:00:00.000Z', sources: [{ kind: 'OFFICIAL', name: '오리온전자', provenanceVerified: true }] }; }
function newsDoc(id = 'doc-news') { return { id, title: NEWS_TITLE, text: `${NEWS_TITLE}\n${NEWS_SUMMARY}`, publishedAt: '2026-11-21T01:00:00.000Z', sources: [{ kind: 'NEWS', name: '연합뉴스', apiTextOnly: true, provenanceVerified: true }] }; }
const newsQuote = '최근 국내 장비 협력사 두 곳과 내년 상반기 납품 물량을 놓고 막바지 조율을 벌이고 있으며';
function triageWithNews(extra = {}) {
  const t = triage('doc-official');
  t.facts[0].refs.push({ docId: 'doc-news', quote: newsQuote });
  t.facts.push({ id: 'local-n1', subjectId: 'orion', predicate: 'SUPPLIER_TALKS', value: 'supplier-talks', unit: '', period: '2026-H1',
    statement: '연합뉴스에 따르면 오리온전자가 협력사와 공급 물량을 협의하고 있다.', verificationClass: 'ORDINARY_FACT', refs: [{ docId: 'doc-news', quote: newsQuote }], ...extra });
  t.impacts[0].factIds = ['local-f1', 'local-n1'];
  return t;
}
test('triage with news: official facts keep official refs, a news-only fact stays only as a clean ORDINARY fact', () => {
  const opts = { newsDocIds: new Set(['doc-news']), allowedTokens: ['오리온전자', '연합뉴스', '반도체'] };
  const ok = validateTriage(triageWithNews(), [officialDoc(), newsDoc()], config().catalog, opts);
  assert.equal(ok.state, 'RELEVANT');
  const [official, news] = ok.value.facts;
  assert.deepEqual(official.refs.map(r => r.docId), ['doc-official'], 'news refs removed from an official fact');
  assert.deepEqual(news.refs.map(r => r.docId), ['doc-news']);
  assert.deepEqual(ok.newsUsed, ['doc-news']);
  const sensitive = validateTriage(triageWithNews({ verificationClass: 'SENSITIVE_UNCONFIRMED' }), [officialDoc(), newsDoc()], config().catalog, opts);
  assert.equal(sensitive.value.facts.length, 1, 'non-ORDINARY news-only fact dropped'); assert.equal(sensitive.newsDropped, 1);
  const copied = validateTriage(triageWithNews({ statement: '연합뉴스에 따르면 국내 장비 협력사 두 곳과 내년 상반기 납품 물량을 조율 중이다.' }), [officialDoc(), newsDoc()], config().catalog, opts);
  assert.equal(copied.value.facts.length, 1, 'copied wording dropped, the official triage goes on');
  assert.deepEqual(copied.value.impacts[0].factIds.length, 1);
  const eventOnNews = triageWithNews(); eventOnNews.event.refs = [{ docId: 'doc-news', quote: newsQuote }];
  assert.throws(() => validateTriage(eventOnNews, [officialDoc(), newsDoc()], config().catalog, opts), /FABRICATED_EVIDENCE/, 'the event cites the official document');
});

test('projection: at most 3 news documents after officials; unselected news refs and facts go', () => {
  const docs = ['a', 'b', 'c', 'd'].map((id, i) => ({ id, publishedAt: `2026-11-2${i}T00:00:00Z`, url: 'https://www.yna.co.kr/' + id }));
  assert.deepEqual(selectNews(docs, 1).map(d => d.id), ['d', 'c', 'b']);
  assert.deepEqual(selectNews(docs, 6).map(d => d.id), ['d', 'c'], 'within the 8-document limit');
  const t = { facts: [{ id: 'o', refs: [{ docId: 'off' }, { docId: 'a' }] }, { id: 'n', refs: [{ docId: 'a' }] }, { id: 'k', refs: [{ docId: 'd' }] }],
    impacts: [{ factIds: ['n'] }, { factIds: ['o', 'k'] }] };
  const p = projectTriage(t, new Set(['off', 'd']), new Set(['a', 'b', 'c', 'd']));
  assert.deepEqual(p.facts.map(f => [f.id, f.refs.map(r => r.docId)]), [['o', ['off']], ['k', ['d']]]);
  assert.deepEqual(p.impacts.map(i => i.factIds), [['o', 'k']]);
});

function harness(t, { draftPatch, lateMatch = false, failMatch = 0 } = {}) {
  const store = new BacklogStore(':memory:'); t.after(() => { try { store.close(); } catch {} });
  const settings = config(); settings.sources[0].kind = 'OFFICIAL'; settings.sources[0].name = '오리온전자'; settings.sources.push(newsGrant());
  let time = stamp; const requests = [], fetched = [];
  const model = async request => {
    requests.push(request);
    if (request.stage === 'triage') {
      const t = triage(request.input.document.id);
      if (request.input.news?.length) {
        const n = request.input.news[0];
        t.facts.push({ id: 'local-n1', subjectId: 'orion', predicate: 'SUPPLIER_TALKS', value: 'supplier-talks', unit: '', period: '2026-H1',
          statement: '연합뉴스에 따르면 오리온전자가 협력사와 공급 물량을 협의하고 있다.', verificationClass: 'ORDINARY_FACT', refs: [{ docId: n.id, quote: newsQuote }] });
        t.impacts[0].factIds.push('local-n1');
      }
      return t;
    }
    if (request.stage === 'draft') {
      const d = draft(request.input);
      d.key_issues[0].text = '연합뉴스에 따르면 회사 계획과 협력사 협의에서 확인되는 변화를 점검합니다.';
      d.issue_analysis.text = '연합뉴스 보도와 회사 공지를 기준으로 계획이 한국 장비 업체에 전달되는 경로를 확인할 필요가 있습니다.';
      return draftPatch ? draftPatch(d, request.input) : d;
    }
    return verification(request.input);
  };
  let matchCalls = 0;
  // The real match pass over the stored job and news signal (the company host of the official grant names 오리온전자).
  const matchNow = lateMatch ? () => { matchCalls++; if (matchCalls <= failMatch) throw new Error('SQLITE_BUSY'); matchIssues(store.db, buildCompanyIndex(settings), time); } : null;
  const processor = createBacklogProcessor({ store, loadConfig: () => settings, model, now: () => time, newsPlan: () => plan, matchNow,
    readOriginal: async request => { fetched.push(request.url); return original(originalText, request.url); } });
  ensureMatchTables(store.db);
  const add = () => {
    store.importLinks([{ url, sourceId: 'channel-one', lastSeen: time, expiresAt: time + 7 * day }], time);
    const job = store.db.prepare('SELECT id FROM jobs').get().id;
    store.recordNewsSignals([{ sourceId: 'finlight:kr', url: NEWS_URL, title: NEWS_TITLE, summary: NEWS_SUMMARY, lastSeen: time, expiresAt: time + day }], time);
    saveSnapshot(store.db, { sourceId: 'finlight:kr', url: NEWS_URL, title: NEWS_TITLE, summary: NEWS_SUMMARY, lastSeen: time }, time, plan);
    if (!lateMatch) store.db.prepare('INSERT INTO issue_matches VALUES (?,?,?,?,?,?)').run(NEWS_URL, 'orion', job, 'name', time, time + day);
  };
  const drain = async (count = 4) => { const out = []; for (let i = 0; i < count; i++) out.push(await processor.step()); return out; };
  return { store, settings, requests, fetched, add, drain, matchCalls: () => matchCalls, advance: v => { time += v; }, now: () => time };
}

test('pipeline: an official triage sees the matched news (one triage call), the news fact reaches the draft as REPORTED, no news page is fetched', async t => {
  const h = harness(t); h.add();
  const results = await h.drain();
  assert.equal(results.at(-1).state, 'DRAFT_READY', JSON.stringify(results));
  const triages = h.requests.filter(r => r.stage === 'triage');
  assert.equal(triages.length, 1);
  assert.equal(triages[0].input.news.length, 1); assert.equal(triages[0].input.news[0].outlet, '연합뉴스');
  assert.ok(!h.fetched.includes(NEWS_URL));
  const draftReq = h.requests.find(r => r.stage === 'draft');
  const newsFact = draftReq.input.facts.find(f => f.predicate === 'SUPPLIER_TALKS');
  assert.equal(newsFact.provenance, 'REPORTED'); assert.deepEqual(newsFact.attributions, ['연합뉴스']);
  const exp = JSON.parse(h.store.db.prepare('SELECT payload FROM draft_exports').get().payload);
  assert.ok(exp.draft.source_refs.some(s => s.url === NEWS_URL));
  assert.ok(exp.facts.every(f => f.koreaPathVerified === true));
  assert.equal(h.store.db.prepare('SELECT count(*) n FROM triage_news').get().n, 1);
});

test('an official triage runs the real issue match first, so news matched only at that moment is attached', async t => {
  const h = harness(t, { lateMatch: true }); h.add();
  assert.equal(h.store.db.prepare('SELECT count(*) n FROM issue_matches').get().n, 0);
  const results = await h.drain();
  assert.equal(results.at(-1).state, 'DRAFT_READY', JSON.stringify(results));
  assert.equal(h.matchCalls(), 1);
  assert.ok(h.store.db.prepare('SELECT count(*) n FROM issue_matches').get().n >= 1);
  assert.equal(h.requests.filter(r => r.stage === 'triage')[0].input.news.length, 1);
  assert.equal(h.store.db.prepare('SELECT count(*) n FROM triage_news').get().n, 1);
});

test('a failed match pass defers the triage (no model call, no cached news-less triage), then it runs with the news', async t => {
  const h = harness(t, { lateMatch: true, failMatch: 1 }); h.add();
  await h.drain(2);
  const job = () => h.store.db.prepare('SELECT state,next_at,payload FROM jobs').get();
  assert.equal(job().state, 'TRIAGE'); assert.equal(JSON.parse(job().payload).newsMatchTries, 1);
  assert.equal(h.requests.filter(r => r.stage === 'triage').length, 0);
  h.advance(5 * 60_000);
  const results = await h.drain();
  assert.ok(results.some(r => r.state === 'DRAFT_READY'), JSON.stringify(results));
  assert.equal(h.requests.filter(r => r.stage === 'triage')[0].input.news.length, 1);
});

test('a match pass that keeps failing defers at most 3 times, then the triage goes on without news', async t => {
  const h = harness(t, { lateMatch: true, failMatch: 99 }); h.add();
  for (let i = 0; i < 4; i++) { await h.drain(2); h.advance(5 * 60_000); }
  const results = await h.drain();
  assert.equal(h.store.db.prepare('SELECT state FROM jobs').get().state, 'DRAFT_READY', JSON.stringify(results));
  assert.equal(h.matchCalls(), 4);
  assert.ok(!h.requests.filter(r => r.stage === 'triage')[0].input.news);
});

test('draft checks: a news-only fact in the headline, more than half news, quoted news wording', async t => {
  for (const [patch, reason] of [
    [(d, input) => { d.title_fact_ids = [input.facts.find(f => f.predicate === 'SUPPLIER_TALKS').id]; return d; }, 'NEWS_FACT_IN_HEADLINE'],
    [d => { d.key_issues[0].text = '연합뉴스에 따르면 협력사와 “막바지 조율”이 진행 중입니다.'; return d; }, 'NEWS_QUOTE_FORBIDDEN'],
    [(d, input) => { const n = input.facts.find(f => f.predicate === 'SUPPLIER_TALKS').id; for (const part of [...d.key_issues, d.issue_analysis, ...d.impacts, ...d.scenarios, ...d.risks]) part.factIds = [n]; return d; }, 'NEWS_SHARE_TOO_HIGH']]) {
    const h = harness(t, { draftPatch: patch }); h.add();
    const results = await h.drain();
    assert.ok(results.some(r => r.reason === reason || JSON.stringify(r).includes(reason)) || h.store.db.prepare('SELECT reason FROM events WHERE reason=?').get(reason), reason + ' ' + JSON.stringify(results));
  }
});

test('Korea path: a news-only fact is no anchor; a domestic REPORT document still is', async () => {
  const store = new BacklogStore(':memory:');
  try {
    const db = store.db, NOW = stamp;
    const doc = (id, payload) => { db.prepare("INSERT INTO documents(id,title,body,published_at,expires_at) VALUES (?,'t','b',NULL,?)").run(id, NOW + day);
      db.prepare('INSERT INTO document_sources(doc_id,url,payload,expires_at) VALUES (?,?,?,?)').run(id, 'https://x.example.com/' + id, JSON.stringify(payload), NOW + day); };
    doc('d-news', { kind: 'NEWS', apiTextOnly: true, host: 'www.yna.co.kr' }); doc('d-report', { kind: 'REPORT', host: 'research.example.com' });
    const fact = (id, docId) => ({ id, subjectId: null, predicate: 'p', value: 'v', unit: '', period: '', statement: 's', verificationClass: 'ORDINARY_FACT', refs: [{ docId }] });
    const run = (facts, impacts) => {
      db.exec('DELETE FROM draft_exports');
      store.exportSnapshot('11111111-2222-4333-8444-555555555555', 1, 'story', { ...base().draft, impacts, source_refs: [] }, facts, base().catalogRef, NOW, null);
      return JSON.parse(db.prepare('SELECT payload FROM draft_exports').get().payload).facts.map(f => f.koreaPathVerified);
    };
    const imp = ids => [{ ...base().draft.impacts[1], factIds: ids }];
    assert.deepEqual(run([fact('n', 'd-news')], imp(['n'])), [false], 'news alone gives no path');
    assert.deepEqual(run([fact('r', 'd-report')], imp(['r'])), [true], 'a domestic report fact is an anchor');
    assert.deepEqual(run([fact('r', 'd-report'), fact('n', 'd-news')], imp(['r', 'n'])), [true, true], 'news rides on an impact with an anchor');
  } finally { store.close(); }
});

test('7-day purge: news documents, links and news-only facts go; official facts and an update stay possible', async t => {
  const h = harness(t); h.add(); await h.drain();
  const before = JSON.parse(h.store.db.prepare('SELECT payload FROM triages').get().payload);
  assert.equal(before.facts.length, 2);
  purgeNewsDocuments(h.store.db, h.now() + 8 * day);
  const after = JSON.parse(h.store.db.prepare('SELECT payload FROM triages').get().payload);
  assert.deepEqual(after.facts.map(f => f.predicate), ['CAPEX_CHANGE']);
  assert.equal(h.store.db.prepare('SELECT count(*) n FROM triage_news').get().n, 0);
  assert.equal(h.store.db.prepare("SELECT count(*) n FROM document_sources WHERE url=?").get(NEWS_URL).n, 0);
  assert.ok(h.store.db.prepare('SELECT count(*) n FROM news_facts').get().n >= 1, 'news fact IDs stay optional for updates');
});

test('deletion request: an excluded news URL withdraws the drafts that cite it', async t => {
  const h = harness(t); h.add(); await h.drain();
  h.settings.excludedUrls = [NEWS_URL];
  h.store.maintain(validateConfig(h.settings), h.now());
  const issue = JSON.parse(h.store.db.prepare('SELECT payload FROM issues').get().payload);
  assert.match(issue.state, /^HOLD_SOURCE_(CHANGED|REVOKED)$/);
});

test('publish map: listed outlets are REPORTED Korean sources once approved', () => {
  const b = base();
  b.facts = b.facts.map((f, i) => ({ ...f, sources: [{ url: i ? NEWS_URL : b.draft.source_refs[0].url, role: i ? 'REPORTED' : 'PRIMARY' }], sourceUrls: [i ? NEWS_URL : b.draft.source_refs[0].url] }));
  b.draft.source_refs = [...b.draft.source_refs, { docId: 'n1', url: NEWS_URL, name: '연합뉴스', role: 'REPORTED', publishedAt: '2026-11-21' }];
  assert.equal(toIntakePayload({ ...b, marketBasis: 'KR' }, { news: false }).hold, 'SOURCE_MARKET_UNKNOWN');
  const out = toIntakePayload({ ...b, marketBasis: 'KR' }, { news: true });
  assert.ok(!out.hold, JSON.stringify(out));
  assert.equal(out.payload.draft.sources.find(s => s.url === NEWS_URL).role, 'REPORTED');
  assert.equal(out.payload.draft.source_market, 'KR');
});

test('CLOUD20 generator: files match, CLOUD19 untouched, outlets allowed but never official', async () => {
  const { generate, FILES } = await import('../scripts/tools/news-source-hosts.mjs');
  const out = generate();
  for (const [p, t] of FILES(out)) assert.equal(read(p), t, p);
  assert.ok(out.newsHosts.every(h => out.allowed.includes(h) && !out.official.includes(h)));
  assert.deepEqual(out.official, out.before.official);
  const { generate: g19, FILES: f19 } = await import('../scripts/tools/fr-source-hosts.mjs');
  for (const [p, t] of f19(g19())) assert.equal(read(p), t, 'CLOUD19 bytes preserved: ' + p);
});

test('macro: a news-only fact never stays in a macro story (triage drops it as non-ORDINARY; the draft stage drops any left)', async () => {
  const opts = { newsDocIds: new Set(['doc-news']), allowedTokens: ['오리온전자', '연합뉴스', '반도체'] };
  const t = triageWithNews(); t.articleKind = 'MACRO';
  const out = validateTriage(t, [officialDoc(), newsDoc()], config().catalog, opts);
  assert.equal(out.state, 'RELEVANT');
  assert.ok(out.value.facts.every(f => f.refs.every(r => r.docId === 'doc-official')), 'no news-only fact in a macro triage');
  assert.equal(out.newsDropped, 1);
});

test('review fixes: deletion removes the snapshot and links at once; Finlight wins the same URL; only installed providers; author named', async t => {
  const { snapshotsForJob, recordNewsFacts, clearNewsFacts, newsFactIds } = await import('../workers/ai-processing/runtime/news-facts.mjs');
  // Deletion request: the excluded article's snapshot, link and news-only fact go with the withdrawal.
  const h = harness(t); h.add(); await h.drain();
  h.settings.excludedUrls = [NEWS_URL];
  h.store.maintain(validateConfig(h.settings), h.now());
  assert.equal(h.store.db.prepare('SELECT count(*) n FROM news_snapshots WHERE url=?').get(NEWS_URL).n, 0);
  assert.equal(h.store.db.prepare('SELECT count(*) n FROM triage_news').get().n, 0);
  assert.ok(JSON.parse(h.store.db.prepare('SELECT payload FROM triages').get().payload).facts.every(f => f.predicate !== 'SUPPLIER_TALKS'));
  // Provider priority and installed providers.
  const store = new BacklogStore(':memory:');
  try {
    ensureMatchTables(store.db);
    const both = { ...plan, subscriptions: [...plan.subscriptions, { provider: 'gnews', confirmedAt: '2026-11-01', validThrough: '2026-12-31' }] };
    saveSnapshot(store.db, { sourceId: 'gnews:kr', url: NEWS_URL, title: NEWS_TITLE, summary: NEWS_SUMMARY + ' 지넷', lastSeen: stamp + 3600_000 }, stamp + 3600_000, both);
    saveSnapshot(store.db, { sourceId: 'finlight:kr', url: NEWS_URL, title: NEWS_TITLE, summary: NEWS_SUMMARY, lastSeen: stamp }, stamp + 3600_000, both);
    store.db.prepare('INSERT INTO issue_matches VALUES (?,?,?,?,?,?)').run(NEWS_URL, 'orion', 'job-1', 'name', stamp, stamp + day);
    assert.deepEqual(snapshotsForJob(store.db, 'job-1', stamp + 7200_000, both).map(s => s.provider), ['finlight']);
    assert.deepEqual(snapshotsForJob(store.db, 'job-1', stamp + 7200_000, both, new Set(['gnews'])).map(s => s.provider), ['gnews'], 'no Finlight key installed');
    assert.deepEqual(snapshotsForJob(store.db, 'job-1', stamp + 7200_000, both, new Set()), [], 'no key, no news');
    recordNewsFacts(store.db, ['f-x'], stamp); assert.ok(newsFactIds(store.db, stamp).has('f-x'));
    clearNewsFacts(store.db, ['f-x']); assert.ok(!newsFactIds(store.db, stamp).has('f-x'), 'an officially supported fact is no longer optional');
  } finally { store.close(); }
});

test('the API author is named in the source', async t => {
  const h = harness(t);
  h.add();
  h.store.db.prepare("UPDATE news_snapshots SET author='홍길동 기자'").run();
  await h.drain();
  const exp = JSON.parse(h.store.db.prepare('SELECT payload FROM draft_exports').get().payload);
  assert.equal(exp.draft.source_refs.find(s => s.url === NEWS_URL).name, '연합뉴스 홍길동 기자');
});

test('lede length without the dateline; confirmation dates are Korean calendar days', async () => {
  const { lede } = await import('../workers/ai-processing/runtime/news-facts.mjs');
  assert.equal(lede('(마드리드=연합뉴스) 김지연 특파원 = 29일 치러진 총선에서 우파 진영이 승리했다.'), '29일 치러진 총선에서 우파 진영이 승리했다.');
  assert.equal(lede('업계에 따르면 = 그대로'), '업계에 따르면 = 그대로');
  const store = new BacklogStore(':memory:');
  try {
    const entry = summary => ({ sourceId: 'finlight:kr', url: 'https://www.yna.co.kr/view/' + summary.length, title: '제목', summary, lastSeen: stamp });
    assert.equal(saveSnapshot(store.db, entry('(서울=연합뉴스) 홍길동 기자 = 짧은 문장이다.'), stamp, plan), false, 'under 40 characters without the dateline');
    assert.equal(saveSnapshot(store.db, entry('(서울=연합뉴스) 홍길동 기자 = 오리온전자는 국내 협력사 두 곳과 내년 상반기 장비 납품 물량을 조율하고 있다.'), stamp, plan), true);
  } finally { store.close(); }
  const p = { outlets: new Map(), subscriptions: [{ provider: 'gnews', confirmedAt: '2026-11-30', validThrough: '2027-01-04' }] };
  assert.ok(subscriptionActive(p, 'gnews', Date.parse('2026-11-29T16:00:00Z')), 'KST 2026-11-30 01:00 is on the confirmation day');
  assert.ok(!subscriptionActive(p, 'gnews', Date.parse('2026-11-29T14:00:00Z')), 'KST 2026-11-29 23:00 is before it');
});

test('an outlet the configuration excludes is never stored; status counts news holds only', async () => {
  const { newsStatus } = await import('../workers/ai-processing/runtime/news-facts.mjs');
  const store = new BacklogStore(':memory:');
  try {
    const cfg = { ...config(), excludedDomains: ['yna.co.kr'], sources: [...config().sources, newsGrant(), newsGrant('www.mk.co.kr', '매일경제')] };
    store.newsAllowed = u => Boolean(sourceGrant(cfg, u, stamp));
    const both = { ...plan, subscriptions: plan.subscriptions };
    // recordNewsSignals stores snapshots with the real plan; here the allow hook alone is checked.
    assert.equal(store.newsAllowed(NEWS_URL), false); assert.equal(store.newsAllowed('https://www.mk.co.kr/news/1'), true);
    store.db.prepare("INSERT INTO events(job_id,state,reason,observed_at) VALUES ('j','HOLD','NEWS_OUTLET_NOT_COVERED',?)").run(stamp);
    store.db.prepare("INSERT INTO events(job_id,state,reason,observed_at) VALUES ('j','HOLD','NEWS_QUOTE_FORBIDDEN',?)").run(stamp);
    assert.deepEqual(newsStatus(store.db, stamp + 1000).holds, { NEWS_QUOTE_FORBIDDEN: 1 });
    void both;
  } finally { store.close(); }
});
