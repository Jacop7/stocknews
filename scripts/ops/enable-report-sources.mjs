// Enables the broker report hosts that Telegram report links lead to (docs/report-plan.md §2), in the AI processor config
// (.local-data/ai/config.json). Owner 2026-11-29: "증권사 사이트 직접 들어가도 되는데 기준은 … 시간대별로 수집하지 말라는 뜻",
// "텔레그램 … 증권사 리포트가 사이트가 아닌 직접링크일거야". Only the linked document is read (pipeline), never the site;
// originals are kept 7 days and never republished. Hosts of the broker itself are provenance-verified; a relay host is not.
//   Usage: node scripts/ops/enable-report-sources.mjs [--dry-run]
import { readFileSync, writeFileSync } from 'node:fs';

const file = new URL('../../.local-data/ai/config.json', import.meta.url);
const config = JSON.parse(readFileSync(file, 'utf8'));
const VERSION = 'telegram-report-20261129';
const EVIDENCE = 'USER_APPROVED_20261129: 텔레그램에 올라온 증권사 리포트 링크(PDF·단축 링크·파일 주소·리포트 본문)를 그 링크 하나만 열어 읽는다. 사이트 목록 정기 순회 금지. 핵심 사실만 출처와 함께 쓰고 분석은 독자적으로(사용자 "핵심 내용만 인용하고 분석을 많이"). 원문 7일, 재배포 없음.';
export const REPORT_HOSTS = [
  ['msg.ls-sec.co.kr', 'LS증권 리서치', true], ['home.imeritz.com', '메리츠증권 리서치', true], ['www.iprovest.com', '교보증권 리서치', true],
  ['bbn.kiwoom.com', '키움증권 리서치', true], ['www.kiwoom.com', '키움증권 리서치', true], ['m.nhsec.com', 'NH투자증권 리서치', true],
  ['download.nhqv.com', 'NH투자증권 리서치', true], ['money2.daishin.com', '대신증권 리서치', true], ['www.hanwhawm.com', '한화투자증권 리서치', true],
  ['r.jayjoai.com', '제이조AI 링크', false], ['report.jayjoai.com', '제이조AI 리포트', false],
];
// Hosts added 2026-11-30 (owner: 텔레그램 모든 증권사 주소 등록해줘), data/report-hosts-extra.json; all broker-owned. A host
// already approved on 2026-11-29 (m.nhsec.com) keeps that grant; only the new hosts get version telegram-report-20261130.
const EXTRA = JSON.parse(readFileSync(new URL('../../data/report-hosts-extra.json', import.meta.url), 'utf8')).hosts;
const EVIDENCE_EXTRA = 'USER_APPROVED_20261130: 텔레그램에 올라온 모든 증권사 리포트 주소 등록(사용자 "텔레그램 모든 증권사 주소 등록해줘"). 2026-11-29 기준과 같이 그 링크 하나만 열고 robots.txt를 따름, 사이트 순회 없음, 원문 7일, 재배포 없음.';
for (const item of EXTRA) if (!REPORT_HOSTS.some(([host]) => host === item.host)) REPORT_HOSTS.push([item.host, item.name, true, 'telegram-report-20261130', EVIDENCE_EXTRA]);
const base = { kind: 'REPORT', basis: 'EXPLICIT_INTERNAL_REVIEW', publicationAuthorized: false, expiresAt: null, revokedAt: null, retentionDays: 7,
  originGroupId: null, newsroomId: null, ownerGroupId: null };
const changed = [];
for (const [host, name, verified, version = VERSION, evidence = EVIDENCE] of REPORT_HOSTS) {
  let source = config.sources.find(s => s.host === host);
  if (source && source.kind !== 'REPORT') throw new Error('HOST_NOT_REPORT ' + host);
  if (!source) { source = { host, id: 'telegram-report-' + host.replace(/[^a-z0-9]+/g, '-') }; config.sources.push(source); }
  Object.assign(source, base, { name, status: 'ENABLED', version, evidence: [evidence], provenanceVerified: verified });
  changed.push(host);
}
if (!process.argv.includes('--dry-run')) writeFileSync(file, JSON.stringify(config, null, 1) + '\n');
console.log(JSON.stringify({ enabled: changed.length, hosts: changed, dryRun: process.argv.includes('--dry-run') }));
