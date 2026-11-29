// SEC EDGAR 8-K exhibits (docs/sec-edgar-plan.md): per-filer grants on www.sec.gov, the contact User-Agent, the
// submissions → filing index → EX-99 flow with its politeness, exhibit parsing, Korea path, ranking, publish mapping and
// the CLOUD18 generator. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BacklogStore } from '../workers/ai-processing/runtime/store.mjs';
import { createSecFilings, exhibitOf, secOffset, SEC_EVERY, SEC_BACKOFF } from '../workers/ai-processing/runtime/sec-filings.mjs';
import { isQuarantined } from '../workers/ai-processing/runtime/overseas-feeds.mjs';
import { sourceGrant, validateConfig, VERSION } from '../workers/ai-processing/runtime/contracts.mjs';
import { agentFor, setSecContact, parseSecExhibit, createOriginalTransport } from '../workers/ai-processing/runtime/original.mjs';
import { issuerSectors, sectorLinked } from '../workers/ai-processing/runtime/sector-links.mjs';
import { institutionOf } from '../workers/ai-processing/runtime/ranking.mjs';
import { toIntakePayload } from '../workers/ai-processing/runtime/publish-map.mjs';
import { base } from './fixtures/ai-snapshot.mjs';

const read = p => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const NOW = Date.parse('2026-11-30T03:00:00Z'), HOUR = 3600_000;
const filers = [{ cik: '0000002488', issuerId: 'us-amd', name: 'AMD', tickers: ['AMD'] }, { cik: '0000001800', issuerId: 'us-abbott-laboratories', name: 'Abbott', tickers: ['ABT'] }];
const secGrant = (extra = {}) => ({ host: 'www.sec.gov', id: 'sec-edgar', version: 'v', name: 'SEC EDGAR', status: 'ENABLED', kind: 'OFFICIAL', basis: 'EXPLICIT_INTERNAL_REVIEW',
  publicationAuthorized: false, evidence: ['test'], expiresAt: null, revokedAt: null, retentionDays: 7, provenanceVerified: true, originGroupId: null, newsroomId: null, ownerGroupId: null,
  secFilers: filers, ...extra });
const config = (sources = [secGrant()]) => ({ readOriginals: true, excludedDomains: [], excludedUrls: [], sources });
const EX = 'https://www.sec.gov/Archives/edgar/data/2488/000000248826000188/q32026991.htm';

test('grants: only filing documents of a listed filer, naming that filer; other sec.gov paths have none', () => {
  const g = sourceGrant(config(), EX, NOW);
  assert.equal(g.issuerId, 'us-amd'); assert.equal(g.country, 'US'); assert.equal(g.sec, true); assert.equal(g.secFilers, undefined);
  for (const url of ['https://www.sec.gov/Archives/edgar/data/9999/000000248826000188/x.htm', 'https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany',
    'https://www.sec.gov/', 'https://www.sec.gov/Archives/edgar/data/2488/000000248826000188/', 'https://www.sec.gov/Archives/edgar/data/2488/q.htm',
    EX + '?x=1', 'https://www.sec.gov/Archives/edgar/data/02488/000000248826000188/q.htm']) assert.equal(sourceGrant(config(), url, NOW), null, url);
  const full = { version: VERSION, mode: 'BACKLOG_ONLY', readOriginals: true, callModels: false, maxDailyCalls: 10, catalog: { version: 'c', sectors: [], entities: [] },
    models: { triage: 'a', draft: 'b', verify: 'c' }, excludedDomains: [], excludedUrls: [] };
  const check = sources => { try { validateConfig({ ...full, sources }); return 'ok'; } catch (e) { return e.message; } };
  assert.equal(check([secGrant()]), 'ok');
  assert.match(check([secGrant({ host: 'ir.amd.com' })]), /INVALID_SEC_SOURCE/);
  assert.match(check([secGrant({ feeds: ['/rss.xml'] })]), /^INVALID_/);
  assert.match(check([secGrant({ secFilers: undefined })]), /INVALID_SEC/);
  assert.match(check([secGrant({ secFilers: [{ ...filers[0], cik: '2488' }] })]), /INVALID_SEC_FILER/);
  assert.match(check([secGrant({ secFilers: [filers[0], { ...filers[1], cik: filers[0].cik }] })]), /DUPLICATE_SEC_FILER/);
});

test('the contact User-Agent: SEC hosts only, never without the configured address', async () => {
  setSecContact('');
  assert.throws(() => agentFor(EX), /SEC_CONTACT_REQUIRED/);
  assert.equal(agentFor('https://ir.amd.com/x'), 'JudojuNews-OriginalReview/1.0');
  let sent = null;
  const transport = createOriginalTransport({ lookupHost: async () => [{ address: '8.8.8.8', family: 4 }], request: async (_u, o) => { sent = o.userAgent; return { status: 200 }; } });
  await assert.rejects(transport(EX, { signal: AbortSignal.timeout(1000), authorize: () => true }), /SEC_CONTACT_REQUIRED/);
  assert.equal(sent, null, 'no request without the address');
  assert.equal(setSecContact('not an email'), false);
  assert.equal(setSecContact('owner@example.org\n'), true);
  await transport('https://data.sec.gov/submissions/CIK0000002488.json', { signal: AbortSignal.timeout(1000), authorize: () => true });
  assert.equal(sent, 'JudojuNews/1.0 owner@example.org');
  await transport('https://ir.amd.com/x', { signal: AbortSignal.timeout(1000), authorize: () => true });
  assert.equal(sent, 'JudojuNews-OriginalReview/1.0', 'the address goes to SEC hosts only');
});

const indexHtml = (cik, acc, rows) => `<html><body><table class="tableFile">${rows.map(([type, file]) =>
  `<tr><td>1</td><td>d</td><td><a href="/Archives/edgar/data/${cik}/${acc.replace(/-/g, '')}/${file}">${file}</a></td><td>${type}</td><td>1</td></tr>`).join('')}</table></body></html>`;

test('filing index: EX-99.1 first, else another EX-99; links outside the filing are ignored', () => {
  const acc = '0000002488-26-000188';
  assert.equal(exhibitOf(indexHtml(2488, acc, [['8-K', 'amd.htm'], ['EX-99.2', 'slides.htm'], ['EX-99.1', 'q32026991.htm']]), '0000002488', acc), EX);
  assert.match(exhibitOf(indexHtml(2488, acc, [['EX-99.2', 'slides.htm']]), '0000002488', acc), /slides\.htm$/);
  assert.equal(exhibitOf(indexHtml(2488, acc, [['8-K', 'amd.htm'], ['EX-10.1', 'c.htm']]), '0000002488', acc), null);
  assert.equal(exhibitOf(indexHtml(9999, acc, [['EX-99.1', 'q.htm']]), '0000002488', acc), null, 'another filer\'s directory');
  assert.equal(exhibitOf(indexHtml(2488, acc, [['EX-99.1', 'q.pdf']]), '0000002488', acc), null);
});

test('exhibit text: whole document without tables, filer in the title', () => {
  const html = `<html><head><title>Document</title></head><body><p><b>AMD</b><span>Reports</span> Third Quarter Results</p>
    <p>${'Revenue was $13.4 billion and the data center segment grew strongly year over year. '.repeat(3)}</p><table><tr><td>1,234</td><td>5,678</td></tr></table></body></html>`;
  const out = parseSecExhibit(html, EX, 'AMD');
  assert.equal(out.state, 'ORIGINAL');
  assert.ok(out.text.includes('AMD Reports Third Quarter'), out.text);
  assert.ok(!out.text.includes('5,678'), 'tables dropped');
  assert.match(out.title, /^AMD SEC filing q32026991\.htm$/);
  assert.equal(parseSecExhibit('<html><body><p>short</p></body></html>', EX, 'AMD').reason, 'ARTICLE_BODY_NOT_IDENTIFIED');
});

async function withStore(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'sec-'));
  const store = new BacklogStore(join(dir, 'p.sqlite'));
  try { return await fn(store); } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
}
const submissions = rows => JSON.stringify({ filings: { recent: {
  accessionNumber: rows.map(r => r[0]), form: rows.map(r => r[1]), acceptanceDateTime: rows.map(r => new Date(r[2]).toISOString()), items: rows.map(r => r[3]) } } });
function sec(pages) {
  const calls = [];
  const transport = async (url, limits) => {
    calls.push(url); assert.ok(limits.authorize(), 'authorized ' + url);
    const page = typeof pages[url] === 'function' ? pages[url]() : pages[url];
    if (!page) return { status: 404, body: Buffer.alloc(0), contentType: 'application/xml' };
    return { status: page.status ?? 200, contentType: page.type ?? 'application/json', body: Buffer.from(page.body ?? ''), retryAfter: page.retryAfter ?? null };
  };
  return { transport, calls };
}
const SUB = 'https://data.sec.gov/submissions/CIK0000002488.json', IDX = 'https://www.sec.gov/Archives/edgar/data/2488/000000248826000188/0000002488-26-000188-index.htm';

test('a filer scan: listed 8-K items within the window, one index read per filing, the exhibit queued once', () => withStore(async store => {
  setSecContact('owner@example.org');
  const clock = { t: NOW };
  const { transport, calls } = sec({
    'https://www.sec.gov/robots.txt': { type: 'text/plain', body: 'User-agent: *\nDisallow: /cgi-bin\n' },
    [SUB]: { body: submissions([['0000002488-26-000188', '8-K', NOW - 2 * HOUR, '2.02,7.01,9.01'], ['0000002488-26-000190', '8-K', NOW - HOUR, '5.03,9.01'],
      ['0001193125-26-462340', '8-K/A', NOW - HOUR, '2.02'], ['0000002488-26-000150', '8-K', NOW - 5 * 24 * HOUR, '2.02'], ['0000002488-26-000191', '10-Q', NOW - HOUR, '']]) },
    [IDX]: { type: 'text/html', body: indexHtml(2488, '0000002488-26-000188', [['8-K', 'amd.htm'], ['EX-99.1', 'q32026991.htm']]) } });
  const s = createSecFilings({ transport, store, now: () => clock.t, sleep: async ms => { clock.t += ms; } });
  const out = await s.scan(filers[0], () => config());
  assert.equal(out.state, 'FOUND');
  assert.deepEqual(out.links.map(l => l.url), [EX]);
  assert.equal(out.links[0].sourceId, 'sec:0000002488');
  assert.ok(!calls.some(u => /cgi-bin|search/.test(u)));
  assert.deepEqual(calls.filter(u => u.includes('-index.htm')), [IDX], 'only the listed-item 8-K inside the 48 h first window');
  clock.t += SEC_EVERY;
  const again = await s.scan(filers[0], () => config());
  assert.equal(again.links.length, 0);
  assert.equal(calls.filter(u => u === IDX).length, 1, 'a filing index is read once');
  assert.equal(calls.filter(u => u.includes('000000248826000150')).length, 1, 'after a first scan the window is 7 days');
}));

test('429 pauses every SEC request (Retry-After in full, at least an hour); 403 quarantines www.sec.gov', () => withStore(async store => {
  setSecContact('owner@example.org');
  const clock = { t: NOW };
  let status = 429;
  const { transport } = sec({ 'https://www.sec.gov/robots.txt': { type: 'text/plain', body: '' }, [SUB]: () => ({ status, retryAfter: '7200' }) });
  const s = createSecFilings({ transport, store, now: () => clock.t, sleep: async ms => { clock.t += ms; } });
  assert.equal((await s.scan(filers[0], () => config())).state, 'BACKOFF');
  clock.t += 3 * 60_000;
  assert.equal(s.due(config(), clock.t), null, 'nothing starts while paused');
  assert.ok(store.reserveHost('data.sec.gov', clock.t, 0).allowed === false);
  clock.t += 2 * HOUR + 60_000;
  status = 403;
  assert.equal((await s.scan(filers[0], () => config())).state, 'QUARANTINED');
  assert.ok(isQuarantined(store.db, 'www.sec.gov'));
  assert.equal(s.due(config(), clock.t + SEC_EVERY * 2), null);
  assert.ok(SEC_BACKOFF >= HOUR);
}));

test('dispatch: nothing without the contact address, readOriginals or an enabled source; first due within two hours', () => withStore(async store => {
  const { transport } = sec({});
  const s = createSecFilings({ transport, store, now: () => NOW, sleep: async () => {} });
  setSecContact('');
  assert.equal(s.due(config(), NOW + SEC_EVERY), null);
  setSecContact('owner@example.org');
  assert.equal(s.due({ ...config(), readOriginals: false }, NOW + SEC_EVERY), null);
  assert.equal(s.due(config([secGrant({ status: 'DISABLED' })]), NOW + SEC_EVERY), null);
  assert.ok(secOffset('0000002488') < SEC_EVERY);
  assert.equal(s.due(config(), NOW), null, 'first sighting: due after its offset');
  assert.ok(s.due(config(), NOW + SEC_EVERY));
  assert.equal(s.status(config(), NOW).enabled, 2);
}));

test('Korea path, ranking and publishing for SEC filers', () => {
  const real = JSON.parse(read('data/sec-filers.json'));
  const members = JSON.parse(read('data/us-sector-members.json'));
  const onlySec = real.filers.find(f => !JSON.parse(read('data/overseas-issuers.json')).issuers.some(i => i.issuerId === f.issuerId) && members.sectors.some(s => s.tickers.includes(f.tickers[0])));
  const sector = members.sectors.find(s => s.tickers.includes(onlySec.tickers[0]));
  assert.ok(issuerSectors().get(onlySec.issuerId)?.has(sector.sectorId), 'a filer without its own feed links to its sheet sectors');
  assert.equal(sectorLinked(onlySec.issuerId, sector.sectorId), true);
  assert.equal(real.filers.length, new Set(real.filers.map(f => f.cik)).size);
  assert.equal(institutionOf({ url: EX }, { title: 'x' }, { catalog: { entities: [] }, sources: [secGrant()] }), 'issuer:us-amd');
  const b = base();
  b.facts = b.facts.map(f => ({ ...f, sources: [{ url: EX, role: 'PRIMARY' }], sourceUrls: [EX] }));
  b.draft.source_refs = [{ docId: 's1', url: EX, name: 'SEC EDGAR', role: 'PRIMARY', publishedAt: '2026-11-03' }];
  assert.equal(toIntakePayload({ ...b, marketBasis: 'FOREIGN_US' }, { overseas: true, sec: false }).hold, 'SOURCE_MARKET_UNKNOWN', 'held until CLOUD18');
  const out = toIntakePayload({ ...b, marketBasis: 'FOREIGN_US' }, { overseas: true, sec: true });
  assert.ok(!out.hold, JSON.stringify(out));
  assert.equal(out.payload.draft.source_market, 'US');
  assert.ok(out.payload.draft.sources.every(s => s.role === 'PRIMARY'));
});

test('CLOUD18 generator: files match, CLOUD17 untouched, www.sec.gov official before the report hosts', async () => {
  const { generate, FILES } = await import('../scripts/tools/sec-source-hosts.mjs');
  const out = generate();
  for (const [p, t] of FILES(out)) assert.equal(read(p), t, p);
  assert.ok(out.official.includes('www.sec.gov') && out.allowed.includes('www.sec.gov'));
  assert.equal(out.allowed.length, out.before.allowed.length + 1);
  const { generate: g17, FILES: f17 } = await import('../scripts/tools/gov-source-hosts.mjs');
  for (const [p, t] of f17(g17())) assert.equal(read(p), t, 'CLOUD17 bytes preserved: ' + p);
});

test('pipeline: a scanner-found exhibit is read with the contact agent, dated by its SEC acceptance and reaches triage', async () => {
  const { createBacklogProcessor } = await import('../workers/ai-processing/runtime/pipeline.mjs');
  const { createOriginalReader } = await import('../workers/ai-processing/runtime/original.mjs');
  const { config: fixtureConfig } = await import('./backlog-fixtures.mjs');
  setSecContact('owner@example.org');
  const store = new BacklogStore(':memory:');
  try {
    const settings = { ...fixtureConfig(), sources: [...fixtureConfig().sources, secGrant()] };
    const accepted = NOW - 2 * HOUR;
    (await import('../workers/ai-processing/runtime/sec-filings.mjs')).ensureSecTables(store.db);
    store.db.prepare('INSERT INTO sec_seen(accession,cik,exhibit,accepted_at,expires_at) VALUES (?,?,?,?,?)').run('0000002488-26-000188', '0000002488', EX, accepted, NOW + 9 * 24 * HOUR);
    store.importLinks([{ sourceId: 'sec:0000002488', url: EX, title: 'AMD 8-K', publishedAt: accepted, lastSeen: NOW, expiresAt: NOW + 24 * HOUR }], NOW);
    const html = `<html><body><p>AMD Reports Third Quarter Results</p><p>${'Revenue was $13.4 billion and the data center segment grew strongly year over year. '.repeat(3)}</p></body></html>`;
    const agents = [];
    const read = createOriginalReader({ now: () => clock, transport: async (target, limits) => { agents.push(agentFor(target)); assert.ok(limits.authorize());
      return target.endsWith('/robots.txt') ? { status: 200, contentType: 'text/plain', body: Buffer.from('User-agent: *\nDisallow: /cgi-bin\n') } : { status: 200, contentType: 'text/html', body: Buffer.from(html) }; } });
    let triaged = null, clock = NOW;
    const processor = createBacklogProcessor({ store, loadConfig: () => settings, now: () => clock, readOriginal: read,
      model: async (stage, input) => { triaged = { stage, input }; throw new Error('stop after triage input'); } });
    for (let i = 0; i < 4 && !triaged; i++) { await processor.step().catch(() => {}); clock += 10_000; }
    assert.ok(agents.every(a => a === 'JudojuNews/1.0 owner@example.org'));
    const doc = store.db.prepare('SELECT payload FROM document_sources WHERE url=?').get(EX);
    assert.ok(doc, 'the exhibit was saved');
    assert.equal(JSON.parse(doc.payload).publishedAt, new Date(accepted).toISOString());
    assert.equal(JSON.parse(doc.payload).issuerId, 'us-amd');
    const job = store.db.prepare('SELECT state FROM jobs').get();
    assert.notEqual(job.state, 'HOLD_DATE');
    assert.ok(triaged, 'the triage model was called');
  } finally { store.close(); }
});

test('review fixes: EX-99 order, SEC-wide pause from the reader and robots, the JudojuNews robots token, deploy removal', async () => {
  const acc = '0000002488-26-000188';
  assert.match(exhibitOf(indexHtml(2488, acc, [['EX-99.2', 'b.htm'], ['EX-99.3', 'c.htm']]), '0000002488', acc), /\/b\.htm$/, 'first EX-99.x in document order');
  setSecContact('owner@example.org');
  // The original reader: a 5xx on an exhibit pauses both SEC hosts for at least an hour.
  const slots = new Map(), reserveHost = (h, at, d, ext) => { const u = slots.get(h) ?? 0; if (!ext && u > at) return { allowed: false, nextAt: u }; slots.set(h, Math.max(u, at + d)); return { allowed: true, nextAt: slots.get(h) }; };
  const { createOriginalReader, robotsAgentFor } = await import('../workers/ai-processing/runtime/original.mjs');
  const { digest } = await import('../workers/ai-processing/runtime/contracts.mjs');
  const cfg = config();
  const rd = createOriginalReader({ now: () => NOW, loadRobots: () => ({ body: 'User-agent: *\nDisallow: /cgi-bin\n', delay: 0, until: NOW + HOUR }),
    transport: async () => ({ status: 503, body: Buffer.alloc(0), contentType: 'text/html', retryAfter: null }) });
  const r = await rd({ url: EX, loadConfig: () => cfg, expectedConfig: digest(cfg), authorize: () => true, reserveHost });
  assert.equal(r.reason, 'RATE_LIMIT');
  assert.ok(slots.get('data.sec.gov') >= NOW + HOUR && slots.get('www.sec.gov') >= NOW + HOUR);
  // A JudojuNews group in robots.txt applies to SEC requests.
  assert.equal(robotsAgentFor(EX), 'JudojuNews');
  const read2 = createOriginalReader({ now: () => NOW, loadRobots: () => ({ body: 'User-agent: JudojuNews\nDisallow: /Archives\n', delay: 0, until: NOW + HOUR }), transport: async () => { throw new Error('no request'); } });
  assert.equal((await read2({ url: EX, loadConfig: () => cfg, expectedConfig: digest(cfg), authorize: () => true, reserveHost: () => ({ allowed: true }) })).reason, 'ROBOTS_DENIED');
  // The scanner: robots.txt answering 429 pauses every SEC request too.
  await withStore(async store => {
    const { transport } = sec({ 'https://data.sec.gov/robots.txt': { status: 429, retryAfter: '10' } });
    const s = createSecFilings({ transport, store, now: () => NOW, sleep: async () => {} });
    await s.scan(filers[0], () => config());
    assert.equal(store.reserveHost('www.sec.gov', NOW + 30 * 60_000, 0).allowed, false);
  });
  // Deploy: no local contact file removes the live one.
  assert.match(read('scripts/ops/ai-processor.ps1'), /else rm -f "\$B\/secrets\/optional\/sec-contact\.key"; fi/);
  assert.match(read('scripts/tools/overseas/sec-filers.mjs'), /redirect: 'error'/);
});

test('6-K: a foreign issuer\'s EX-99.x, else its 6-K document; the reviewed table links it to Korean sectors', async () => {
  const acc = '0001046179-26-000800';
  const only6k = indexHtml(1046179, acc, [['6-K', 'statement.htm']]);
  assert.match(exhibitOf(only6k, '0001046179', acc, '6-K'), /statement\.htm$/);
  assert.equal(exhibitOf(only6k, '0001046179', acc, '8-K'), null, 'an 8-K never falls back to its cover document');
  assert.match(exhibitOf(indexHtml(1046179, acc, [['6-K', 'cover.htm'], ['EX-99.1', 'pr.htm']]), '0001046179', acc, '6-K'), /pr\.htm$/);
  const { buildForeignFilerSectors, FOREIGN_FILERS_SHA256 } = await import('../workers/ai-processing/runtime/sector-links.mjs');
  const text = read('data/sec-foreign-filers.json'), members = JSON.parse(read('data/us-sector-members.json'));
  const links = buildForeignFilerSectors(text, read('data/us-sector-members.json'));
  assert.equal(links.size, JSON.parse(text).filers.length, 'every sector name resolves');
  assert.ok(links.get('tw-tsmc').has(members.sectors.find(s => s.name === '파운드리').sectorId));
  assert.equal(buildForeignFilerSectors(text + ' ', read('data/us-sector-members.json')).size, 0, 'wrong hash → no links');
  assert.match(FOREIGN_FILERS_SHA256, /^[0-9a-f]{64}$/);
  const filers = JSON.parse(read('data/sec-filers.json')).filers;
  assert.ok(JSON.parse(text).filers.every(f => filers.some(x => x.issuerId === f.issuerId && x.foreign === true)), 'every table filer has its CIK');
  assert.ok(issuerSectors().get('nl-asml')?.size >= 1);
});

test('6-K scan: a foreign filer\'s 6-K is queued without items', () => withStore(async store => {
  setSecContact('owner@example.org');
  const tsmc = { cik: '0001046179', issuerId: 'tw-tsmc', name: 'TSMC', tickers: ['TSM'] }, clock = { t: NOW };
  const sub = 'https://data.sec.gov/submissions/CIK0001046179.json', idx = 'https://www.sec.gov/Archives/edgar/data/1046179/000104617926000800/0001046179-26-000800-index.htm';
  const { transport } = sec({ 'https://www.sec.gov/robots.txt': { type: 'text/plain', body: '' },
    [sub]: { body: submissions([['0001046179-26-000800', '6-K', NOW - HOUR, '']]) },
    [idx]: { type: 'text/html', body: indexHtml(1046179, '0001046179-26-000800', [['6-K', 'statement.htm']]) } });
  const s = createSecFilings({ transport, store, now: () => clock.t, sleep: async ms => { clock.t += ms; } });
  const out = await s.scan(tsmc, () => config([secGrant({ secFilers: [...filers, tsmc] })]));
  assert.deepEqual(out.links.map(l => l.title), ['TSMC 6-K']);
  assert.equal(sourceGrant(config([secGrant({ secFilers: [...filers, tsmc] })]), out.links[0].url, NOW).issuerId, 'tw-tsmc');
}));
