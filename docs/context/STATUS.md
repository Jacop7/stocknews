# 현재 상태 (STATUS)

새 세션은 이 파일 → `DECISIONS.md` → `NEXT.md` 순서로 읽고 시작한다. 원시 대화나 긴 인수인계 문서 대신 이 세 파일을 맥락의 기준으로 삼는다. 배포·큰 변경 직후 이 파일을 갱신한다.

기준 시각: 2026-11-26 (KST)

## 수집기 완료 단계 (2026-11-28, 처리기 `9426ff2` 배포)

- 출처: Finlight(국내 뉴스 신호)·GNews(뉴스 신호)·기업 보도자료/IR(367곳 하루 1회)·DART 공시(API)·텔레그램 링크. 웹 뉴스 직접 수집 OFF.
- 텔레그램 뉴스 링크는 Finlight 7곳 또는 GNews가 30일 안에 돌려준 언론사(현재 135곳)만 신호로 남김.
- 기업 이슈 ↔ 근거 매칭 가동: 첫 실행 뉴스 신호 275건 중 기업 이슈 8건, 4개 회사, 근거 문서 13건 연결. DART 목록에서 종목코드 21개 학습.
- 출처별 24시간 상태: status.json `sources`(배포 직후 GNews 255, Finlight 20(종목코드 11), DART 39, 기업 사이트 방문 101/367(FOUND 1·NO_RECENT 60·FAILED 21·NOT_REACHED 14·ROBOTS 5), 저장 링크 298).
- 기업 피드 첫 순회는 진행 중. 점검 예약 작업 `judoju-company-feed-coverage`(2026-11-29 09:00 KST). GNews·Finlight 유지 판단 예약 `judoju-news-api-evaluation`(2026-12-02 10:00 KST).

## 섹터 시세: 한국투자증권 API (2026-11-28)

- 뉴스 사실 첨부 수정(2026-12-03, 처리기 `a189da9`): 스냅샷 2,908건이 있었지만 공식 문서 분석이 10분 주기 종목–뉴스 매칭보다 0–7분 먼저 실행돼 첨부 0건이었음. 이제 공식 문서 분석 직전에 매칭을 실행하고, 매칭 실패 시 5분씩 최대 3회 미룸. Claude·Codex READY, verify:integration PASS.
- 리포트 읽기 보강(2026-12-01, 처리기 `dc2dc45`): octet-stream으로 오는 PDF(%PDF- 서명) 읽기. 흥국증권은 AWS 서버 접속 자체가 막혀(연결 시간 초과) 여전히 못 읽음. 삼성·한국투자·현대차 뷰어는 내부 API를 쓰지 않아 보류 유지. 유진·교보·LS의 종목 판별 실패는 대부분 산업·시장 리포트(종목 없음) — 산업 리포트를 섹터 근거로 쓰는 것은 사용자 결정 대기.
- 텔레그램 리포트 증권사 주소 추가(2026-11-30, 처리기 `5d2fa0f`, CLOUD21 버전 20261130000121 허용 534·공식 506): 새 9곳 + NH 모바일 클라우드 등록. 보류됐던 텔레그램 링크 재처리 결과 — 유진은 읽었으나 종목 판별 실패, 하나 403(접근 거부), SK robots 리디렉션, 상상인 robots HTML, 삼성·현대차·한국투자는 문서 뷰어 페이지라 본문 미추출, 흥국 읽기 실패. 실제 읽히는 리포트를 늘리려면 뷰어(streamdocs·Synap) 처리와 종목 판별 보강이 다음 과제.
- 뉴스 사실 보조 출처(2026-11-30, 처리기 `5c6ea3d` 배포·정상; 988c2e1 구독일 한국 날짜·요약 40자(머리 제외), 5c6ea3d 설정 제외 언론사 미저장 — 한국경제·뉴스핌·연합뉴스는 2026-11-21 초기 매체 정책으로 제외 유지, 실제 사용 7곳): Finlight·GNews 유료 API 제목·요약(목록 언론사 10곳)을 7일 스냅샷으로 두고, 공식 문서 분류에 매칭 뉴스 최대 3건을 덧붙여(모델 호출 추가 없음) 뉴스 사실을 "○○에 따르면" REPORTED로 씀. 직접 인용 금지·제목/요약 불가·절반 이하·한국 경로 기준점 아님·MACRO 불가·7일 삭제·삭제 요청 즉시 제거. 클라우드 dev CLOUD20 적용(버전 20261130000119, 허용 524·공식 506 그대로). 계획 rev 4·구현 Claude·Codex READY. 상태 `status.json sources.newsFacts`(snapshots·attached·newsFacts·holds).
- 미국 관보 + SEC 6-K(2026-11-30, 처리기 `9791011` 배포·정상): 관보 공식 API를 한 시간에 1회(상무부·BIS·ITA·재무부·OFAC·USTR·ITC·에너지부·대통령 문서; 핵심 기관 규칙, 무역 단어 대통령 문서, 정책표 용어 문서만), 전문 HTML만 권한, 긴 규칙은 앞부분+잘림 표시. 외국 상장사 6-K 11곳(TSMC·ASML·UMC·ASE·Arm·Sony·Novo·Toyota·Honda·Ericsson·Nokia, 해시 고정 섹터 표). 클라우드 dev CLOUD19 적용(버전 20261130000117, 허용 514·공식 506). SEC 첫 회차 92요청 중 90 정상. Claude·Codex READY.
- 서버 안정성(2026-11-30): 11-29 22:34 메모리 부족(OOM)으로 인스턴스 정지 → Lightsail 콘솔에서 재부팅, 2GB 스왑 파일 추가(`/swapfile`, fstab, swappiness 10).
- SEC EDGAR 8-K 보도자료(2026-11-30, 커밋 `aeaefa4`→`0e13318`, 배포됨): 기획 시트 미국 종목 326개를 CIK로 연결(`data/sec-filers.json`), data.sec.gov 제출 목록 → 8-K 색인 → EX-99 첨부를 공식 출처로 읽음. 연락처 User-Agent는 사용자 지정 전용 주소(로컬 `.local-data/sec/sec-contact.key`, 서버 `secrets/optional/sec-contact.key`, 저장소에 없음). 클라우드 dev CLOUD18 적용(버전 20261130000115, 허용 513·공식 505, www.sec.gov 공식). Claude·Codex READY, verify PASS. 제출 목록 한도 8MB(JP모건 4.66MB).
- 미국 정부 발표 출처(2026-11-29, 처리기 `2e4b25b`): 연준·USTR·백악관 행정명령·에너지부 피드 4곳 켬(상무부 봇 차단, BIS·재무부 RSS 없음, 관보 페이지 차단, SEC 연락처 UA 필요로 제외). 정책→섹터 연결표(`data/policy-sectors.json` 15개 정책, 해시 고정, 한글 부분일치·영문 단어 경계)로 정부 사실의 한국 경로 판정. 원문 파서 div#article·.entry-content 추가. 클라우드 dev CLOUD17 적용(버전 20261129000113, 허용 512·공식 504). 배포 묶음 data 파일 누락 방지 시험. Claude·Codex READY.
- 해외 기업 → 한국 섹터 경로 rev 5(2026-11-29, 처리기 `59968c6`): 카탈로그 시트의 섹터별 해외 관련 기업 연결(해시 고정)을 한국 경로로 인정(예: AMD 발표 → 반도체 팹리스·디자인하우스). 한국 경로는 사실 단위로 판정(영향 밖 해외 사실은 보류). Claude·Codex READY.
- 해외 기업 보도자료 B단계(2026-11-29, 처리기 `d81d91a`): 클라우드 dev CLOUD16 적용(버전 20261129000111, 허용 508 = 국내 공식 369 + 해외 공식 131 + 리포트 8, 공식 500). 해외 출처 초안 전달 켬(`OVERSEAS_SOURCES_IN_CLOUD`). 기준점 사실 규칙(국내 출처·국내 주체 사실이 모든 영향에 있어야 해외 사실도 한국 경로 검증), 시장 기준은 시간·KIS 거래일(`kr_open_days`), 출처 시장 KR/US/GLOBAL, 해외 발행회사는 국내 종목과 분리(순위는 issuer 단위), Finlight 미국 종목코드(XNAS:AMD)·영문명 매칭. A단계 코드가 만든 해외 스냅샷은 재검증 전 전송 안 함. 복원 SQL `overseas-hosts-rollback.sql`(진행 중 초안·게시본이 해외 출처를 쓰면 거부). 시범 10곳 첫 확인: 새 글 없음 3, 테라다인 robots 형식 문제로 건너뜀 1, 격리 0. Claude·Codex 검수 모두 READY.
- 해외 기업 보도자료 A단계(2026-11-29, 처리기 `f29515e`): 미국 326종목 탐색 → 등록 기준 통과 131곳(`data/overseas-issuers.json`, 봇 확인 차단 102곳 등 116곳 제외·우회 없음). 등록 피드만 읽는 전용 루프(호스트당 4시간, 20초마다 시작, 동시 4, 60초·요청 3회 상한, 401/403/451 영구 격리), 해외 모델 호출 하루 20회. 시범 10곳(AMD·어플라이드·KLA·브로드컴·마벨·루멘텀·코히런트·온세미·테라다인·GM)만 켬. 해외 출처 초안은 아직 클라우드로 안 나감(B단계: 발행회사 식별·사실별 한국 경로·시장 기준·CLOUD16).
- 리포트 기반 초안 클라우드 전달 켬(2026-11-29): 클라우드 dev에 CLOUD15 적용(버전 20261129000110, 허용 호스트 377 = 공식 369 + 증권사 리포트 8, 호스트 검사 함수 변경 없음), 처리기 `REPORT_DELIVERY_APPROVED = true`. 리포트 출처는 DB가 REPORTED로만 분류. 승인 전 보류 초안은 시작 시 한 번 재대기(배포 시점 보류 0건).
- 처리기 `fa1029c`(2026-11-29 14:58 KST): 텔레그램 증권사 리포트 읽기 가동 — `pdf-extractor` 컨테이너(메모리 768MB·네트워크 없음) 정상, 이미지 PDF 점검 통과, REPORT 출처 11곳 켬. 기존 리포트 링크 325개는 최초 확인 시각이 없어 읽지 않음(신호만), 배포 뒤 새 링크부터 읽음. 리포트 출처 초안은 클라우드 전달 차단(승인 전). 실제 첫 리포트 처리는 월요일 예약 점검에서 확인.

- 처리기 `22e506d`(2026-11-29 13:26 KST): 해외 이슈 재매칭 가동 — 용어 48개, 첫 회 한국 기사 3건(엔비디아·젠슨 황·연준) → 영어 기사 6건 연결(STRONG 3, RELATED 3, 모두 기존 영어 기사 재사용). 추가 영어 검색·급변 Finlight 별도 원장은 다음 UTC 날(11-30)부터. 주말 조용한 구간(cb86f67) 가동.

- 미국 시세(처리기 `0226d74`, 2026-11-28 23:04 KST 배포): 첫 미국 회차 23:12 성공 — 326개 티커 전부 거래소 확인(누락 0), coverage 1, 거래일 20261127 CLOSED. status `sources.market` = US / KIS_US. 이후 마감 상태에서는 같은 거래일이면 재조회 없이 확인만.
- DART 확인: 07:00~20:00 10분, 그 외 30분.
- 처리기 `bb8f600`(2026-11-29 11:09 KST 배포): DART↔보도자료 직접 짝 제거(표 삭제 확인), 텔레그램 증권사 리포트 링크 325개 → 리포트 신호(열지 않음), 매칭 대상 = 제목 있는 뉴스 신호 1,625개. 급변 종목 검색은 월요일 08:10부터(Serper 키 없음 → 구글 단계 꺼짐).
- 전체 로직 검수(2026-11-29, Claude·Codex 독립): 처음 둘 다 HOLD(P0 없음) → 지적 16건 수정 → 재검수 둘 다 READY. 처리기 `21dda87`·수집기 `release-21dda87` 배포(2026-11-29 11:37 KST, 정상). 서버 확인: 릴리스 폴더에 키·설정 없음, 키 600·설정 644, 활성 기업 사이트 362(증권사 0), 텔레그램 47채널·24시간 새 링크 60.

- 로컬 확인: 토큰 발급, 휴장일 조회(11-28 토 휴장, 11-30 월 개장), 30종목 동시 조회(코스피·코스닥 모두 시장코드 J) 정상. 처리기 `kis.mjs` 연결, 시험 `tests/kis-quotes.test.mjs`.
- 08:10~20:00·KRX+NXT 통합 시세로 변경(아래 커밋). 이전: 처리기 `730fa55` 배포(2026-11-28 22:01 KST): 시작 로그 kis=true, 키 0600, 장외라 US 모드. 첫 장중 확인은 2026-11-30 10:10 예약 작업.
- 네이버 PC 캡처 중단(172/339만 읽힘). 업로드 키 해제 완료(서버 authorized_keys는 배포 키 1줄만, receive.sh 삭제, PC 키 삭제).

## 섹터 뉴스·매크로 필터 (2026-11-28, 처리기 `a23f3ed` 배포)

- 처리기: 섹터·매크로 검색어 120개 로드, 시장 데이터 파일 신뢰 확인, 첫 회차 US 모드 6회 호출 117건(실패 0). 서버 `market/` 폴더 생성(0750). 시세 업로드는 아직 없음(MOVES_ABSENT → US 모드).
- 매크로 필터: 로컬 DB 마이그레이션 64 적용·시험 통과(로컬 PostgREST로 옛·새 호출 모두 200). 앱 코드 반영. 클라우드 DB 미적용(매크로 선택 시 클라우드 조회는 다음 클라우드 묶음 적용 전까지 실패).
- PC 캡처 도구(`scripts/ops/naver-watch/`): 코드·시험 완료. 2026-11-28 사용자 승인으로 업로드 전용 키 생성(PC `%LOCALAPPDATA%judoju
aver-watchkeys`), 서버 authorized_keys에 receive.sh 강제 명령으로 등록, receive.sh 설치. 확인: 명령·셸 실행 불가(수신만 동작), 포트 포워딩 거부, 32KB 초과 거부, 컨테이너가 파일을 읽고 잘못된 형식 거부(US 유지), 시험 파일 삭제. PC 설정 파일 배치. 작업 스케줄러 등록은 아직(네이버 관심종목 창을 Chrome/Edge에 열고 -Check 대조 후).

## 홈 순위 v2 R1 (2026-11-28, 처리기 `1afe4b4` 배포)

- 새 초안부터 파급력 등급·근거 기관·실질 변화 시각이 `issues.ranking`에 저장되고 내보내기 최상위 `ranking`에 실린다(클라우드 매퍼는 제외).
- 서버 미리보기: 후보 1건(나머지 11건은 종목 이슈), 기존 초안이라 I 없음. 뉴스 링크 0(후보 회사와 일치하는 뉴스 없음).
- 확인할 것(3일): V14 작성 출력 토큰·HOLD 비율·하루 호출 수, 등급 분포, LINKED/ZERO/UNLINKABLE 비율.

## 저장소

- 원격: https://github.com/Jacop7/stocknews.git
- 통합 개발 브랜치: `feat/collector-ai-integration` (main은 오래된 기준)
- PC worktree: `C:\Users\jacop\프로젝트\주식\outputs\development-stages\collector-ai-integration`
- 완료 기준: `corepack pnpm verify:integration` 통과 (Node 24.15.0, pnpm 11.25.0). 옛 `pnpm verify`(C2 단계 guard)는 이 브랜치의 완료 기준이 아니다.
- 프로젝트 폴더가 `C:\Users\jacop\주식` → `C:\Users\jacop\프로젝트\주식`으로 옮겨졌다. worktree 연결은 `git worktree repair`로, 의존성 링크는 `corepack pnpm install --offline --frozen-lockfile --config.confirmModulesPurge=false`로 복구한다.

## 운영 중 (AWS Lightsail 서울, 52.79.247.25)

| 항목 | 상태 |
|---|---|
| 컨테이너 | `judoju-news-html-collector-collector-1`, 실행 중, 자동 재시작 |
| 이미지 | `judoju-news-html-collector:release-23874ac` (소스 `23874ac`, 2026-11-26 17:56 KST 배포) |
| 웹 수집 | **꺼짐**(2026-11-28 사용자 결정, `JUDOJU_WEB_NEWS=0`, 웹 요청 0). 이전에는 등록 39곳 중 약 10곳만 실제 링크 수집 |
| 텔레그램 링크 수집 | 켜짐 (`JUDOJU_TELEGRAM_LINKS=1`), 공개 채널 47개, 2026-11-26부터 신규 게시물만 |
| 방문 간격 | 같은 호스트 5~8초, 다른 호스트 사이 1~3초 |
| 상태 확인 | `scripts/ops/collector.ps1 status` |
| 배포·되돌리기 | `scripts/ops/collector.ps1 deploy` / `rollback` (아래 NEXT의 주의 참고). 2026-11-26 실제 서버에서 status·deploy·rollback을 시험했고, 검수 수정본을 이 스크립트로 배포함 |
| 접속 키 | worktree의 `.local-data/collector-cloud/ssh-lightsail/` (git 제외, 채팅·로그에 내용 출력 금지) |

## 클라우드 Supabase (개발 프로젝트 `judoju-news-dev`, 2026-11-27)

| 항목 | 상태 |
|---|---|
| 적용된 마이그레이션 | CLOUD02~CLOUD10C 8개 + CLOUD11 활성화(SQL, 기록 없음) + **CLOUD12A `20261127000107` cloud12a_company_scope**(2026-11-27): 로컬 51~55(종목 범위·종목 상세·종목 기사 섹터 블록 숨김·영향별 기업 배지·조건부 섹터 비노출)를 가드·사후 확인 포함 한 트랜잭션으로 적용. 적용 전 클라우드 함수 4개가 로컬 51 이전 정의와 같음을 해시로 확인. 새 함수 ACL은 대체 대상 함수에서 복사(클라우드엔 로컬 기본 권한 없음). `scripts/cloud12-render.mjs` → `supabase/cloud/company-scope-dev/apply.sql`, Codex READY |
| 공개 읽기(CLOUD10B→12A) | **실측 확인 완료(PASS, 2026-11-27 재발급)**: 읽기 함수 10개(종목 상세 `catalog_public_company` 추가) 성공, 거부 대상 6개 차단(편집 함수 42501·비공개 404). 인벤토리 v3 `docs/cloud/cloud10b-acl-inventory.json`(API 호출 가능 32개). 증명 `.local-data/cloud-preview/access-proof.json`(git 제외) |
| 키 | publishable 키만 `.local-data/cloud-preview/`(git 제외). 서비스·secret 키는 쓰지 않음 |
| 직접 호출 위험 | 개발 프로젝트 한정 사용자 수용(2026-11-27). 운영 전 재검토 |
| 온라인 조회 서버 | **운영 중**(2026-11-27): AWS 같은 서버에 도커 `judoju-news-read`(조회 서버 + Caddy). 주소 `https://52-79-247-25.sslip.io`(무료 sslip.io, Let's Encrypt 자동 인증서). Lightsail 방화벽 80·443 개방(CloudShell `open-instance-public-ports`, 기존 22 유지). 배포·상태 `scripts/ops/read-gateway.ps1 deploy|status` |
| 앱 연결 | 미리보기 환경에서 `EXPO_PUBLIC_APP_ENV=preview`, `EXPO_PUBLIC_READ_MODE=PREVIEW_SYNTHETIC`, `EXPO_PUBLIC_READ_API_URL=https://52-79-247-25.sslip.io`로 클라우드 조회 확인(홈·섹터). 클라우드에는 아직 게시 기사가 없음. 설치·알림 서비스(127.0.0.1:3100)는 아직 로컬 |
| 온라인 어드민(CLOUD11-online) | **운영 중, 소유자 로그인·TOTP 등록 완료**(2026-11-27). 실측(H8): 실제 세션 값으로 capability 없음·틀림 → 42501 EDITOR_ONLY(트랜잭션 롤백), 쿠키 없음·위조 쿠키·CSRF 없는 쓰기 → 401, 다른 출처·형식 로그인 → 403, 컨테이너 재시작 뒤 세션·로그인 제한 파일 유지. 배포 중 고친 것: QR은 서버가 otpauth URI로 PNG 생성(Supabase SVG가 브라우저에서 안 보임), Windows PowerShell의 브라우저식 User-Agent를 Supabase가 secret 키에 거부 → 운영 스크립트 UA 지정, 비밀번호 재설정 `admin-online.ps1 set-password`(9자 이상, 사용자 선택). 활성화 SQL 적용(편집 권한 21·세션 권한 3·관리자 1, 익명 직접 호출 42501), 회원가입 꺼짐 확인, `https://admin.52-79-247-25.sslip.io` 배포(이미지는 PC에서 빌드해 전송, 서버 1GB라 서버 빌드 불가). Codex 구현 검수 READY. 공개 인터넷 + 보강안: 주소 `https://admin.52-79-247-25.sslip.io`(예정), 소유자 1명, 비밀번호+TOTP(aal2), 세션 capability를 DB가 확인, secret 키는 broker 컨테이너에만. 계획 `docs/cloud/cloud11-online-admin-plan.md`, 활성화 SQL `supabase/cloud/admin-online-dev/activation.sql`(가드·사후 확인 포함, 재활성화 가능), 운영 `scripts/ops/admin-online.ps1 store-secret|deploy|status|revoke`(revoke는 이 PC에서 secret 키로 DB 확인 4단계 + 영수증) |
| 게시 경로 1A(로컬) | **완료**(2026-11-27): AI 초안 6건이 로컬 접수함에 들어와 실데이터 검증·미리보기 통과(공개 노출 없음, 게시·예약은 1B까지 차단). 계획 `docs/publish-stage1-plan.md` |
| 게시 경로 1B(로컬) | **구현**(2026-11-27): 마이그레이션 59~61 로컬 적용, 한 번에 한 종류만 공개(스위치), 실데이터 게시·철회·만료, 검토 모드 조회 서버(62332)와 앱 띠·배지. 계획 `docs/publish-stage1b-plan.md` |
| 게시 경로 1C(로컬) | **구현**(2026-11-27): 마이그레이션 62 로컬 적용, 편집자가 새 AI 버전을 채택해 다시 게시, 닫힌 실데이터 이슈 정리. 계획 `docs/publish-stage1c-plan.md` |
| 게시 경로 2A(클라우드) | **적용·운영 중**(2026-11-28, 사용자 승인): CLOUD13 `20261128000108` cloud13_real_intake(로컬 56~62를 클라우드용으로 렌더링, 클라우드 관측값과 같게 만든 연습 DB에서 사전 검증, Codex READY) → 접수 전용 역할 `judoju_ai_intake`(풀러 로그인, `ai_intake.submit`·`withdraw`만, 비밀번호는 SCRAM 검증값만 SQL Editor에, 원문은 서버 `$base/intake/db.json`에만) → 어드민 채택 권한(편집 함수 22개) → 실데이터 모드 ON(공개 읽기는 합성 유지, 실데이터 게시·예약 차단 실검사) → pg_cron 켜고 `judoju-ai-inbox-cleanup` 매일 04:00 KST. 처리기 푸시 ON: 첫 전달 12건 모두 RECEIVED(클라우드 실데이터 DRAFT 12, 공개 0). 인벤토리 v4·공개 읽기 증명 재발급·조회 서버 재배포. 비상 회수 `scripts/ops/ai-intake-online.ps1 revoke`, 푸시 끄기 `scripts/ops/ai-processor.ps1 push-off` |
| 남은 것 | 온라인 어드민에서 실데이터 초안 검토·채택 화면 확인(소유자 로그인 필요), CLOUD11 남은 실측, 2B(클라우드 검토용 공개 읽기), 설치·알림 서비스 온라인화, 운영 도메인(추후) |

## AI 처리기 (같은 서버, 2026-11-28 저녁 갱신: 이미지 `judoju-news-ai-processor:341776d` = `96e607a` + 기간어 날짜 사실 허용. 이전 13:05 KST 갱신: 이미지 `judoju-news-ai-processor:c36dbc7` — 기업 보도자료·뉴스룸·IR 피드 발견(367곳, 사이트당 하루 1회, robots·5초 간격, 첫 방문 3billion.io FOUND 2건)과 GNews Essential 뉴스 신호(15분마다 3요청, 첫 회 75건, 하루 최대 300회) 가동. 클라우드 CLOUD14 `20261128000109`로 실데이터 출처 369곳. 이전 갱신(11:45: 이미지 `judoju-news-ai-processor:35cfbf2` = 조정 커밋 + 2A S5 전달 대기열, 실행 모드 유지, 클라우드 푸시 ON; 아래 표의 d591f92 내용은 이전 기록)

| 항목 | 상태 |
|---|---|
| 컨테이너 | `judoju-news-ai-processor-1` (compose 프로젝트 `judoju-news-ai`), 이미지 `judoju-news-ai-processor:d591f92` (2026-11-28 KST) = 실행 중이던 `4da659e` + 실데이터 조정 커밋(`f01ea19`·`8950eee`·`0d9de38`)만 cherry-pick. **2A S5 클라우드 전달 대기열(`26e8061`)은 승인 전이라 서버에 넣지 않았다**(로컬 브랜치 `deploy/ai-4da659e-plus-tuning`, 임시 worktree에서 배포). 프롬프트 `BACKLOG_PROMPTS_V13` |
| 실행 | `JUDOJU_AI_EXECUTE=1`, 원문 읽기·AI 호출 ON, **하루 호출 상한 150**(선별 gpt-6-luna, 작성 gpt-6.1-sol, 검증 gpt-6.2-sol) |
| 근거 | DART 공시는 OpenDART API로만(관심 기업 339곳). 증권사 사이트 허가는 OFF(텔레그램 링크는 신호). 뉴스는 신호로만 |
| 결과 | 검증 통과 초안 누적 저장 15건(`issues`, 버전 포함, 게시 권한 없음). 2026-11-28 조정으로 동성화인텍(v2)·심텍 신주인수권부사채·엘앤에프 제10회 전환사채·알테오젠 마일스톤·제이앤티씨 채무보증·빛과전자 전환사채 취득 추가. 모델 호출 누적 약 250건, 하루 상한 150 |
| 입력 | 수집기 볼륨을 읽기 전용 연결로 10분마다 import |
| 설정·키 | 서버 `/home/ubuntu/.local/share/judoju-ai/config/config.json`, `secrets/openai.key`·`opendart.key`(600). 로컬 원본은 worktree `.local-data/ai/`, `.local-data/dart/` |
| 운영 | `scripts/ops/ai-processor.ps1 status|deploy [-Execute]|stop` |

## 코드에는 있지만 운영에 연결되지 않은 것

- AI 초안의 게시: 검증 통과 초안은 처리기 SQLite(`issues`)에만 있고 관리자·DB·앱으로 넘기지 않는다.
- 발견 API 어댑터: TickerTick·공급처 중립 형식 파일 가져오기(네트워크 호출 없음). Finlight 전용 어댑터 없음(문서 미확인).
- 앱 상세 화면: 1차·보도 출처 구분과 투자 권유 아님 고지 표시. DB 게시 경로는 아직 출처 구분을 넘기지 않음.
- 어드민 hosted 로그인·쓰기: 미확인(2026-11-26 상태 `control:null`, `authRoleApplied:false`).
- 원문 보관·삭제 규칙(2026-11-26): AI 처리기에 배포돼 적용 중.

## 미해결 검수

- 2026-11-26 Claude(독립 리뷰 에이전트)·Codex(`codex exec`, gpt-5.6-sol, 읽기 전용) 이중 검수: 범위 `1862249..a92892c`. P0 없음. 지적 사항은 `23874ac`에서 수정(수정본 재검수는 아직). 수용한 항목: 원문 보관 기한이 지나면 진행 중 작업이 있어도 본문을 지운다(작업은 CONTEXT_CHANGED로 안전하게 보류됨).
- Codex CLI는 ChatGPT 계정에서 `gpt-5.6-sol`·`codex-auto-review`만 사용 가능(설정의 `gpt-6.1-sol`은 거절됨).
