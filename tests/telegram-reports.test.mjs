// Telegram broker reports (docs/report-plan.md rev 5): text rules, company/date truth tables, the read path, the mover-day
// gate and one-time requeue, the REPORT model budget, the delivery fence, wording checks and the PDF queue.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BacklogStore, REPORT_DAILY_CALLS } from '../workers/ai-processing/runtime/store.mjs';
import { createBacklogProcessor } from '../workers/ai-processing/runtime/pipeline.mjs';
import { validateConfig } from '../workers/ai-processing/runtime/contracts.mjs';
import { prose, reportTitle, reportDate, reportCompany } from '../workers/ai-processing/runtime/report-text.mjs';
import { recordMoverDays, gateReport, ensureReportTables, kstDay } from '../workers/ai-processing/runtime/reports.mjs';
import { assertReportWording } from '../workers/ai-processing/runtime/writer.mjs';
import { enqueueSubmit, deliver, releaseReportHolds, REPORT_DELIVERY_APPROVED } from '../workers/ai-processing/runtime/delivery.mjs';
import { createPdfQueue } from '../workers/ai-processing/runtime/pdf-queue.mjs';
import { config } from './backlog-fixtures.mjs';

const day = 86400000, NOW = Date.parse('2026-11-30T02:00:00Z'); // Monday 11:00 KST
const master = { companies: [{ companyId: 'c-cls', name: '클래시스', stockCode: '214150' }, { companyId: 'c-lotte', name: '롯데관광개발', stockCode: '032350' }, { companyId: 'c-hynix', name: 'SK하이닉스', stockCode: '000660' }] };
const names = master.companies.map(c => c.name).sort((a, b) => b.length - a.length);
const longProse = Array.from({ length: 6 }, (_, i) => '회사는 ' + (i + 1) + '번째 사업부에서 수출 확대로 매출이 크게 늘었다고 밝혔으며 하반기에도 신규 고객 확보가 이어질 것으로 판단한다.').join(' ');

test('prose keeps sentences and the cover rating; drops table rows, captions and everything after a disclaimer', () => {
  const raw = ['클래시스 (214150)', '투자의견 Buy, 목표주가 36,000원', '2026E 2027E 1,234 1,456 12.3 15.4', '그림 1: 매출 추이',
    longProse, 'Compliance Notice', '본 자료에 수록된 내용은 당사 리서치센터가 신뢰할 수 있는 자료를 바탕으로 작성한 것입니다.'].join('\n');
  const p = prose(raw);
  assert.ok(p.includes('목표주가 36,000원')); assert.ok(p.includes('신규 고객 확보'));
  assert.ok(!p.includes('2026E 2027E')); assert.ok(!p.includes('그림 1')); assert.ok(!p.includes('신뢰할 수 있는 자료'));
});

test('company truth table on the cover zone, and the date basis', () => {
  const t = cover => reportCompany(cover + '\n' + longProse, master, names);
  assert.equal(t('클래시스 (214150) 기업분석').company?.companyId, 'c-cls', 'name and code agree');
  assert.equal(t('( 214150) 실적 리뷰').company?.companyId, 'c-cls', 'code only, with a split space');
  assert.equal(t('클래시스 직판 전략').company?.companyId, 'c-cls', 'name only');
  assert.equal(t('클래시스 클래시스 (214150)').state, 'OK', 'same company repeated');
  assert.equal(t('클래시스 vs 미지의회사').state, 'OK', 'one known company and an unknown name');
  assert.equal(t('클래시스와 롯데관광개발 비교').state, 'AMBIGUOUS');
  assert.equal(t('롯데관광개발 (214150)').state, 'AMBIGUOUS', 'name and code disagree');
  assert.equal(t('[조선] 좋은 배는 풍랑일 때 드러난다').state, 'UNKNOWN');
  assert.equal(t('매출 123456억원 증가').state, 'UNKNOWN', 'a bare six-digit number is not a code');
  const seen = Date.parse('2026-11-29T00:00:00Z');
  assert.equal(reportDate('2026.1 1.2 6 기업분석', '', seen).basis, 'VISIBLE_REPORT_DATE');
  assert.equal(reportDate('날짜 없음', 'D:20261127090000', seen).basis, 'PDF_METADATA');
  assert.equal(reportDate('2025.01.01', 'D:20250101', seen).basis, 'TELEGRAM_FIRST_SEEN', 'out of range dates are not used');
  assert.equal(reportTitle('표지\n롯데관광개발 (032350) 3분기는 아쉬웠지만\n', ''), '롯데관광개발 (032350) 3분기는 아쉬웠지만');
});

function setup(t, { telegram = true, firstSeen = NOW - 3600_000, cover = '클래시스 (214150) 어느 새부터 직판은', grant = true } = {}) {
  const store = new BacklogStore(':memory:'); t.after(() => store.close());
  const s = config(); s.newsAsSignalOnly = true; const settings = validateConfig(s);
  if (grant) settings.sources.push({ ...settings.sources[0], host: 'download.nhqv.com', id: 'nh', kind: 'REPORT', name: 'NH투자증권 리서치', status: 'ENABLED', provenanceVerified: true });
  const reads = [];
  const processor = createBacklogProcessor({ store, loadConfig: () => settings, now: () => NOW, reports: { master, names },
    model: async () => { throw new Error('no model'); }, resolveLink: async () => { throw new Error('no'); },
    readOriginal: async request => { reads.push(request);
      return { state: 'ORIGINAL', url: request.url, title: 'x', text: cover + '\n투자의견 Buy, 목표주가 36,000원\n' + longProse, publishedAt: null, pdf: { title: '', creationDate: '', pages: 7 }, bodyHash: 'h' }; } });
  store.importLinks([{ url: 'https://download.nhqv.com/r/1.pdf', sourceId: 'tg-nh', lastSeen: firstSeen, expiresAt: NOW + 7 * day, ...(telegram ? { via: 'TELEGRAM' } : {}) }], NOW);
  if (!telegram) store.db.prepare('UPDATE jobs SET payload=json_remove(payload,\'$.telegramFirstSeen\')').run();
  return { store, processor, reads };
}
const jobState = s => s.db.prepare('SELECT state FROM jobs').get().state;

test('a Telegram report link is read (three redirects at most) and held when its company did not move today', async t => {
  const { store, processor, reads } = setup(t);
  await processor.step();
  assert.equal(reads.length, 1); assert.equal(reads[0].maxRedirects, 3);
  assert.equal(jobState(store), 'HOLD_REPORT_NO_MOVE');
  const payload = JSON.parse(store.db.prepare('SELECT payload FROM jobs').get().payload);
  assert.equal(payload.report.companyId, 'c-cls'); assert.equal(payload.report.issuer, 'NH투자증권 리서치'); assert.equal(payload.report.provenanceVerified, true);
  assert.equal(store.db.prepare("SELECT kind FROM news_signals WHERE url='https://download.nhqv.com/r/1.pdf'").get().kind, 'REPORT');
  // The company moves later the same day: the report goes to analysis once; a repeated round changes nothing.
  const view = { mode: 'KR', source: 'KIS', finishedAt: NOW + 600_000, movers: [{ companyId: 'c-cls', name: '클래시스', stockCode: '214150', pct: 6.1 }] };
  assert.deepEqual(recordMoverDays(store.db, view, NOW + 600_000), { movers: 1, requeued: 1 });
  assert.equal(jobState(store), 'TRIAGE');
  store.db.prepare("UPDATE jobs SET state='HOLD_REPORT_NO_MOVE'").run();
  assert.deepEqual(recordMoverDays(store.db, view, NOW + 900_000), { movers: 0, requeued: 0 });
  assert.equal(jobState(store), 'HOLD_REPORT_NO_MOVE', 'never twice');
  assert.ok(!JSON.stringify(store.db.prepare('SELECT * FROM mover_days').all()).includes('6.1'), 'no change stored');
});

test('a mover first, the report later: analysis at once; other days, non-OK views and unknown companies do not', async t => {
  const a = setup(t);
  recordMoverDays(a.store.db, { mode: 'KR', source: 'KIS', finishedAt: NOW - 600_000, movers: [{ companyId: 'c-cls', name: '클래시스', stockCode: '214150', pct: -7 }] }, NOW - 600_000);
  await a.processor.step(); assert.equal(jobState(a.store), 'TRIAGE');
  const b = setup(t, { firstSeen: NOW - day }); // the report is from yesterday (KST)
  recordMoverDays(b.store.db, { mode: 'KR', source: 'KIS', finishedAt: NOW - 600_000, movers: [{ companyId: 'c-cls', name: '클래시스', stockCode: '214150', pct: 8 }] }, NOW - 600_000);
  await b.processor.step(); assert.equal(jobState(b.store), 'HOLD_REPORT_NO_MOVE', 'yesterday\'s report is not today\'s');
  assert.deepEqual(recordMoverDays(b.store.db, { mode: 'US', source: 'KIS_US', finishedAt: NOW, movers: [] }, NOW), { movers: 0, requeued: 0 }, 'only KR views');
  const c = setup(t, { cover: '[조선] 좋은 배는 풍랑일 때 드러난다' }); await c.processor.step(); assert.equal(jobState(c.store), 'HOLD_REPORT_COMPANY_UNKNOWN');
  const d = setup(t, { cover: '클래시스와 롯데관광개발 비교' }); await d.processor.step(); assert.equal(jobState(d.store), 'HOLD_REPORT_COMPANY_AMBIGUOUS');
});

test('not read: links not from Telegram, links without a first sighting, hosts without a REPORT grant', async t => {
  const web = setup(t, { telegram: false }); const r = await web.processor.step();
  assert.equal(web.reads.length, 0); assert.equal(r.reason, 'BROKER_SITE_NOT_ACCESSED');
  const legacy = setup(t); legacy.store.db.prepare("UPDATE jobs SET payload=json_remove(payload,'$.telegramFirstSeen')").run();
  await legacy.processor.step(); assert.equal(legacy.reads.length, 0); assert.equal(jobState(legacy.store), 'HOLD_ORIGINAL', 'kept as an unread report signal');
  const nogrant = setup(t, { grant: false }); await nogrant.processor.step(); assert.equal(nogrant.reads.length, 0);
});

test('model runs over a report document are REPORT runs, held to 30 a KST day inside the 150', t => {
  const store = new BacklogStore(':memory:'); t.after(() => store.close());
  store.db.prepare("INSERT INTO documents(id,title,body,published_at,expires_at,body_expires_at) VALUES ('d1','t','b',NULL,?,?)").run(NOW + day, NOW + day);
  store.db.prepare("INSERT INTO document_sources VALUES ('d1','https://download.nhqv.com/r/1.pdf',?,?)").run(JSON.stringify({ kind: 'REPORT' }), NOW + day);
  for (let i = 0; i < REPORT_DAILY_CALLS; i++) assert.equal(store.beginRun('k' + i, 'd1:s' + i, 'triage', 'm', 150, NOW, NOW + day, ['d1']).state, 'DISPATCH_ONCE');
  assert.equal(store.beginRun('k-over', 'd1:over', 'triage', 'm', 150, NOW, NOW + day, ['d1']).reason, 'MODEL_REPORT_BUDGET');
  assert.equal(store.beginRun('g1', 'other:triage', 'triage', 'm', 150, NOW, NOW + day, ['other']).state, 'DISPATCH_ONCE', 'general runs go on');
  assert.equal(store.db.prepare("SELECT count(*) n FROM runs WHERE budget_class='REPORT'").get().n, REPORT_DAILY_CALLS);
});

test('drafts over a report are never delivered before approval: held at enqueue, refused by the sender', async t => {
  assert.equal(REPORT_DELIVERY_APPROVED, false);
  const store = new BacklogStore(':memory:'); t.after(() => store.close());
  assert.equal(enqueueSubmit(store.db, { issueId: 'i1', version: 1, hasReport: true }, NOW), true);
  assert.equal(store.db.prepare('SELECT state,result FROM deliveries').get().state, 'FAILED');
  assert.match(store.db.prepare('SELECT result FROM deliveries').get().result, /REPORT_DELIVERY_NOT_APPROVED/);
  // A pending submission for a report export (queued by older code) is refused before any network call.
  store.db.prepare("INSERT INTO draft_exports(issue_id,version,state,payload,created_at,expires_at) VALUES ('i2',1,'READY',?,?,?)").run(JSON.stringify({ hasReport: true }), NOW, NOW + day);
  const request = JSON.stringify({ effectKey: 'e2', payload: {} });
  store.db.prepare(`INSERT INTO deliveries(target,operation,ai_issue_id,ai_version,effect_key,request,request_sha256,state,next_attempt_at,expires_at,created_at,updated_at,attempts)
    VALUES ('cloud','SUBMIT','i2',1,'e2',?,?,'PENDING',?,?,?,?,1)`).run(request, (await import('node:crypto')).createHash('sha256').update(request).digest('hex'), NOW, NOW + day, NOW, NOW);
  let calls = 0; await deliver(store.db, { submit: async () => { calls++; return { state: 'ACCEPTED' }; }, withdraw: async () => ({}) }, NOW, { submitDue: true });
  assert.equal(calls, 0);
});

test('report wording: causal, advice and unattributed ratings are rejected in any order; attributed opinions pass', () => {
  for (const bad of ['매수해야 한다.', '비중 확대가 유효하다.', '보고서 발표 후 주가가 급등했다.', '목표주가 상향이 상승을 이끌었다.',
    'NH투자증권은 보고서에서 목표주가 상향이 상승을 이끌었다고 볼 수 있다.', '목표주가는 36,000원이다.'])
    assert.throws(() => assertReportWording([bad]), /REPORT_WORDING/, bad);
  for (const ok of ['NH투자증권은 26일 보고서에서 비중 확대를 권고했다.', 'NH투자증권은 보고서에서 목표주가를 36,000원으로 낮췄다.', '주가는 이날 6% 올랐다.'])
    assert.doesNotThrow(() => assertReportWording([ok]), ok);
});

test('PDF queue: the extractor answer passes through; no answer within the limit is PDF_EXTRACT_LIMIT and leaves no file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pdfq-'));
  let clock = 0; const sleep = async ms => { clock += ms; };
  const quick = createPdfQueue({ dir, now: () => clock, sleep: async ms => {
    clock += ms; for (const f of readdirSync(join(dir, 'in'))) if (f.endsWith('.pdf')) writeFileSync(join(dir, 'out', f.slice(0, 32) + '.json'), JSON.stringify({ ok: true, text: '본문', title: 't', pages: 2 })); } });
  assert.deepEqual(await quick(Buffer.from('%PDF-1.4')), { text: '본문', title: 't', creationDate: '', pages: 2 });
  const slow = createPdfQueue({ dir, now: () => clock, sleep, waitMs: 1000 });
  assert.deepEqual(await slow(Buffer.from('%PDF-1.4')), { error: 'PDF_EXTRACT_LIMIT' });
  assert.deepEqual(readdirSync(join(dir, 'in')).filter(f => f.endsWith('.pdf')), [], 'input removed');
  const failing = createPdfQueue({ dir, now: () => clock, sleep: async ms => { clock += ms; for (const f of readdirSync(join(dir, 'in'))) if (f.endsWith('.pdf')) writeFileSync(join(dir, 'out', f.slice(0, 32) + '.json'), JSON.stringify({ ok: false, reason: 'PDF_TOO_LARGE' })); } });
  assert.deepEqual(await failing(Buffer.from('x')), { error: 'PDF_TOO_LARGE' });
  assert.equal(existsSync(join(dir, 'out')), true);
});

test('gateReport records once and never moves a job that is not in TRIAGE', t => {
  const store = new BacklogStore(':memory:'); t.after(() => store.close()); ensureReportTables(store.db);
  store.importLinks([{ url: 'https://msg.ls-sec.co.kr/a.pdf', sourceId: 'tg', lastSeen: NOW, expiresAt: NOW + day, via: 'TELEGRAM' }], NOW);
  const id = store.db.prepare('SELECT id FROM jobs').get().id; store.db.prepare("UPDATE jobs SET state='TRIAGE'").run();
  const company = { state: 'OK', company: master.companies[0] };
  assert.equal(gateReport(store.db, { jobId: id, company, reportDay: kstDay(NOW), today: kstDay(NOW), tooLittle: true, title: 't', url: 'https://msg.ls-sec.co.kr/a.pdf', now: NOW }), 'HOLD_REPORT_TEXT_TOO_LITTLE');
  assert.equal(store.db.prepare('SELECT count(*) n FROM report_docs').get().n, 1);
});

test('report reads: 8 MB / 20 s limits, a relay page that refreshes counts as a move, tables dropped from HTML', async () => {
  const { createOriginalReader, parseOriginal } = await import('../workers/ai-processing/runtime/original.mjs');
  const s = config(); s.newsAsSignalOnly = true; const settings = validateConfig(s);
  settings.sources.push({ ...settings.sources[0], host: 'r.jayjoai.com', id: 'rj', kind: 'REPORT', name: '제이조AI', status: 'ENABLED' },
    { ...settings.sources[0], host: 'money2.daishin.com', id: 'ds', kind: 'REPORT', name: '대신증권', status: 'ENABLED' });
  const { digest } = await import('../workers/ai-processing/runtime/contracts.mjs');
  const limits = []; let time = NOW;
  const read = createOriginalReader({ now: () => time, transport: async (target, l) => { limits.push([target, l.maxBytes, l.timeoutMs]);
    if (target.endsWith('/robots.txt')) return { status: 404, body: Buffer.alloc(0), contentType: 'text/plain' };
    return { status: 200, contentType: 'text/html', body: Buffer.from('<html><head><meta http-equiv="refresh" content="0; url=https://money2.daishin.com/r.pdf"></head></html>') }; } });
  const req = (url, redirects) => read({ url, redirects, maxRedirects: 3, report: true, loadConfig: () => settings, expectedConfig: digest(settings), authorize: () => true, reserveHost: () => ({ allowed: true, nextAt: time }) });
  await req('https://r.jayjoai.com/x', 0); time += 6000;
  const r = await req('https://r.jayjoai.com/x', 0);
  assert.deepEqual([r.state, r.url, r.redirects], ['DEFER', 'https://money2.daishin.com/r.pdf', 1]);
  assert.ok(limits.some(([t, bytes, ms]) => t === 'https://r.jayjoai.com/x' && bytes === 8 * 1024 * 1024 && ms === 20000));
  time += 6000; assert.equal((await req('https://r.jayjoai.com/x', 3)).reason, 'REDIRECT_LIMIT', 'a fourth move is refused');
  const html = '<html><body><article><h1>리포트</h1><p>' + '회사는 수출 확대로 매출이 늘었다고 밝혔다. '.repeat(8) + '</p><table><tr><td>표 안의 문장은 빠져야 한다고 본다.</td></tr></table></article></body></html>';
  const plain = parseOriginal(html, 'https://report.jayjoai.com/a'), report = parseOriginal(html, 'https://report.jayjoai.com/a', { report: true });
  assert.ok(String(plain.text ?? '').includes('표 안의'), 'other originals keep tables'); assert.ok(!String(report.text ?? '').includes('표 안의'));
});

test('only a REPORT grant opens the report path; an OFFICIAL grant on the host does not', async t => {
  const store = new BacklogStore(':memory:'); t.after(() => store.close());
  const s = config(); s.newsAsSignalOnly = true; const settings = validateConfig(s);
  settings.sources.push({ ...settings.sources[0], host: 'download.nhqv.com', id: 'nh', kind: 'OFFICIAL', name: 'NH', status: 'ENABLED' });
  const reads = [];
  const processor = createBacklogProcessor({ store, loadConfig: () => settings, now: () => NOW, reports: { master, names }, model: async () => { throw new Error('no'); },
    resolveLink: async () => { throw new Error('no'); }, readOriginal: async r => { reads.push(r); return { state: 'HOLD', reason: 'X' }; } });
  store.importLinks([{ url: 'https://download.nhqv.com/r/2.pdf', sourceId: 'tg', lastSeen: NOW - 1000, expiresAt: NOW + 7 * day, via: 'TELEGRAM' }], NOW);
  await processor.step();
  assert.equal(reads.length, 0);
  assert.equal(store.db.prepare('SELECT reason FROM events ORDER BY id DESC LIMIT 1').get().reason, 'REPORT_GRANT_REQUIRED');
  // Once the host has a REPORT grant, maintenance wakes the link.
  settings.sources.at(-1).kind = 'REPORT';
  store.maintain(settings, NOW + 1000);
  assert.equal(store.db.prepare('SELECT state FROM jobs').get().state, 'FETCH');
});

test('report attribution travels with the source; attributed target prices pass the hedging rules, our own do not', async t => {
  const { assertHedgedReport } = await import('../workers/ai-processing/runtime/writer.mjs');
  assert.doesNotThrow(() => assertHedgedReport(['NH투자증권은 26일 보고서에서 목표주가를 36,000원으로 낮췄다. 회사의 직판 전환은 비용 부담을 키울 수 있다.']));
  assert.throws(() => assertHedgedReport(['목표주가는 40,000원이 적정하다.']), /ASSERTIVE_INVESTMENT_WORDING/);
  assert.throws(() => assertHedgedReport(['NH투자증권은 보고서에서 목표주가를 36,000원으로 낮췄고 주가는 반드시 오를 것이다.']), /ASSERTIVE_INVESTMENT_WORDING/, 'other assertions in an attributed sentence');
  const r = setup(t); await r.processor.step();
  const src = r.store.documents([JSON.parse(r.store.db.prepare('SELECT payload FROM jobs').get().payload).docId], validateConfig({ ...config(), newsAsSignalOnly: true, sources: [...validateConfig(config()).sources, { ...validateConfig(config()).sources[0], host: 'download.nhqv.com', id: 'nh', kind: 'REPORT', name: 'NH투자증권 리서치', status: 'ENABLED', provenanceVerified: true }] }), NOW)[0]?.sources[0];
  assert.equal(src?.report?.issuer, 'NH투자증권 리서치'); assert.ok(['VISIBLE_REPORT_DATE', 'PDF_METADATA', 'TELEGRAM_FIRST_SEEN'].includes(src?.report?.dateBasis));
});

test('after approval, held report drafts that are still the ready latest version are queued again, once', async t => {
  const { base } = await import('./fixtures/ai-snapshot.mjs');
  const store = new BacklogStore(':memory:'); t.after(() => store.close());
  const db = store.db, snap = (issueId, version) => ({ ...base(), issueId, version, hasReport: true });
  const put = (issue, version) => db.prepare("INSERT INTO draft_exports(issue_id,version,state,payload,created_at,expires_at) VALUES (?,?,'READY',?,?,?)")
    .run(issue, version, JSON.stringify(snap(issue, version)), NOW, NOW + day);
  const ids = ['aaaaaaaa-1111-4111-8111-000000000001', 'aaaaaaaa-1111-4111-8111-000000000002', 'aaaaaaaa-1111-4111-8111-000000000003', 'aaaaaaaa-1111-4111-8111-000000000004'];
  for (const id of ids) { put(id, 1); enqueueSubmit(db, snap(id, 1), NOW, NOW + day, false); }
  // The second form: a SUBMIT the sender refused ({reason}).
  db.prepare("UPDATE deliveries SET result='{\"reason\":\"REPORT_DELIVERY_NOT_APPROVED\"}' WHERE ai_issue_id=?").run(ids[1]);
  put(ids[2], 2); db.prepare("UPDATE draft_exports SET state='REVOKED' WHERE issue_id=?").run(ids[3]);
  assert.equal(releaseReportHolds(db, NOW, false), 0, 'nothing happens before approval');
  assert.equal(releaseReportHolds(db, NOW + 1, true), 2, 'held and sender-refused; not a superseded or revoked one');
  for (const id of ids.slice(0, 2)) {
    const row = db.prepare('SELECT state,request FROM deliveries WHERE ai_issue_id=?').get(id);
    assert.equal(row.state, 'PENDING'); assert.ok(JSON.parse(row.request).payload.draft.sources.length > 0);
  }
  assert.equal(releaseReportHolds(db, NOW + 2, true), 0, 'runs once');
  assert.equal(db.prepare("SELECT count(*) n FROM deliveries WHERE state='FAILED'").get().n, 2);
});
