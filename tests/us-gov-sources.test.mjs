// US government sources (docs/us-government-sources-plan.md): policy → sector table, Korea path for government facts,
// publish mapping, article bodies of the Federal Reserve and WordPress sites, CLOUD17 generator.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { BacklogStore } from '../workers/ai-processing/runtime/store.mjs';
import { buildPolicyLinks, policyLinked, policyLinks, POLICY_SECTORS_SHA256 } from '../workers/ai-processing/runtime/sector-links.mjs';
import { toIntakePayload } from '../workers/ai-processing/runtime/publish-map.mjs';
import { parseOriginal } from '../workers/ai-processing/runtime/original.mjs';
import { base } from './fixtures/ai-snapshot.mjs';

const read = p => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const members = JSON.parse(read('data/us-sector-members.json'));
const sectorId = name => members.sectors.find(s => s.name === name).sectorId;
const day = 86400000, NOW = Date.parse('2026-11-30T10:00:00+09:00');

test('policy table: pinned, every sector resolves, no bare tariff term', () => {
  const text = read('data/policy-sectors.json');
  assert.equal(createHash('sha256').update(text).digest('hex'), POLICY_SECTORS_SHA256);
  const names = new Set(members.sectors.map(s => s.name));
  for (const p of JSON.parse(text).policies) {
    assert.ok(p.sectors.every(n => names.has(n)), p.id);
    assert.ok(!p.terms.some(t => ['관세', 'tariff', 'ira', '30d'].includes(t.replace(/\s+/g, '').toLowerCase())), p.id);
  }
  assert.equal(policyLinks().govIssuers.size, 5, 'four feeds and the Federal Register');
  assert.equal(buildPolicyLinks(text + ' ', read('data/us-sector-members.json'), read('data/us-gov-sources.json')).policies.length, 0, 'wrong hash → no table');
});

test('policy links: a government statement naming a policy reaches only that policy\'s sectors, and only for government issuers', () => {
  const s = '미국 상무부는 첨단 반도체 수출 통제를 강화하고 엔티티 리스트에 기업을 추가했다.';
  assert.equal(policyLinked('us-gov-white-house', s, sectorId('메모리 양산')), true);
  assert.equal(policyLinked('us-gov-white-house', s, sectorId('조선')), false, 'not a sector of that policy');
  assert.equal(policyLinked('us-amd', s, sectorId('메모리 양산')), false, 'a company is not a government issuer');
  assert.equal(policyLinked('us-gov-ustr', 'USTR은 새 관세를 발표했다.', sectorId('철강')), false, 'a bare tariff mention links nothing');
  assert.equal(policyLinked('us-gov-ustr', 'USTR은 철강 관세를 50%로 올린다고 밝혔다.', sectorId('철강')), true);
});

function exportGov(statement, sectorName) {
  const store = new BacklogStore(':memory:');
  try {
    const db = store.db;
    db.prepare("INSERT INTO documents(id,title,body,published_at,expires_at) VALUES ('d-gov','t','b',NULL,?)").run(NOW + day);
    db.prepare('INSERT INTO document_sources(doc_id,url,payload,expires_at) VALUES (?,?,?,?)').run('d-gov', 'https://ustr.gov/x', JSON.stringify({ kind: 'OFFICIAL', host: 'ustr.gov', country: 'US', issuerId: 'us-gov-ustr' }), NOW + day);
    const fact = { id: 'f-gov', subjectId: null, predicate: 'p', value: 'v', unit: '', period: '', statement, verificationClass: 'ORDINARY_FACT', refs: [{ docId: 'd-gov' }] };
    const draft = { ...base().draft, impacts: [{ ...base().draft.impacts[1], sectorId: sectorId(sectorName), factIds: ['f-gov'] }], source_refs: [{ docId: 'd-gov', url: 'https://ustr.gov/x', name: 'USTR', role: 'PRIMARY' }] };
    store.exportSnapshot('11111111-2222-4333-8444-555555555555', 1, 'story', draft, [fact], base().catalogRef, NOW, null);
    return JSON.parse(db.prepare('SELECT payload FROM draft_exports').get().payload);
  } finally { store.close(); }
}

test('Korea path: a government fact on its policy\'s sector is verified; on another sector it is held', () => {
  assert.equal(exportGov('USTR은 철강 관세를 50%로 올린다고 밝혔다.', '철강').facts[0].koreaPathVerified, true);
  assert.equal(exportGov('USTR은 철강 관세를 50%로 올린다고 밝혔다.', '조선').facts[0].koreaPathVerified, false);
  assert.equal(exportGov('USTR은 새로운 무역 협정 협상을 시작했다.', '철강').facts[0].koreaPathVerified, false);
});

test('publish map: a government host is an official US source', () => {
  const b = base(), url = 'https://ustr.gov/about-us/x', url2 = 'https://www.federalreserve.gov/newsevents/x.htm';
  b.facts = b.facts.map((f, i) => ({ ...f, sources: [{ url: i ? url2 : url, role: 'PRIMARY' }], sourceUrls: [i ? url2 : url] }));
  b.draft.source_refs = [{ docId: 'g1', url, name: 'USTR', role: 'PRIMARY', publishedAt: '2026-11-26' }, { docId: 'g2', url: url2, name: 'Fed', role: 'PRIMARY', publishedAt: '2026-11-26' }];
  const out = toIntakePayload({ ...b, marketBasis: 'FOREIGN_US' }, { overseas: true });
  assert.ok(!out.hold, JSON.stringify(out));
  assert.equal(out.payload.draft.source_market, 'US');
  assert.ok(out.payload.draft.sources.every(s => s.role === 'PRIMARY'));
});

test('article bodies: Federal Reserve div#article and WordPress .entry-content', () => {
  const body = '<p>' + 'The Board announced the final rule and its effective date for covered institutions. '.repeat(4) + '</p>';
  const fed = parseOriginal(`<html><head><meta property="og:title" content="Fed release"></head><body><nav>menu</nav><div id="article">${body}</div></body></html>`, 'https://www.federalreserve.gov/a.htm');
  assert.equal(fed.state, 'ORIGINAL'); assert.ok(fed.text.includes('final rule'));
  const wp = parseOriginal(`<html><head><title>x</title></head><body><h1>Order</h1><div class="entry-content wp-block-post-content">${body}</div></body></html>`, 'https://www.whitehouse.gov/a/');
  assert.equal(wp.state, 'ORIGINAL');
});

test('CLOUD17 generator: files match, CLOUD16 untouched, government hosts official', async () => {
  const { generate, FILES } = await import('../scripts/tools/gov-source-hosts.mjs');
  const out = generate();
  for (const [p, t] of FILES(out)) assert.equal(read(p), t, p);
  assert.ok(out.govHosts.every(h => out.official.includes(h) && out.allowed.includes(h)));
  assert.equal(out.allowed.length, out.before.allowed.length + out.govHosts.length);
  const { generate: g16, FILES: f16 } = await import('../scripts/tools/overseas-source-hosts.mjs');
  for (const [p, t] of f16(g16())) assert.equal(read(p), t, 'CLOUD16 bytes preserved: ' + p);
});

test('Latin policy terms match whole words only (no NASA in NASDAQ, no port fee in airport fee, no arms sale in firearms sales)', () => {
  const gov = 'us-gov-white-house', space = sectorId('우주 · 위성'), ship = sectorId('해운'), defense = sectorId('방산'), battery = sectorId('전기차 배터리');
  assert.equal(policyLinked(gov, 'Shares on NASDAQ rose after the order.', space), false);
  assert.equal(policyLinked(gov, 'NASA will fund new launches.', space), true);
  assert.equal(policyLinked(gov, 'An airport fee applies to flights.', ship), false);
  assert.equal(policyLinked(gov, 'USTR proposed a port fee on Chinese-built vessels.', ship), true);
  assert.equal(policyLinked(gov, 'New rules for firearms sales.', defense), false);
  assert.equal(policyLinked(gov, 'The State Department approved an arms sale.', defense), true);
  assert.equal(policyLinked(gov, 'Exports of rare-earth magnets are restricted.', battery), true, 'hyphen between words');
  assert.equal(policyLinked(gov, 'Two critical minerals were added.', battery), true, 'plural');
});

test('the deploy archive ships every data file the processor runtime reads', () => {
  const ps = read('scripts/ops/ai-processor.ps1').split(/\r?\n/), archive = ps.find(line => line.includes('git -C $repo archive'));
  assert.ok(archive);
  const runtime = ['contracts', 'company-feeds', 'overseas-feeds', 'pipeline', 'store', 'publish-map', 'delivery', 'sector-links', 'market-basis', 'service', 'evidence-match', 'ranking', 'kis', 'gnews', 'finlight', 'foreign', 'reports', 'movers', 'sec-filings', 'federal-register', 'news-facts']
    .map(name => { try { return read(`workers/ai-processing/runtime/${name}.mjs`); } catch { return ''; } }).join('\n');
  const files = new Set([...runtime.matchAll(/data\/([a-z0-9-]+\.(?:json|tsv))/g)].map(m => m[1]));
  for (const m of runtime.matchAll(/read\('([a-z0-9-]+\.json)'\)/g)) files.add(m[1]);
  assert.ok(files.size >= 8, [...files].join(','));
  for (const file of files) assert.ok(archive.includes('data/' + file), 'missing from the deploy archive: data/' + file);
});

test('Latin terms need a separator between their words (rareearth, datacenterpower, autopartstariff do not match)', () => {
  const gov = 'us-gov-white-house';
  assert.equal(policyLinked(gov, 'New rareearth rules.', sectorId('전기차 배터리')), false);
  assert.equal(policyLinked(gov, 'A datacenterpower plan.', sectorId('전력')), false);
  assert.equal(policyLinked(gov, 'An autopartstariff note.', sectorId('전기차')), false);
  assert.equal(policyLinked(gov, 'Most-Favored-Nation tariff treatment for partners.', sectorId('바이오')), false, 'a trade MFN mention is not drug pricing');
});
