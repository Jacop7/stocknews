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
// SEC EDGAR (docs/sec-edgar-plan.md §2, owner 2026-11-30): one www.sec.gov source naming every filer of data/sec-filers.json.
const sec = JSON.parse(readFileSync(new URL('../../data/sec-filers.json', import.meta.url), 'utf8'));
const EVIDENCE_SEC = 'USER_APPROVED_20261130: SEC EDGAR 8-K 첨부 보도자료(사용자가 2026-11-30 연락처 User-Agent용 전용 주소 사용 승인, 주소는 서버 비공개 파일). data.sec.gov 제출 목록 API와 /Archives 문서만 읽음(robots.txt가 막는 /cgi-bin·/search 미사용), 초당 1회 미만, 429/5xx 대기, 401/403/451이면 격리, 미국 연방정부 공개 공시, 원문 7일 보관.';
const secSource = { host: 'www.sec.gov', id: 'sec-edgar', version: 'sec-edgar-20261130', name: 'SEC EDGAR', status: 'ENABLED', kind: 'OFFICIAL',
  basis: 'EXPLICIT_INTERNAL_REVIEW', publicationAuthorized: false, evidence: [EVIDENCE_SEC], expiresAt: null, revokedAt: byHost.get('www.sec.gov')?.revokedAt ?? null,
  retentionDays: 7, provenanceVerified: true, originGroupId: null, newsroomId: null, ownerGroupId: null,
  secFilers: sec.filers.map(f => ({ cik: f.cik, issuerId: f.issuerId, name: f.name, tickers: f.tickers })) };
if (byHost.get('www.sec.gov')) { const old = byHost.get('www.sec.gov'); for (const k of Object.keys(old)) delete old[k]; Object.assign(old, secSource); } else { config.sources.push(secSource); added++; }
// Federal Register (docs/federal-register-plan.md §2, owner 2026-11-30 "이부분 해주고"): full-text documents only.
const EVIDENCE_FR = 'USER_APPROVED_20261130: 미국 관보(Federal Register) 공식 API와 문서 전문 HTML(17 U.S.C. §105 연방정부 저작물). 상무부·BIS·ITA·재무부·OFAC·USTR·ITC·에너지부·대통령 문서, 한 시간에 API 1회, robots.txt 준수(검색 경로 미사용), 리디렉션(차단 확인 페이지) 미추적, 401/403/451이면 격리, 원문 7일 보관.';
const frSource = { host: 'www.federalregister.gov', id: 'federal-register', version: 'federal-register-20261130', name: 'Federal Register', status: 'ENABLED', kind: 'OFFICIAL',
  basis: 'EXPLICIT_INTERNAL_REVIEW', publicationAuthorized: false, evidence: [EVIDENCE_FR], expiresAt: null, revokedAt: byHost.get('www.federalregister.gov')?.revokedAt ?? null,
  retentionDays: 7, provenanceVerified: true, originGroupId: null, newsroomId: null, ownerGroupId: null, federalRegister: true };
if (byHost.get('www.federalregister.gov')) { const old = byHost.get('www.federalregister.gov'); for (const k of Object.keys(old)) delete old[k]; Object.assign(old, frSource); } else { config.sources.push(frSource); added++; }
// Licensed news outlets (docs/news-facts-plan.md §2, owner 2026-11-30): one NEWS grant per outlet with apiTextOnly — the
// stored API title and summary only, never a page request. The Korean name is the attribution name.
const outlets = JSON.parse(readFileSync(new URL('../../data/news-outlets.json', import.meta.url), 'utf8')).outlets;
const EVIDENCE_NEWS = 'USER_APPROVED_20261130: 유료 뉴스 API(GNews Essential·Finlight Pro Light) 제목·요약에서 개별 사실만 우리 문장으로 다시 써 보조 출처(REPORTED)로 사용(저작권법 제7조 제5호·제28조 운영 기준, 직접 인용 금지, 언론사 이름·링크 표시). 기사 페이지 요청 없음, 7일 보관, 삭제 요청 시 철회.';
for (const o of outlets) {
  const grant = { host: o.host, id: 'news-' + o.host.replace(/[^a-z0-9]+/g, '-'), version: 'news-facts-20261130', name: o.name, status: 'ENABLED', kind: 'NEWS',
    basis: 'EXPLICIT_INTERNAL_REVIEW', publicationAuthorized: false, evidence: [EVIDENCE_NEWS], expiresAt: null, revokedAt: byHost.get(o.host)?.revokedAt ?? null,
    retentionDays: 7, provenanceVerified: true, originGroupId: null, newsroomId: null, ownerGroupId: null, apiTextOnly: true };
  const old = byHost.get(o.host);
  if (old && old.kind !== 'NEWS') { skipped.push(o.host); continue; } // an official or report source of the same host stays as it is
  if (old) { for (const k of Object.keys(old)) delete old[k]; Object.assign(old, grant); } else { config.sources.push(grant); added++; }
}
validateConfig(config);
if (!process.argv.includes('--dry-run')) writeFileSync(file, JSON.stringify(config, null, 1) + '\n');
console.log(JSON.stringify({ limit, enabled, added, skipped, overseasTotal: config.sources.filter(s => s.feeds).length, sources: config.sources.length, dryRun: process.argv.includes('--dry-run') }));
