// Broker report hosts added 2026-11-30 (owner: 텔레그램 모든 증권사 주소 등록해줘; docs/report-plan.md §2): broker-owned
// hosts only, REPORTED Korean sources in the publish map, CLOUD21 (allowed only), and held Telegram links woken once
// their host has a REPORT grant.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BacklogStore } from '../workers/ai-processing/runtime/store.mjs';
import { validateConfig, day } from '../workers/ai-processing/runtime/contracts.mjs';
import { toIntakePayload } from '../workers/ai-processing/runtime/publish-map.mjs';
import { base } from './fixtures/ai-snapshot.mjs';
import { config, stamp } from './backlog-fixtures.mjs';

const read = p => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const extra = JSON.parse(read('data/report-hosts-extra.json')).hosts;

test('the added hosts are broker-owned (no relay or aggregator) and unique', () => {
  const hosts = extra.map(item => item.host);
  assert.equal(new Set(hosts).size, hosts.length);
  assert.ok(hosts.every(h => !/jayjoai/.test(h)));
  assert.ok(extra.every(item => /증권|투자/.test(item.name)));
  const first = JSON.parse(read('data/real-source-hosts.json')).reportHosts;
  assert.ok(hosts.every(h => !first.includes(h)), 'new hosts only');
});

test('publish map: an added broker host is a REPORTED Korean source', () => {
  const b = base(), url = 'https://www.eugenefn.com/common/files/amail/20261130_B10.pdf';
  b.draft.source_refs = [...b.draft.source_refs, { docId: 'r1', url, name: '유진투자증권 리서치', role: 'REPORTED', publishedAt: '2026-11-30' }];
  b.facts = b.facts.map((f, i) => i ? { ...f, sources: [{ url, role: 'REPORTED' }], sourceUrls: [url] } : f);
  const out = toIntakePayload({ ...b, marketBasis: 'KR' });
  assert.ok(!out.hold, JSON.stringify(out));
  assert.equal(out.payload.draft.sources.find(s => s.url === url).role, 'REPORTED');
  assert.equal(out.payload.draft.source_market, 'KR');
});

test('CLOUD21 generator: files match, CLOUD20 untouched, hosts allowed but never official', async () => {
  const { generate, FILES } = await import('../scripts/tools/report-extra-hosts.mjs');
  const out = generate();
  for (const [p, t] of FILES(out)) assert.equal(read(p), t, p);
  assert.ok(out.extraHosts.every(h => out.allowed.includes(h) && !out.official.includes(h)));
  assert.deepEqual(out.official, out.before.official);
  assert.equal(out.allowed.length, out.before.allowed.length + extra.length);
  const { generate: g20, FILES: f20 } = await import('../scripts/tools/news-source-hosts.mjs');
  for (const [p, t] of f20(g20())) assert.equal(read(p), t, 'CLOUD20 bytes preserved: ' + p);
});

test('a Telegram link held as a broker site wakes once its host has a REPORT grant; other held links stay', () => {
  const store = new BacklogStore(':memory:');
  try {
    const grant = host => ({ host, id: 'r-' + host, version: 'v', name: '유진투자증권 리서치', status: 'ENABLED', kind: 'REPORT', basis: 'EXPLICIT_INTERNAL_REVIEW',
      publicationAuthorized: false, evidence: ['test'], expiresAt: null, revokedAt: null, retentionDays: 7, provenanceVerified: true, originGroupId: null, newsroomId: null, ownerGroupId: null });
    const tg = 'https://www.eugenefn.com/common/files/amail/a.pdf', web = 'https://www.eugenefn.com/common/files/amail/b.pdf';
    store.importLinks([{ url: tg, sourceId: 'telegram', via: 'TELEGRAM', lastSeen: stamp, expiresAt: stamp + 7 * day }, { url: web, sourceId: 'web', lastSeen: stamp, expiresAt: stamp + 7 * day }], stamp);
    for (const row of store.db.prepare('SELECT id FROM jobs').all()) {
      store.db.prepare("UPDATE jobs SET state='HOLD_ORIGINAL' WHERE id=?").run(row.id);
      store.db.prepare("INSERT INTO events(job_id,state,reason,observed_at) VALUES (?,'HOLD_ORIGINAL','BROKER_SITE_NOT_ACCESSED',?)").run(row.id, stamp);
    }
    store.maintain(validateConfig({ ...config(), sources: [...config().sources, grant('www.eugenefn.com')] }), stamp + 1000);
    const state = u => store.db.prepare('SELECT state FROM jobs WHERE url=?').get(u).state;
    assert.equal(state(tg), 'FETCH');
    assert.equal(state(web), 'HOLD_ORIGINAL', 'a link not from Telegram stays held');
  } finally { store.close(); }
});

test('every added host is granted by the enable script: new ones under the 2026-11-30 version, m.nhsec.com under its 2026-11-29 approval', () => {
  const script = read('scripts/ops/enable-report-sources.mjs');
  const legacy = [...script.matchAll(/\['([a-z0-9.-]+)', '[^']+', (?:true|false)\]/g)].map(m => m[1]);
  for (const item of extra) assert.ok(legacy.includes(item.host) || /telegram-report-20261130/.test(script), item.host);
  assert.ok(legacy.includes('m.nhsec.com'));
  assert.ok(extra.filter(item => !legacy.includes(item.host)).length === extra.length - 1, 'only m.nhsec.com was already approved');
});

test('a PDF sent as application/octet-stream is read as a PDF only when its bytes are a PDF', async () => {
  const { createOriginalReader } = await import('../workers/ai-processing/runtime/original.mjs');
  const { digest } = await import('../workers/ai-processing/runtime/contracts.mjs');
  const cfg = validateConfig({ ...config(), sources: [...config().sources, { host: 'www.heungkuksec.co.kr', id: 'r-hk', version: 'v', name: '흥국증권 리서치', status: 'ENABLED', kind: 'REPORT',
    basis: 'EXPLICIT_INTERNAL_REVIEW', publicationAuthorized: false, evidence: ['test'], expiresAt: null, revokedAt: null, retentionDays: 7, provenanceVerified: true, originGroupId: null, newsroomId: null, ownerGroupId: null }] });
  const url = 'https://www.heungkuksec.co.kr/download.do?type=Board&key=31729';
  const text = '흥국증권 리서치 보고서 본문입니다. '.repeat(10);
  const read = body => createOriginalReader({ now: () => stamp, loadRobots: () => ({ body: '', delay: 0, until: stamp + day }),
    extractPdf: async () => ({ text, title: 't', pages: 1, creationDate: '' }),
    transport: async () => ({ status: 200, contentType: 'application/octet-stream', body }) })
    ({ url, report: true, loadConfig: () => cfg, expectedConfig: digest(cfg), authorize: () => true, reserveHost: () => ({ allowed: true }) });
  assert.equal((await read(Buffer.from('%PDF-1.7 ...'))).state, 'ORIGINAL');
  assert.equal((await read(Buffer.from('PK\u0003\u0004 zip'))).reason, 'UNSUPPORTED_ORIGINAL_TYPE');
});
