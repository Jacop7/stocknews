// Overseas company press-release sources (docs/overseas-company-plan.md rev 3) in the AI processor config
// (.local-data/ai/config.json). Every verified issuer host from data/overseas-issuers.json is registered as an OFFICIAL
// source with its feed paths; only the first --limit hosts of the staged order are ENABLED (10 → 50 → all), the rest stay
// DISABLED until the next stage. Existing domestic sources are never touched.
//   Usage: node scripts/ops/enable-overseas-sources.mjs --limit 10 [--dry-run]
import { readFileSync, writeFileSync } from 'node:fs';
import { validateConfig } from '../../workers/ai-processing/runtime/contracts.mjs';
import { isBrokerHost } from '../../workers/ai-processing/runtime/routing.mjs';

const file = new URL('../../.local-data/ai/config.json', import.meta.url);
const data = JSON.parse(readFileSync(new URL('../../data/overseas-issuers.json', import.meta.url), 'utf8'));
// US government sources (docs/us-government-sources-plan.md): few and public domain, all enabled from the start.
const gov = JSON.parse(readFileSync(new URL('../../data/us-gov-sources.json', import.meta.url), 'utf8'));
const config = JSON.parse(readFileSync(file, 'utf8'));
const arg = process.argv.indexOf('--limit'), limit = arg > 0 ? Number(process.argv[arg + 1]) : NaN;
if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('--limit N required');
const VERSION = 'overseas-company-20261129';
const EVIDENCE = 'USER_APPROVED_20261129: 해외 기업이 자기 사이트에 올린 보도자료(사용자 "시작해줘", 기업 사이트 목록 방식; 국내 기업 사이트와 같은 2026-11-28 결정 근거). 등록 피드 경로만 읽음, robots.txt 준수, 봇 확인·차단 우회 없음, 401/403/451이면 격리, 내부 분석 근거용(사실·짧은 인용), 원문 7일 보관, 게시·재배포 권한 아님.';
const EVIDENCE_GOV = 'USER_APPROVED_20261129: 미국 연방정부 발표(사용자 "3번 이야기 한대로 해주고 1번 표 반영되게 개발해줘"; 17 U.S.C. §105 연방정부 저작물). 등록 피드 경로만 읽음, robots.txt 준수, 봇 확인·차단 우회 없음, 401/403/451이면 격리, 원문 7일 보관.';
// Staged order: Korean-market relevant first (semiconductors, then the rest alphabetically).
const FIRST = ['us-amd', 'us-applied-materials', 'us-kla', 'us-broadcom', 'us-marvell', 'us-lumentum', 'us-coherent', 'us-onsemi', 'us-teradyne', 'us-general-motors'];
const ordered = [...gov.issuers, ...FIRST.map(id => data.issuers.find(i => i.issuerId === id)).filter(Boolean), ...data.issuers.filter(i => !FIRST.includes(i.issuerId))];
const byHost = new Map(config.sources.map(s => [s.host, s]));
let enabled = 0, added = 0, skipped = [];
ordered.forEach((issuer, index) => {
  for (const h of issuer.hosts) {
    const existing = byHost.get(h.host);
    if (existing && !existing.feeds) { skipped.push(h.host); continue; } // a domestic source of the same host stays as it is
    if (isBrokerHost(h.host)) { skipped.push(h.host); continue; }
    const on = issuer.kind === 'GOVERNMENT' || index - gov.issuers.length < limit;
    const source = { host: h.host, id: 'overseas-' + h.host.replace(/[^a-z0-9]+/g, '-'), version: VERSION, name: issuer.name, status: on ? 'ENABLED' : 'DISABLED',
      kind: 'OFFICIAL', basis: 'EXPLICIT_INTERNAL_REVIEW', publicationAuthorized: false, evidence: [issuer.kind === 'GOVERNMENT' ? EVIDENCE_GOV : EVIDENCE], expiresAt: null,
      revokedAt: existing?.revokedAt ?? null, retentionDays: 7, provenanceVerified: true, originGroupId: null, newsroomId: null, ownerGroupId: null,
      feeds: h.feeds, issuerId: issuer.issuerId, country: issuer.country, tickers: issuer.tickers };
    if (existing) Object.assign(existing, source); else { config.sources.push(source); added++; }
    if (on) enabled++;
  }
});
validateConfig(config);
if (!process.argv.includes('--dry-run')) writeFileSync(file, JSON.stringify(config, null, 1) + '\n');
console.log(JSON.stringify({ limit, enabled, added, skipped, overseasTotal: config.sources.filter(s => s.feeds).length, sources: config.sources.length, dryRun: process.argv.includes('--dry-run') }));
