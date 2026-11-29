// Fixes from the full collector review (2026-11-29, Claude and Codex): retries instead of permanent holds, policy that
// fails closed, news URLs kept 7 days, publication-time matching windows, crawl-delay skip, broker hosts never visited,
// msn.com as a signal, newest-first DART pages, finished-run pruning and the KST-midnight budget wait.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BacklogStore } from '../workers/ai-processing/runtime/store.mjs';
import { createBacklogProcessor, retryable, RETRY_DELAYS } from '../workers/ai-processing/runtime/pipeline.mjs';
import { routeLink, isBrokerHost } from '../workers/ai-processing/runtime/routing.mjs';
import { effectiveConfig } from '../workers/ai-processing/runtime/service.mjs';
import { matchIssues, buildCompanyIndex } from '../workers/ai-processing/runtime/evidence-match.mjs';
import { createCompanyFeedDiscovery, MAX_WAIT } from '../workers/ai-processing/runtime/company-feeds.mjs';
import { createDartClient } from '../workers/ai-processing/runtime/dart.mjs';
import { validateConfig } from '../workers/ai-processing/runtime/contracts.mjs';
import { stamp, config } from './backlog-fixtures.mjs';

const day = 86400000, hour = 3600000;
const signalConfig = () => { const s = config(); s.newsAsSignalOnly = true; s.sources.push({ ...s.sources[0], host: 'ir.orion.co.kr', id: 'orion-ir', kind: 'OFFICIAL', name: 'x' }); return validateConfig(s); };

test('retryable failures go back to FETCH with backoff; the fourth failure is held; permanent refusals are held at once', async t => {
  assert.equal(retryable({ reason: 'RATE_LIMIT', nextAt: 1 }), true);
  assert.equal(retryable({ reason: 'ORIGINAL_HTTP_503' }), true);
  assert.equal(retryable({ reason: 'DART_DOCUMENT_HTTP_500' }), true);
  assert.equal(retryable({ reason: 'ROBOTS_DENIED' }), false);
  assert.equal(retryable({ reason: 'ORIGINAL_HTTP_404' }), false);
  const store = new BacklogStore(':memory:'); t.after(() => store.close());
  const settings = signalConfig(); let time = stamp;
  const processor = createBacklogProcessor({ store, loadConfig: () => settings, now: () => time, model: async () => { throw new Error('no'); },
    resolveLink: async () => { throw new Error('no'); }, readOriginal: async () => ({ state: 'HOLD', reason: 'ORIGINAL_HTTP_503' }) });
  store.importLinks([{ url: 'https://ir.orion.co.kr/news/1', sourceId: 'c', lastSeen: stamp, expiresAt: stamp + 7 * day }], stamp);
  const job = () => store.db.prepare('SELECT state,next_at,payload FROM jobs').get();
  for (let i = 0; i < RETRY_DELAYS.length; i++) {
    await processor.step();
    assert.equal(job().state, 'FETCH'); assert.equal(job().next_at, time + RETRY_DELAYS[i]); assert.equal(JSON.parse(job().payload).retries, i + 1);
    time += RETRY_DELAYS[i];
  }
  await processor.step(); assert.equal(job().state, 'HOLD_ORIGINAL', 'held after three retries');
});

test('the running service always keeps decision B on; broker hosts are never read, whatever the config says', async t => {
  const on = { ...config(), newsAsSignalOnly: false, readOriginals: true, callModels: true };
  assert.equal(effectiveConfig(on, true).newsAsSignalOnly, true);
  for (const host of ['company.daishin.com', 'hmsec.com', 'ir.nhsec.com', 'samsungsecurities.co.kr', 'msg.ls-sec.co.kr']) assert.equal(isBrokerHost(host), true, host);
  for (const host of ['news.skhynix.co.kr', 'life.miraeasset.com', 'kyobobook.co.kr']) assert.equal(isBrokerHost(host), false, host);
  const store = new BacklogStore(':memory:'); t.after(() => store.close());
  const settings = signalConfig();
  settings.sources.push({ ...settings.sources[0], host: 'hmsec.com', id: 'hm', kind: 'OFFICIAL', name: '현대차증권' });
  const reads = [];
  const processor = createBacklogProcessor({ store, loadConfig: () => settings, now: () => stamp, model: async () => { throw new Error('no'); },
    resolveLink: async () => { throw new Error('no'); }, readOriginal: async r => { reads.push(r.url); return { state: 'HOLD', reason: 'X' }; } });
  store.importLinks([{ url: 'https://hmsec.com/research/1', sourceId: 'web', lastSeen: stamp, expiresAt: stamp + 7 * day }], stamp);
  const r = await processor.step();
  assert.deepEqual(reads, []); assert.equal(r.reason, 'BROKER_SITE_NOT_ACCESSED');
  assert.equal(routeLink('https://www.msn.com/ko-kr/news/x', settings), 'SIGNAL', 'msn.com hosts articles: a signal, not a short link');
});

test('news matches keep a news URL 7 days; windows use the DART receipt date and the feed date, not the latest sighting', t => {
  const store = new BacklogStore(':memory:'); t.after(() => store.close());
  const NOW = Date.parse('2026-11-30T03:00:00Z');
  const index = buildCompanyIndex({ catalog: { entities: [{ name: 'SK하이닉스' }] }, sources: [] }, ['SK하이닉스']);
  index.hosts.set('news.skhynix.co.kr', 'SK하이닉스');
  // A DART filing received 6 days ago and re-listed now, and a company page published 6 days ago and found now.
  store.importLinks([{ sourceId: 'dart:list', url: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261124000001', title: 'SK하이닉스 주요사항보고서', lastSeen: NOW, expiresAt: NOW + day },
    { sourceId: 'company:news.skhynix.co.kr', url: 'https://news.skhynix.co.kr/old', title: 'old', publishedAt: NOW - 6 * day, lastSeen: NOW, expiresAt: NOW + day },
    { sourceId: 'company:news.skhynix.co.kr', url: 'https://news.skhynix.co.kr/new', title: 'new', publishedAt: NOW - hour, lastSeen: NOW, expiresAt: NOW + day }], NOW);
  store.recordNewsSignals([{ sourceId: 'gnews:search', url: 'https://www.yna.co.kr/z', title: 'SK하이닉스 신규 투자', lastSeen: NOW - 1000, expiresAt: NOW + 7 * day }], NOW - 1000);
  matchIssues(store.db, index, NOW);
  const rows = store.db.prepare('SELECT j.url,m.expires_at-m.matched_at keep FROM issue_matches m JOIN jobs j ON j.id=m.job_id').all();
  assert.deepEqual(rows.map(r => r.url), ['https://news.skhynix.co.kr/new'], 'old documents re-seen today are outside the window');
  assert.equal(rows[0].keep, 7 * day);
  // Matches written with the old 30-day expiry are cut back to 7 days on the next pass.
  store.db.prepare('UPDATE issue_matches SET expires_at=matched_at+?').run(30 * day);
  matchIssues(store.db, index, NOW + 1000);
  assert.equal(store.db.prepare('SELECT max(expires_at-matched_at) n FROM issue_matches').get().n, 7 * day);
});

test('a company site with a crawl delay over a minute is skipped this pass; the loop is not held', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'rf-')); const store = new BacklogStore(join(dir, 'p.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const grant = { host: 'slow.example.com', id: 'g', version: 'v', name: 'slow', status: 'ENABLED', kind: 'OFFICIAL', basis: 'EXPLICIT_INTERNAL_REVIEW', publicationAuthorized: false,
    evidence: ['t'], expiresAt: null, revokedAt: null, retentionDays: 7, provenanceVerified: true, originGroupId: null, newsroomId: null, ownerGroupId: null };
  const conf = { readOriginals: true, excludedDomains: [], excludedUrls: [], sources: [grant] };
  let t0 = Date.parse('2026-11-28T03:00:00Z'), slept = 0; const calls = [];
  const discover = createCompanyFeedDiscovery({ store, now: () => t0, sleep: async ms => { slept += ms; t0 += ms; },
    transport: async url => { calls.push(url); return url.endsWith('/robots.txt') ? { status: 200, contentType: 'text/plain', body: Buffer.from('User-agent: *\nCrawl-delay: 3600\n') } : { status: 404, body: Buffer.alloc(0) }; } });
  const r = await discover({ loadConfig: () => conf });
  assert.equal(r.state, 'CRAWL_DELAY_LONG'); assert.equal(calls.length, 1); assert.ok(slept <= MAX_WAIT);
});

test('DART list asks newest first', async () => {
  const urls = [];
  const client = createDartClient({ apiKey: 'a'.repeat(40), transport: async url => { urls.push(new URL(url)); return { status: 200, contentType: 'application/json', body: Buffer.from(JSON.stringify({ status: '013', list: [] })) }; } });
  await client.newFilings(new Map(), Date.parse('2026-11-30T03:00:00Z')).catch(() => {});
  assert.equal(urls[0].searchParams.get('sort'), 'date'); assert.equal(urls[0].searchParams.get('sort_mth'), 'desc');
});

test('finished model runs 30 days past expiry are pruned; tombstones stay', t => {
  const store = new BacklogStore(':memory:'); t.after(() => store.close());
  const put = (key, state, expires) => store.db.prepare("INSERT INTO runs(key,scope,stage,model,state,response,created_at,expires_at) VALUES (?,?,?,?,?,NULL,?,?)").run(key, 's:' + key, 'triage', 'm', state, 0, expires);
  put('old-done', 'COMPLETE', stamp - 31 * day); put('old-rej', 'REJECTED', stamp - 31 * day); put('old-unknown', 'UNKNOWN', stamp - 31 * day); put('recent', 'COMPLETE', stamp - day);
  store.db.prepare("INSERT INTO run_documents VALUES ('old-done','d1')").run();
  store.maintain(signalConfig(), stamp);
  assert.deepEqual(store.db.prepare('SELECT key FROM runs ORDER BY key').all().map(r => r.key), ['old-unknown', 'recent']);
  assert.equal(store.db.prepare('SELECT count(*) n FROM run_documents').get().n, 0);
});

test('second-round fixes: refusals are not retried, the broker rule holds without routing, shinyoung/sks are brokers, publication dates backfill', async t => {
  assert.equal(retryable({ reason: 'ACCESS_DENIED', nextAt: 1 }), false, '401/403/451 are refusals');
  assert.equal(isBrokerHost('shinyoung.com'), true); assert.equal(isBrokerHost('www.sks.co.kr'), true);
  const store = new BacklogStore(':memory:'); t.after(() => store.close());
  const plain = validateConfig({ ...config(), newsAsSignalOnly: false });
  plain.sources.push({ ...plain.sources[0], host: 'sks.co.kr', id: 'sk', kind: 'OFFICIAL', name: 'SK증권' });
  const reads = [];
  const processor = createBacklogProcessor({ store, loadConfig: () => plain, now: () => stamp, model: async () => { throw new Error('no'); },
    resolveLink: async () => { throw new Error('no'); }, readOriginal: async r => { reads.push(r.url); return { state: 'HOLD', reason: 'X' }; } });
  store.importLinks([{ url: 'https://sks.co.kr/ir/1', sourceId: 'web', lastSeen: stamp, expiresAt: stamp + 7 * day }], stamp);
  assert.equal((await processor.step()).reason, 'BROKER_SITE_NOT_ACCESSED'); assert.deepEqual(reads, []);
  // An existing job without a publication date gets it from a later import (never overwritten once set).
  store.importLinks([{ url: 'https://news.skhynix.co.kr/p', sourceId: 'company:news.skhynix.co.kr', lastSeen: stamp, expiresAt: stamp + 7 * day }], stamp);
  store.importLinks([{ url: 'https://news.skhynix.co.kr/p', sourceId: 'company:news.skhynix.co.kr', publishedAt: stamp - day, lastSeen: stamp, expiresAt: stamp + 7 * day }], stamp);
  store.importLinks([{ url: 'https://news.skhynix.co.kr/p', sourceId: 'company:news.skhynix.co.kr', publishedAt: stamp - 2 * day, lastSeen: stamp, expiresAt: stamp + 7 * day }], stamp);
  assert.equal(JSON.parse(store.db.prepare("SELECT payload FROM jobs WHERE url='https://news.skhynix.co.kr/p'").get().payload).publishedAt, stamp - day);
});
