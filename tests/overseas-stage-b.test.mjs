// Overseas company sources, stage B (docs/overseas-company-plan.md rev 4 §4–§5): Korea-path anchors per fact, foreign
// issuers kept out of company_refs, selection basis by time and calendar, source market, cloud allowlist generator.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BacklogStore } from '../workers/ai-processing/runtime/store.mjs';
import { marketBasisAt, recordOpenDay } from '../workers/ai-processing/runtime/market-basis.mjs';
import { toIntakePayload, OVERSEAS_SOURCES_IN_CLOUD } from '../workers/ai-processing/runtime/publish-map.mjs';
import { institutionOf } from '../workers/ai-processing/runtime/ranking.mjs';
import { buildCompanyIndex } from '../workers/ai-processing/runtime/evidence-match.mjs';
import { base } from './fixtures/ai-snapshot.mjs';

const day = 86400000;
const kst = (date, hm) => Date.parse(`${date}T${hm}:00+09:00`);
const OV = 'newsroom.amd.com', KR = 'dart.fss.or.kr';
const ID = '11111111-2222-4333-8444-555555555555';

test('selection basis: 08:10 ≤ KST < 20:00 on an open day is KR; outside, or a reported holiday, is FOREIGN_US', () => {
  const store = new BacklogStore(':memory:');
  try {
    const db = store.db;
    assert.equal(marketBasisAt(db, kst('2026-11-30', '08:09')), 'FOREIGN_US');
    assert.equal(marketBasisAt(db, kst('2026-11-30', '08:10')), 'KR', 'unchecked day keeps the earlier default inside the window');
    assert.equal(marketBasisAt(db, kst('2026-11-30', '19:59')), 'KR');
    assert.equal(marketBasisAt(db, kst('2026-11-30', '20:00')), 'FOREIGN_US');
    recordOpenDay(db, '20261225', false, kst('2026-12-25', '08:11'));
    assert.equal(marketBasisAt(db, kst('2026-12-25', '10:00')), 'FOREIGN_US', 'a holiday the calendar reported');
    recordOpenDay(db, '20261201', true, kst('2026-12-01', '08:11'));
    assert.equal(marketBasisAt(db, kst('2026-12-01', '10:00')), 'KR');
  } finally { store.close(); }
});

function exportWith(store, { facts, impacts, at = kst('2026-11-30', '10:00'), domesticOnly = false }) {
  const db = store.db;
  const doc = (id, host, extra = {}) => {
    db.prepare("INSERT INTO documents(id,title,body,published_at,expires_at) VALUES (?,'t','b',NULL,?)").run(id, at + day);
    db.prepare('INSERT INTO document_sources(doc_id,url,payload,expires_at) VALUES (?,?,?,?)').run(id, `https://${host}/${id}`, JSON.stringify({ kind: 'OFFICIAL', host, ...extra }), at + day);
  };
  doc('d-ov', OV, { country: 'US', issuerId: 'us-amd' }); doc('d-kr', KR);
  const draft = { ...base().draft, impacts, source_refs: [...(domesticOnly ? [] : [{ docId: 'd-ov', url: `https://${OV}/d-ov`, name: 'AMD', role: 'PRIMARY' }]), { docId: 'd-kr', url: `https://${KR}/d-kr`, name: 'DART', role: 'PRIMARY' }] };
  store.exportSnapshot(ID, 1, 'story', draft, facts, base().catalogRef, at, null);
  return JSON.parse(db.prepare('SELECT payload FROM draft_exports').get().payload);
}
const fact = (id, docs, subjectId = null) => ({ id, subjectId, predicate: 'p', value: 'v', unit: '', period: '', statement: 's', verificationClass: 'ORDINARY_FACT', refs: docs.map(docId => ({ docId })) });

test('Korea path: an overseas-only fact is verified only when the draft is anchored (every impact cites an anchor)', () => {
  const run = (facts, impacts) => { const s = new BacklogStore(':memory:'); try { return exportWith(s, { facts, impacts }); } finally { s.close(); } };
  // Anchored: the impact cites a DART fact; the AMD fact rides on it.
  let snap = run([fact('f-ov', ['d-ov']), fact('f-kr', ['d-kr'])], [{ ...base().draft.impacts[1], factIds: ['f-ov', 'f-kr'] }]);
  assert.deepEqual(snap.facts.map(f => f.koreaPathVerified), [true, true]);
  assert.deepEqual(snap.foreignIssuers, ['us-amd']);
  assert.equal(snap.marketBasis, 'KR');
  assert.ok(!(snap.draft.company_refs ?? []).includes('us-amd'), 'foreign issuers never enter company_refs');
  // Not anchored: an impact cites only the AMD fact.
  snap = run([fact('f-ov', ['d-ov']), fact('f-kr', ['d-kr'])], [{ ...base().draft.impacts[1], factIds: ['f-ov'] }]);
  assert.deepEqual(snap.facts.map(f => f.koreaPathVerified), [false, true]);
  // An AMD fact whose subject is a domestic catalog company anchors by itself.
  snap = run([fact('f-ov', ['d-ov'], 'cccccccc-0000-4000-8000-000000000001')], [{ ...base().draft.impacts[1], factIds: ['f-ov'] }]);
  assert.deepEqual(snap.facts.map(f => f.koreaPathVerified), [true]);
});

test('domestic drafts are unchanged: every fact verified, basis follows the clock', () => {
  const s = new BacklogStore(':memory:');
  try {
    const snap = exportWith(s, { facts: [fact('f-kr', ['d-kr'])], impacts: [{ ...base().draft.impacts[1], factIds: ['f-kr'] }], at: kst('2026-11-30', '21:00'), domesticOnly: true });
    assert.deepEqual(snap.facts.map(f => f.koreaPathVerified), [true]);
    assert.equal(snap.marketBasis, 'FOREIGN_US');
    assert.equal(snap.foreignIssuers, undefined);
  } finally { s.close(); }
});

test('publish map: overseas hosts only once the cloud has them; source market and basis; unverified Korea path holds', () => {
  assert.equal(OVERSEAS_SOURCES_IN_CLOUD, true, 'on since CLOUD16 was applied');
  const url = `https://${OV}/news/1`;
  const snap = (over = {}) => {
    const b = base();
    b.facts[1] = { ...b.facts[1], sources: [{ url, role: 'PRIMARY' }], sourceUrls: [url] };
    b.draft.source_refs = [{ docId: 'o', url, name: 'AMD', role: 'PRIMARY', publishedAt: '2026-11-26' }, b.draft.source_refs[1]];
    return { ...b, ...over };
  };
  assert.deepEqual(toIntakePayload(snap(), { overseas: false }), { hold: 'SOURCE_MARKET_UNKNOWN' }, 'with the switch off');
  const out = toIntakePayload(snap({ marketBasis: 'FOREIGN_US' }), { overseas: true });
  assert.ok(!out.hold, JSON.stringify(out));
  assert.equal(out.payload.draft.source_market, 'GLOBAL', 'Korean and US sources together');
  assert.equal(out.payload.draft.selection_market_basis, 'FOREIGN_US');
  assert.equal(out.payload.draft.sources.find(s => s.url === url).role, 'PRIMARY');
  const unverified = snap({ marketBasis: 'KR' }); unverified.facts[1] = { ...unverified.facts[1], koreaPathVerified: false };
  assert.deepEqual(toIntakePayload(snap(), { overseas: true }), { hold: 'OVERSEAS_SNAPSHOT_REVERIFY' }, 'a stage A snapshot (no basis) is never sent');
  assert.deepEqual(toIntakePayload(unverified, { overseas: true }), { hold: 'KOREA_PATH_FACT_REQUIRED' });
  assert.equal(toIntakePayload(base()).payload.draft.selection_market_basis, 'KR', 'older snapshots without a basis stay KR');
});

test('ranking and matching: an overseas host is its issuer; its English name matches headlines', () => {
  const config = { catalog: { entities: [] }, sources: [{ host: OV, kind: 'OFFICIAL', status: 'ENABLED', revokedAt: null, name: 'AMD', feeds: ['/rss.xml'], issuerId: 'us-amd', country: 'US' }] };
  assert.equal(institutionOf({ url: `https://${OV}/x` }, {}, config), 'issuer:us-amd');
  const index = buildCompanyIndex(config, []);
  assert.ok(index.names.includes('AMD')); assert.equal(index.hosts.get(OV), 'AMD');
});

test('CLOUD16 generator: files match; CLOUD14/15 history untouched; official ⊆ allowed; report hosts never official', async () => {
  const { generate, FILES } = await import('../scripts/tools/overseas-source-hosts.mjs');
  const out = generate(), read = p => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
  for (const [p, t] of FILES(out)) assert.equal(read(p), t, p);
  const real = JSON.parse(read('data/real-source-hosts.json'));
  assert.ok(out.official.every(h => out.allowed.includes(h)));
  assert.ok(real.reportHosts.every(h => !out.official.includes(h)));
  assert.equal(out.allowed.length, real.hosts.length + out.overseas.length + real.reportHosts.length);
  const { generate: report } = await import('../scripts/tools/report-source-hosts.mjs');
  assert.equal(read('supabase/cloud/real-intake-dev/report-hosts.sql'), report().cloud, 'CLOUD15 bytes preserved');
});

test('publish map: only US company sources make a US source market', () => {
  const b = base(), url = `https://${OV}/news/1`, url2 = `https://${OV}/news/2`;
  b.facts = b.facts.map((f, i) => ({ ...f, sources: [{ url: i ? url2 : url, role: 'PRIMARY' }], sourceUrls: [i ? url2 : url] }));
  b.draft.source_refs = [{ docId: 'o1', url, name: 'AMD', role: 'PRIMARY', publishedAt: '2026-11-26' }, { docId: 'o2', url: url2, name: 'AMD', role: 'PRIMARY', publishedAt: '2026-11-26' }];
  const out = toIntakePayload({ ...b, marketBasis: 'KR' }, { overseas: true });
  assert.ok(!out.hold, JSON.stringify(out));
  assert.equal(out.payload.draft.source_market, 'US');
});

test('matching: a ticker-only US signal in Finlight MIC form (XNAS:AMD) links to the issuer\'s own press release', async () => {
  const { matchIssues } = await import('../workers/ai-processing/runtime/evidence-match.mjs');
  const store = new BacklogStore(':memory:');
  try {
    const NOW = kst('2026-11-30', '10:00');
    store.importLinks([{ sourceId: 'overseas:' + OV, url: `https://${OV}/news/1`, title: 'press', lastSeen: NOW - 3600_000, expiresAt: NOW + 6 * day }], NOW - 3600_000);
    store.recordNewsSignals([{ sourceId: 'finlight:us', url: 'https://www.example-news.com/a', title: 'Chip demand jumps', tickers: ['XNAS:AMD'], lastSeen: NOW - 1800_000, expiresAt: NOW + 7 * day }], NOW);
    const index = buildCompanyIndex({ catalog: { entities: [] }, sources: [{ host: OV, kind: 'OFFICIAL', status: 'ENABLED', revokedAt: null, name: 'AMD', feeds: ['/rss.xml'], issuerId: 'us-amd', country: 'US', tickers: ['AMD'] }] }, []);
    const r = matchIssues(store.db, index, NOW);
    assert.equal(r.matches, 1);
    assert.deepEqual({ ...store.db.prepare('SELECT company,via FROM issue_matches').get() }, { company: 'AMD', via: 'COMPANY_SITE' });
  } finally { store.close(); }
});

test('after CLOUD16, held overseas drafts from the stage B exporter are queued once; stage A snapshots stay held', async () => {
  const { enqueueSubmit, releaseOverseasHolds } = await import('../workers/ai-processing/runtime/delivery.mjs');
  const store = new BacklogStore(':memory:');
  try {
    const db = store.db, NOW = kst('2026-11-30', '10:00'), url = `https://${OV}/news/1`;
    const snap = (issueId, withBasis) => { const b = base(); b.issueId = issueId; b.version = 1;
      b.facts[1] = { ...b.facts[1], sources: [{ url, role: 'PRIMARY' }], sourceUrls: [url] };
      b.draft.source_refs = [{ docId: 'o', url, name: 'AMD', role: 'PRIMARY', publishedAt: '2026-11-26' }, b.draft.source_refs[1]];
      return withBasis ? { ...b, marketBasis: 'KR' } : b; };
    const ids = ['aaaaaaaa-2222-4222-8222-000000000001', 'aaaaaaaa-2222-4222-8222-000000000002'];
    ids.forEach((id, i) => { const s = snap(id, i === 0);
      db.prepare("INSERT INTO draft_exports(issue_id,version,state,payload,created_at,expires_at) VALUES (?,1,'READY',?,?,?)").run(id, JSON.stringify(s), NOW, NOW + day);
      enqueueSubmit(db, s, NOW, NOW + day, true, x => toIntakePayload(x, { overseas: false })); }); // queued while the switch was off
    assert.equal(db.prepare("SELECT count(*) n FROM deliveries WHERE json_extract(result,'$.hold')='SOURCE_MARKET_UNKNOWN'").get().n, 2, 'held while the switch is off');
    assert.equal(releaseOverseasHolds(db, NOW, false), 0);
    db.prepare("DELETE FROM delivery_meta WHERE key='overseas_release_done'").run();
    assert.equal(releaseOverseasHolds(db, NOW + 1, true, s => toIntakePayload(s, { overseas: true })), 1);
    assert.equal(db.prepare('SELECT state FROM deliveries WHERE ai_issue_id=?').get(ids[0]).state, 'PENDING');
    assert.equal(db.prepare('SELECT state FROM deliveries WHERE ai_issue_id=?').get(ids[1]).state, 'FAILED', 'stage A snapshot needs re-verification');
    assert.equal(releaseOverseasHolds(db, NOW + 2, true, s => toIntakePayload(s, { overseas: true })), 0, 'once');
  } finally { store.close(); }
});

test('config: tickers are validated even without the other overseas fields', async () => {
  const { validateConfig, VERSION } = await import('../workers/ai-processing/runtime/contracts.mjs');
  const grant = { host: 'ir.x.com', id: 'g', version: 'v', name: 'X', status: 'ENABLED', kind: 'OFFICIAL', basis: 'EXPLICIT_INTERNAL_REVIEW', publicationAuthorized: false,
    evidence: ['t'], expiresAt: null, revokedAt: null, retentionDays: 7, provenanceVerified: true, originGroupId: null, newsroomId: null, ownerGroupId: null };
  const cfg = sources => ({ version: VERSION, mode: 'BACKLOG_ONLY', readOriginals: true, callModels: false, maxDailyCalls: 1, catalog: { version: 'c', sectors: [], entities: [] },
    models: { triage: 'a', draft: 'b', verify: 'c' }, excludedDomains: [], excludedUrls: [], sources });
  assert.throws(() => validateConfig(cfg([{ ...grant, tickers: ['bad!'] }])));
  assert.doesNotThrow(() => validateConfig(cfg([{ ...grant, feeds: ['/rss.xml'], issuerId: 'us-x', country: 'US', tickers: ['AMD', 'BF.B'] }])));
});

test('a draft without impacts never verifies overseas-only facts that are not anchors themselves', () => {
  const s = new BacklogStore(':memory:');
  try {
    const snap = exportWith(s, { facts: [fact('f-ov', ['d-ov']), fact('f-kr', ['d-kr'])], impacts: [] });
    assert.deepEqual(snap.facts.map(f => f.koreaPathVerified), [false, true]);
  } finally { s.close(); }
});

test('a cited document with no source rows counts as overseas (fail closed)', () => {
  const s = new BacklogStore(':memory:');
  try {
    s.db.prepare("INSERT INTO documents(id,title,body,published_at,expires_at) VALUES ('d-none','t','b',NULL,?)").run(kst('2026-12-01', '10:00'));
    const snap = exportWith(s, { facts: [fact('f-none', ['d-none']), fact('f-ov', ['d-ov'])], impacts: [{ ...base().draft.impacts[1], factIds: ['f-none', 'f-ov'] }] });
    assert.deepEqual(snap.facts.map(f => f.koreaPathVerified), [false, false]);
  } finally { s.close(); }
});

test('rev 5: an overseas issuer\'s announcement is a Korea path to the sectors the catalog sheet links it to', async () => {
  const { buildIssuerSectors, issuerSectors } = await import('../workers/ai-processing/runtime/sector-links.mjs');
  const members = JSON.parse(readFileSync(new URL('../data/us-sector-members.json', import.meta.url), 'utf8'));
  const linked = members.sectors.find(s => s.tickers.includes('AMD')).sectorId, unlinked = members.sectors.find(s => !s.tickers.includes('AMD')).sectorId;
  assert.ok(issuerSectors().get('us-amd')?.has(linked));
  const run = sectorId => { const s = new BacklogStore(':memory:'); try {
    return exportWith(s, { facts: [fact('f-ov', ['d-ov'])], impacts: [{ ...base().draft.impacts[1], sectorId, factIds: ['f-ov'] }] }); } finally { s.close(); } };
  assert.deepEqual(run(linked).facts.map(f => f.koreaPathVerified), [true], 'AMD → its linked Korean sector, no domestic fact needed');
  assert.deepEqual(run(unlinked).facts.map(f => f.koreaPathVerified), [false], 'AMD → a sector the sheet does not link: held');
  // Mixed: one linked impact and one unlinked impact without a domestic anchor still holds the draft.
  const s = new BacklogStore(':memory:');
  try {
    const snap = exportWith(s, { facts: [fact('f-ov', ['d-ov'])], impacts: [{ ...base().draft.impacts[1], sectorId: linked, factIds: ['f-ov'] }, { ...base().draft.impacts[0], sectorId: unlinked, factIds: ['f-ov'] }] });
    assert.deepEqual(snap.facts.map(f => f.koreaPathVerified), [false]);
  } finally { s.close(); }
  // A sheet whose bytes do not match the pinned hash gives no links (fail closed).
  assert.equal(buildIssuerSectors(JSON.stringify(members) + ' ', [{ issuerId: 'us-amd', country: 'US', tickers: ['AMD'] }]).size, 0);
});

test('rev 5 per fact: an overseas fact outside every impact stays unverified even when the impacts have paths', () => {
  const members = JSON.parse(readFileSync(new URL('../data/us-sector-members.json', import.meta.url), 'utf8'));
  const linked = members.sectors.find(s => s.tickers.includes('AMD')).sectorId;
  const s = new BacklogStore(':memory:');
  try {
    // Two AMD facts: one cited by the linked impact, one used only in key issues (no impact cites it).
    const snap = exportWith(s, { facts: [fact('f-ov', ['d-ov']), { ...fact('f-ov2', ['d-ov']), predicate: 'q' }], impacts: [{ ...base().draft.impacts[1], sectorId: linked, factIds: ['f-ov'] }] });
    assert.deepEqual(snap.facts.map(f => f.koreaPathVerified), [true, false]);
  } finally { s.close(); }
  const s2 = new BacklogStore(':memory:');
  try {
    // A domestic anchor elsewhere does not vouch for an overseas fact that no impact with a path cites.
    const snap = exportWith(s2, { facts: [fact('f-kr', ['d-kr']), fact('f-ov', ['d-ov'])], impacts: [{ ...base().draft.impacts[1], factIds: ['f-kr'] }] });
    assert.deepEqual(snap.facts.map(f => f.koreaPathVerified), [true, false]);
  } finally { s2.close(); }
});
