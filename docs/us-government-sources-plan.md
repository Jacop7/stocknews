# 미국 정부 발표 공식 출처 — 계획 rev 1 (2026-11-29)

사용자 결정(2026-11-29): "3번 이야기 한대로 해주고 1번 표 반영되게 개발해줘" — 미국 정부 발표를 공식 출처로 추가하고, 정부 발표의
한국 경로는 정책→섹터 연결표로 인정한다. 해외 기업 보도자료(`docs/overseas-company-plan.md` rev 5)와 같은 수집·전달 구조를 쓴다.
미국 연방정부 저작물은 저작권 보호 대상이 아니다(17 U.S.C. §105). 그래도 원문 문장 복제 대신 사실을 뽑아 한국어로 새로 쓴다.

## 1. 출처 (`data/us-gov-sources.json`)
| 기관 | 호스트 | 피드 | 확인(2026-11-29) |
|---|---|---|---|
| 연준 | www.federalreserve.gov | /feeds/press_all.xml | robots 없음(404), 최신 11-25, 본문 div#article |
| USTR | ustr.gov | /rss.xml | robots 허용, 최신 11-25, 본문 읽힘 |
| 백악관 | www.whitehouse.gov | /presidential-actions/feed/ | robots 허용, 최신 11-25, 본문 .entry-content |
| 에너지부 | www.energy.gov | /rss/energygov/2193718 | robots 허용, 최신 11-20, 본문 읽힘 |

제외(우회 없음): 상무부(Cloudflare 봇 확인), BIS·재무부(보도자료 RSS 없음, 이메일 구독만), 관보(Federal Register 문서 페이지가 우리
수집기를 unblock.federalregister.gov로 보냄 — 공식 API 사용은 별도 결정), SEC(연락처 User-Agent 요구).

## 2. 수집
- 해외 기업 출처와 같은 등록 피드 전용 루프(`overseas-feeds.mjs`): 4시간 간격, robots·크롤 지연, 401/403/451 영구 격리, 홈·사이트맵 미요청.
- 처리기 설정: `scripts/ops/enable-overseas-sources.mjs`가 정부 출처 4곳을 OFFICIAL·country US·issuerId `us-gov-*`·`kind: GOVERNMENT`로
  등록하고 처음부터 켠다(소수·공공 저작물). 해외 기업 시범 단계(10→50→전체)와는 별개.
- 원문 파서에 연준(div#article)과 워드프레스(.entry-content) 본문 표지를 추가한다(모든 원문에 적용되며 더 많은 페이지의 본문을 찾는 방향).
- 모델 예산: 해외 문서 하루 20회 몫을 함께 쓴다.

## 3. 한국 경로 (§4 rev 5 규칙의 확장)
- 정책→섹터 연결표 `data/policy-sectors.json`(해시 `POLICY_SECTORS_SHA256` 고정, 바이트가 다르면 연결 없음): 정책 15개, 각 정책의 구체적
  용어(예: 반도체 수출 통제·엔티티 리스트, 철강 관세, 자동차 관세, 인플레이션 감축법, 기준금리)와 한국 섹터(카탈로그 섹터 이름 → id).
  "관세"처럼 단독으로 넓은 용어는 쓰지 않는다.
- 용어 비교(검수 반영): 한글 용어는 공백을 지운 문장 안에 포함되면, 영문 용어는 단어 경계로만(대소문자 무시, 단어 사이 공백·하이픈 허용,
  끝의 복수형 s 허용) 일치한다. NASDAQ이 NASA로, airport fee가 port fee로, firearms sales가 arms sale로 잡히지 않는다.
- 정부 발행처(`kind: GOVERNMENT`)의 사실은, 그 사실 문장에 어떤 정책의 용어가 있고 그 정책의 섹터에 영향의 섹터가
  포함될 때 그 영향으로 가는 한국 경로다. 판정은 rev 5와 같이 사실 단위(그 사실을 인용한 영향에 경로가 있고, 모든 영향에 경로가 있어야
  함)이며, 아니면 사실이 false로 남아 전달 전 보류된다.
- 기업 발행처는 계속 시트의 섹터 연결(`sector-links.mjs`)만 쓴다. 정부 발행처는 시트 연결을 쓰지 않는다.

## 4. 게시 경로
- 출처 역할 PRIMARY, 출처 시장 US(국내와 섞이면 GLOBAL), 선택 기준은 시간·거래일.
- 마이그레이션 67 / CLOUD17: CLOUD16 목록 위에 정부 호스트 4곳을 allowed·official에 추가(허용 512, 공식 504). 사전 가드는 CLOUD16 정확
  지문·버전 20261129000111, 기록 버전 20261129000113. 복원 SQL(버전 114)은 쓰기 표를 SHARE 잠금하고 정부 호스트를 인용한 살아 있는
  게시본·AI 초안·편집 초안이 없을 때만 CLOUD16으로 되돌린다.
- 순서: CLOUD17 적용·확인 → 처리기 배포(배포 전에는 정부 출처가 수집되지 않으므로 클라우드가 모르는 출처가 나가지 않음).

## 5. 시험
- 배포 묶음(ai-processor.ps1의 git archive 목록)이 처리기가 읽는 모든 data 파일을 포함하는지 검사한다(누락 시 처리기 시작 실패 방지).
- 정책 표: 해시·섹터 이름 해석·넓은 용어 금지, 해시 불일치 시 빈 표.
- 경로: 정책 용어+해당 섹터 → 검증, 다른 섹터 → 보류, 용어 없음 → 보류, 기업 발행처에는 정책 표 미적용.
- 게시 매핑: 정부 호스트 PRIMARY·US. 원문 파서: div#article·.entry-content.
- CLOUD17: 생성기 일치·CLOUD16 바이트 보존, 합성 PostgreSQL에서 전진·재실행 거부·정부 출처 초안이 있으면 복원 거부·깨끗한 복원.

## 6. 검수
- 필수 검사(`verify:integration`) PASS와 같은 후보에 대한 Claude 독립 검수 READY·Codex 검수 READY.
