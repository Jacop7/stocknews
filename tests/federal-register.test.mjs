// Federal Register documents (docs/federal-register-plan.md): full-text grants, document selection, the hourly API scan
// with its politeness, document parsing, pipeline dating, Korea path, ranking, publishing and the CLOUD19 generator.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BacklogStore } from '../workers/ai-processing/runtime/store.mjs';
import { createFederalRegister, selectDocuments, apiUrl, frPlan, FR_EVERY } from '../workers/ai-processing/runtime/federal-register.mjs';
import { isQuarantined } from '../workers/ai-processing/runtime/overseas-feeds.mjs';
import { sourceGrant, validateConfig, VERSION } from '../workers/ai-processing/runtime/contracts.mjs';
import { parseFrDocument, FR_CUT_MARK } from '../workers/ai-processing/runtime/original.mjs';
import { policyLinked } from '../workers/ai-processing/runtime/sector-links.mjs';
import { institutionOf } from '../workers/ai-processing/runtime/ranking.mjs';
import { toIntakePayload } from '../workers/ai-processing/runtime/publish-map.mjs';
import { base } from './fixtures/ai-snapshot.mjs';

const read = p => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const NOW = Date.parse('2026-11-30T03:00:00Z'), HOUR = 3600_000;
const frGrant = (extra = {}) => ({ host: 'www.federalregister.gov', id: 'federal-register', version: 'v', name: 'Federal Register', status: 'ENABLED', kind: 'OFFICIAL',
  basis: 'EXPLICIT_INTERNAL_REVIEW', publicationAuthorized: false, evidence: ['test'], expiresAt: null, revokedAt: null, retentionDays: 7, provenanceVerified: true,
  originGroupId: null, newsroomId: null, ownerGroupId: null, federalRegister: true, ...extra });
const config = (sources = [frGrant()]) => ({ readOriginals: true, excludedDomains: [], excludedUrls: [], sources });
const DOC = 'https://www.federalregister.gov/documents/full_text/html/2026/11/25/2026-23999.html';
const sectorId = name => JSON.parse(read('data/us-sector-members.json')).sectors.find(s => s.name === name).sectorId;

test('grants: only a document\'s full text; the issuer is the Federal Register', () => {
  const g = sourceGrant(config(), DOC, NOW);
  assert.equal(g.issuerId, 'us-gov-federal-register'); assert.equal(g.fr, true); assert.equal(g.country, 'US'); assert.equal(g.federalRegister, undefined);
  for (const url of ['https://www.federalregister.gov/documents/2026/11/25/2026-23999/additions-to-the-entity-list', 'https://www.federalregister.gov/api/v1/documents.json',
    'https://www.federalregister.gov/documents/search?x=1', DOC + '?x=1', 'https://www.federalregister.gov/']) assert.equal(sourceGrant(config(), url, NOW), null, url);
  assert.ok(sourceGrant(config(), 'https://www.federalregister.gov/documents/full_text/html/2026/08/28/C1-2026-16628.html', NOW), 'a correction number');
  const full = { version: VERSION, mode: 'BACKLOG_ONLY', readOriginals: true, callModels: false, maxDailyCalls: 10, catalog: { version: 'c', sectors: [], entities: [] },
    models: { triage: 'a', draft: 'b', verify: 'c' }, excludedDomains: [], excludedUrls: [] };
  const check = sources => { try { validateConfig({ ...full, sources }); return 'ok'; } catch (e) { return e.message; } };
  assert.equal(check([frGrant()]), 'ok');
  assert.match(check([frGrant({ host: 'www.govinfo.gov' })]), /INVALID_FR_SOURCE/);
  assert.match(check([frGrant({ federalRegister: undefined })]), /INVALID_FR_SOURCE/);
});

const doc = (number, type, agencies, title, abstract = '', date = '2026-11-25') => ({ document_number: number, type, publication_date: date, title, abstract, agencies: agencies.map(slug => ({ slug })) });
test('selection: core rules always; other documents only when they name a policy of the table', () => {
  const picked = selectDocuments([
    doc('2026-23999', 'Rule', ['commerce-department', 'industry-and-security-bureau'], 'Addressing Remote Access to Advanced Semiconductors'),
    doc('2026-23758', 'Notice', ['commerce-department'], 'Agency Information Collection Activities; Comment Request'),
    doc('2026-23001', 'Notice', ['international-trade-commission'], 'Certain Steel Products', 'The Commission announces a review of the steel tariff ...'),
    doc('2026-23002', 'Notice', ['treasury-department'], 'Privacy Act System of Records'),
    doc('2026-23003', 'Presidential Document', ['executive-office-of-the-president'], 'Adjusting Imports of Copper'),
    doc('2026-24113', 'Presidential Document', ['executive-office-of-the-president'], 'National Adoption Month, 2026'),
    doc('bad', 'Rule', ['industry-and-security-bureau'], 'x'), doc('2026-23004', 'Rule', ['industry-and-security-bureau'], 'x', '', '2026/11/25')]);
  assert.deepEqual(picked.map(d => d.number), ['2026-23999', '2026-23001', '2026-23003']);
  assert.equal(picked[0].url, DOC);
  assert.equal(picked[0].publishedAt, Date.parse('2026-11-25T05:00:00Z'), 'November: Eastern standard time');
  const url = apiUrl(NOW);
  assert.match(url, /^https:\/\/www\.federalregister\.gov\/api\/v1\/documents\.json\?/);
  assert.ok(frPlan().agencies.every(a => url.includes(`conditions[agencies][]=${a}`)));
  assert.match(url, /conditions\[publication_date\]\[gte\]=2026-11-28/);
});

function site(pages) {
  const calls = [];
  const transport = async (url, limits) => {
    calls.push(url); assert.ok(limits.authorize());
    const page = typeof pages[url] === 'function' ? pages[url]() : pages[url];
    if (!page) return { status: 404, body: Buffer.alloc(0), contentType: 'text/html' };
    return { status: page.status ?? 200, contentType: page.type ?? 'application/json', body: Buffer.from(page.body ?? ''), retryAfter: page.retryAfter ?? null };
  };
  return { transport, calls };
}
const results = docs => JSON.stringify({ count: docs.length, results: docs });

test('scan: one API request an hour, each document queued once, robots search paths never requested', async () => {
  const store = new BacklogStore(':memory:');
  try {
    const clock = { t: NOW };
    const { transport, calls } = site({ 'https://www.federalregister.gov/robots.txt': { type: 'text/plain', body: 'User-agent: *\nDisallow: /documents/search\n' },
      [apiUrl(NOW)]: { body: results([doc('2026-23999', 'Rule', ['industry-and-security-bureau'], 'Additions to the Entity List')]) },
      [apiUrl(NOW + FR_EVERY)]: { body: results([doc('2026-23999', 'Rule', ['industry-and-security-bureau'], 'Additions to the Entity List')]) } });
    const fr = createFederalRegister({ transport, store, now: () => clock.t, sleep: async ms => { clock.t += ms; } });
    assert.equal(fr.due(config(), NOW), true);
    const out = await fr.scan(() => config());
    assert.equal(out.state, 'FOUND'); assert.deepEqual(out.links.map(l => l.url), [DOC]);
    assert.equal(fr.due(config(), clock.t + 60_000), false, 'next hour');
    clock.t = NOW + FR_EVERY;
    assert.equal((await fr.scan(() => config())).links.length, 0, 'queued once');
    assert.ok(!calls.some(u => /\/search/.test(u)));
    assert.equal(calls.filter(u => u.includes('/api/')).length, 2);
    assert.equal(fr.due({ ...config(), readOriginals: false }, NOW + 9 * HOUR), false);
  } finally { store.close(); }
});

test('scan: 429 backs off at least an hour with Retry-After in full; a redirect waits a day; 403 quarantines the host', async () => {
  const store = new BacklogStore(':memory:');
  try {
    let page = { status: 429, retryAfter: '7200' };
    const clock = { t: NOW };
    const { transport } = site({ 'https://www.federalregister.gov/robots.txt': { type: 'text/plain', body: '' }, [apiUrl(NOW)]: () => page });
    const fr = createFederalRegister({ transport, store, now: () => clock.t, sleep: async ms => { clock.t += ms; } });
    assert.equal((await fr.scan(() => config())).state, 'BACKOFF');
    assert.equal(fr.due(config(), NOW + HOUR + 60_000), false, 'Retry-After 2 h respected');
    clock.t = NOW; store.db.exec("DELETE FROM host_slots"); page = { status: 302 };
    assert.equal((await fr.scan(() => config())).state, 'REDIRECTED');
    assert.equal(fr.due(config(), NOW + 23 * HOUR), false);
    clock.t = NOW; store.db.exec("DELETE FROM host_slots"); page = { status: 403 };
    assert.equal((await fr.scan(() => config())).state, 'QUARANTINED');
    assert.ok(isQuarantined(store.db, 'www.federalregister.gov'));
    assert.equal(fr.due(config(), NOW + 99 * HOUR), false);
  } finally { store.close(); }
});

test('document text: whole full text with table rows; a long rule keeps its beginning, marked as cut', () => {
  const html = `<html><body><h6>Department of Commerce</h6><h1>SUMMARY:</h1><p>${'The Bureau of Industry and Security adds entities to the Entity List. '.repeat(3)}</p>
    <table><tr><td>China</td><td>Example Semiconductor Co.</td></tr></table></body></html>`;
  const out = parseFrDocument(html, DOC);
  assert.equal(out.state, 'ORIGINAL'); assert.ok(out.text.includes('Example Semiconductor Co.')); assert.equal(out.title, 'Federal Register 2026-23999');
  const long = parseFrDocument(`<html><body>${'<p>' + 'Section text of the interim final rule on advanced computing items. '.repeat(20) + '</p>'.repeat(1)}`.repeat(60) + '</body></html>', DOC);
  assert.equal(long.state, 'ORIGINAL'); assert.ok(long.text.length <= 40000 && long.text.endsWith(FR_CUT_MARK));
});

test('pipeline: a queued document is dated and titled from its API record and reaches triage', async () => {
  const { createBacklogProcessor } = await import('../workers/ai-processing/runtime/pipeline.mjs');
  const { createOriginalReader } = await import('../workers/ai-processing/runtime/original.mjs');
  const { config: fixtureConfig } = await import('./backlog-fixtures.mjs');
  const { ensureFrTables } = await import('../workers/ai-processing/runtime/federal-register.mjs');
  const store = new BacklogStore(':memory:');
  try {
    const settings = { ...fixtureConfig(), sources: [...fixtureConfig().sources, frGrant()] };
    ensureFrTables(store.db);
    const published = Date.parse('2026-11-25T05:00:00Z');
    store.db.prepare('INSERT INTO fr_seen VALUES (?,?,?,?,?)').run('2026-23999', DOC, 'Additions to the Entity List', published, NOW + 9 * 24 * HOUR);
    store.importLinks([{ sourceId: 'federal-register', url: DOC, title: 'Additions to the Entity List', publishedAt: published, lastSeen: NOW, expiresAt: NOW + 24 * HOUR }], NOW);
    const html = `<html><body><p>${'The Bureau of Industry and Security adds seven entities to the Entity List under Malaysia and Singapore. '.repeat(3)}</p></body></html>`;
    let clock = NOW, triaged = null;
    const readOriginal = createOriginalReader({ now: () => clock, transport: async target => target.endsWith('/robots.txt')
      ? { status: 200, contentType: 'text/plain', body: Buffer.from('User-agent: *\nDisallow: /documents/search\n') } : { status: 200, contentType: 'text/html', body: Buffer.from(html) } });
    const processor = createBacklogProcessor({ store, loadConfig: () => settings, now: () => clock, readOriginal, model: async (stage, input) => { triaged = { stage, input }; throw new Error('stop'); } });
    for (let i = 0; i < 4 && !triaged; i++) { await processor.step().catch(() => {}); clock += 10_000; }
    const saved = JSON.parse(store.db.prepare('SELECT payload FROM document_sources WHERE url=?').get(DOC).payload);
    assert.equal(saved.publishedAt, new Date(published).toISOString()); assert.equal(saved.issuerId, 'us-gov-federal-register');
    assert.equal(store.db.prepare('SELECT title FROM documents').get().title, 'Additions to the Entity List');
    assert.ok(triaged, 'the triage model was called');
  } finally { store.close(); }
});

test('Korea path, ranking and publishing for Federal Register documents', () => {
  assert.equal(policyLinked('us-gov-federal-register', 'BIS added seven entities to the entity list.', sectorId('메모리 양산')), true);
  assert.equal(policyLinked('us-gov-federal-register', 'A new privacy rule.', sectorId('메모리 양산')), false);
  assert.equal(institutionOf({ url: DOC }, { title: 'x' }, { catalog: { entities: [] }, sources: [frGrant()] }), 'issuer:us-gov-federal-register');
  const b = base();
  b.facts = b.facts.map(f => ({ ...f, sources: [{ url: DOC, role: 'PRIMARY' }], sourceUrls: [DOC] }));
  b.draft.source_refs = [{ docId: 'f1', url: DOC, name: 'Federal Register', role: 'PRIMARY', publishedAt: '2026-11-25' }];
  assert.equal(toIntakePayload({ ...b, marketBasis: 'FOREIGN_US' }, { overseas: true, fr: false }).hold, 'SOURCE_MARKET_UNKNOWN');
  const out = toIntakePayload({ ...b, marketBasis: 'FOREIGN_US' }, { overseas: true, fr: true });
  assert.ok(!out.hold, JSON.stringify(out)); assert.equal(out.payload.draft.source_market, 'US');
});

test('CLOUD19 generator: files match, CLOUD18 untouched, the host official before the report hosts', async () => {
  const { generate, FILES } = await import('../scripts/tools/fr-source-hosts.mjs');
  const out = generate();
  for (const [p, t] of FILES(out)) assert.equal(read(p), t, p);
  assert.ok(out.official.includes('www.federalregister.gov') && out.allowed.length === out.before.allowed.length + 1);
  const { generate: g18, FILES: f18 } = await import('../scripts/tools/sec-source-hosts.mjs');
  for (const [p, t] of f18(g18())) assert.equal(read(p), t, 'CLOUD18 bytes preserved: ' + p);
});

test('review fixes: excluded hosts make no scanner request, Eastern midnight follows DST, reader pauses and never follows the unblock redirect', async () => {
  const { frSource, easternMidnight } = await import('../workers/ai-processing/runtime/federal-register.mjs');
  const { secSource } = await import('../workers/ai-processing/runtime/sec-filings.mjs');
  assert.equal(frSource({ ...config(), excludedDomains: ['federalregister.gov'] }, NOW), null);
  const store = new BacklogStore(':memory:');
  try {
    const { transport, calls } = site({});
    const fr = createFederalRegister({ transport, store, now: () => NOW, sleep: async () => {} });
    assert.equal(fr.due({ ...config(), excludedDomains: ['federalregister.gov'] }, NOW), false);
    assert.equal(calls.length, 0);
  } finally { store.close(); }
  const sec = { host: 'www.sec.gov', kind: 'OFFICIAL', status: 'ENABLED', revokedAt: null, expiresAt: null, secFilers: [{ cik: '0000002488', issuerId: 'us-amd', name: 'AMD', tickers: ['AMD'] }] };
  assert.ok(secSource({ excludedDomains: [], sources: [sec] }, NOW));
  assert.equal(secSource({ excludedDomains: ['sec.gov'], sources: [sec] }, NOW), null);
  assert.equal(secSource({ excludedDomains: ['data.sec.gov'], sources: [sec] }, NOW), null);
  assert.equal(new Date(easternMidnight('2026-07-01')).toISOString(), '2026-07-01T04:00:00.000Z');
  assert.equal(new Date(easternMidnight('2026-11-25')).toISOString(), '2026-11-25T05:00:00.000Z');
  const { createOriginalReader } = await import('../workers/ai-processing/runtime/original.mjs');
  const { digest } = await import('../workers/ai-processing/runtime/contracts.mjs');
  const cfg = config(), robots = () => ({ body: 'User-agent: *\nDisallow: /documents/search\n', delay: 0, until: NOW + HOUR });
  const slots = new Map(), reserveHost = (h, at, d) => { slots.set(h, Math.max(slots.get(h) ?? 0, at + d)); return { allowed: true, nextAt: slots.get(h) }; };
  const r503 = await createOriginalReader({ now: () => NOW, loadRobots: robots, transport: async () => ({ status: 503, body: Buffer.alloc(0), contentType: 'text/html', retryAfter: null }) })
    ({ url: DOC, loadConfig: () => cfg, expectedConfig: digest(cfg), authorize: () => true, reserveHost });
  assert.equal(r503.reason, 'RATE_LIMIT'); assert.ok(slots.get('www.federalregister.gov') >= NOW + HOUR);
  const moved = await createOriginalReader({ now: () => NOW, loadRobots: robots, transport: async () => ({ status: 302, location: 'https://unblock.federalregister.gov/?x', body: Buffer.alloc(0) }) })
    ({ url: DOC, loadConfig: () => cfg, expectedConfig: digest(cfg), authorize: () => true, reserveHost: () => ({ allowed: true }) });
  assert.equal(moved.reason, 'REDIRECT_SOURCE_UNREGISTERED');
});
