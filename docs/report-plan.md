# 텔레그램 증권사 리포트 읽기 · 리포트 기반 분석 기사 계획 (rev 5, 2026-11-29)

사용자 지시 (2026-11-29):
- "텔레그램 링크 열어서 리포트인지 뉴스인지 체크 … 리포트 링크 > 주가변동 이슈(08:10~20:00)인 경우 … 기사 작성 (원문 출처 리포트로)"
- "증권사 사이트 직접 들어가도 되는데 기준은 상세에 엑셀시트 들어가서 시간대별로 수집하지 말라는 뜻"
- "텔레그램 살펴봐봐 증권사 리포트가 사이트가 아닌 직접링크일거야"
- "핵심 내용만 인용하고 분석을 많이 하는게 좋을듯 현재 처럼"

## 확인한 사실 (2026-11-29, 링크당 1회 열람)
- 텔레그램 리포트 링크 325개: PDF 직접 154(LS증권·메리츠·교보), 단축 링크 81(제이조AI·NH·키움 → 증권사 파일 서버), 파일 주소 14(한화), 리포트 본문 HTML 74(제이조AI 중국시장), 상세 페이지 2(키움).
- 표본 7개 중 6개 PDF(4~26쪽), pdf.js + 한글 CMap으로 첫 3쪽에서 한글 1,400~2,100자. 단축 링크 목적지: money2.daishin.com, download.nhqv.com.

## §1 접속 기준
- 허용: **텔레그램에 올라온 그 링크 하나**. HTTP 3xx와 meta refresh를 합쳐 **정확히 최대 3번** 이동(4번째는 `REDIRECT_LIMIT` 보류), 매번 https, 각 호스트 robots.txt, 같은 호스트 5초 이상, 응답 8MB·20초. 받은 문서 안의 링크는 따라가지 않는다(HTML 리포트도 그 페이지만).
- 계속 금지: 시트의 증권사 사이트 목록 정기 순회(`JUDOJU_WEB_NEWS=0` 유지), 기업 피드 순회의 증권사 도메인(`isBrokerHost` 제외 유지), 텔레그램이 아닌 출처의 증권사 링크(보류 `BROKER_SITE_NOT_ACCESSED`).
- 매 단계(요청 직전·직후·파싱 후·저장 전) 허가(grant)를 다시 확인한다(기존 `authority()` 패턴). 허가가 취소되면 `AUTHORITY_CHANGED`로 버린다.

## §2 허가와 출처 신뢰도
- REPORT 출처 ENABLED(버전 `telegram-report-20261129`, 근거 = 위 사용자 지시, 원문 7일, `publicationAuthorized:false`):
  - 증권사 자체 호스트(`provenanceVerified:true`): msg.ls-sec.co.kr(LS증권), home.imeritz.com(메리츠), www.iprovest.com(교보), bbn.kiwoom.com·www.kiwoom.com(키움), m.nhsec.com·download.nhqv.com(NH), money2.daishin.com(대신), www.hanwhawm.com(한화). `issuer` = 증권사 이름.
  - 중계 호스트(`provenanceVerified:false`): r.jayjoai.com(단축 링크 — 최종 목적지가 위 증권사 호스트면 그 증권사로 확인), report.jayjoai.com(제이조AI 자체 시장 리포트 — 신호·근거 연결에만 쓰고 기사 사실로는 쓰지 않음).
- 새 리디렉션 목적지는 `REDIRECT_SOURCE_UNREGISTERED` 보류(상태에 호스트만), 추가는 같은 절차.
- 추가(2026-11-30, 사용자 "텔레그램 모든 증권사 주소 등록해줘"): 텔레그램 리포트 링크에 나온 증권사 자체 호스트 10개(`data/report-hosts-extra.json`:
  하나·SK·상상인·유진·현대차 2·삼성·흥국·한국투자, 그리고 처리기에는 11-29 승인으로 이미 있었으나 클라우드 목록에서 빠진 NH 모바일 — 이것은 기존 권한·버전 그대로, 클라우드 목록에만 추가). 각 호스트의 robots.txt를 그대로
  따른다(하나 403·SK 리디렉션·상상인 HTML·NH 모바일 전체 차단은 등록해도 읽지 않음). 중계·모음 사이트(jayjoai)는 증권사가 아니므로 제외.
  클라우드 CLOUD21(허용 목록에만 추가, 공식 아님). 이전에 `BROKER_SITE_NOT_ACCESSED`로 막힌 텔레그램 링크는 권한이 생기면 정비가 다시 대기열에 올림.

## §3 PDF·리포트 본문 추출
- (2026-12-01) 일부 증권사 다운로드 주소(흥국증권 download.do)는 PDF를 application/octet-stream으로 보낸다. 내용이 PDF 서명(%PDF-)으로 시작할 때만 PDF로 읽는다. 다만 흥국증권 서버는 처리기(AWS 서울)에서의 접속을 받지 않아(연결 시간 초과, 2026-12-01 확인) 실제로는 읽히지 않는다. 우회 경로는 쓰지 않는다.
- 열람 전용 뷰어(삼성·한국투자 streamdocs, 현대차 Synap 이미지 변환·앱 화면)는 페이지에 문서가 없고 뷰어 내부 API로만 내용을 준다. 증권사가 파일 대신 열람만 허용한 것으로 보고 내부 API를 쓰지 않는다(보류 유지).
- `pdfjs-dist@4.10.38` legacy 빌드(Apache-2.0). 배포 스크립트가 정확한 버전을 설치 스크립트 없이 받고, **npm 레지스트리 무결성 값(sha512)을 스크립트에 고정해 대조**, LICENSE·CMap 포함 여부 확인 후 이미지에 넣는다. 이미지 검사 단계에 네트워크 없이 고정 한글 PDF를 추출하는 smoke test 추가.
- 격리: 파싱은 `worker_threads` 작업자에서, `resourceLimits`(old space 256MB), 20초 뒤 `terminate()`(강제 종료), 입력은 `Uint8Array`만. 옵션: `isEvalSupported:false`, `disableFontFace:true`, `useWorkerFetch:false`, `useSystemFonts:false`, 로컬 `cMapUrl`·`cMapPacked:true`, `standardFontDataUrl` 로컬. 앞 12쪽, 텍스트 항목 20만 개·본문 4만 자·6만 바이트 한도. 암호화·손상 PDF는 `PDF_UNREADABLE` 보류(재시도 없음), 시간 초과·메모리 초과는 `PDF_EXTRACT_LIMIT` 보류.
- 제목: 첫 쪽 위쪽(앞 300자)에서 회사명·종목코드가 든 줄, 없으면 메타데이터 Title, 없으면 첫 의미 있는 줄.
- 작성일과 근거(`dateBasis`): 첫 쪽에 보이는 날짜(`2026.11.26`, `2026년 11월 26일`, `2026/11/26`)가 텔레그램 최초 확인 −14일~+1일이면 `VISIBLE_REPORT_DATE`; 아니면 PDF CreationDate가 같은 범위면 `PDF_METADATA`; 아니면 `TELEGRAM_FIRST_SEEN`이고 이때는 **작성일 미확인, 확인일**로만 표시.
- HTML(report.jayjoai.com): 기존 본문 추출, 실패 시 `ARTICLE_BODY_NOT_IDENTIFIED`.
- 원문은 7일 보관, 공개·재배포하지 않는다.

## §4 회사 판별 (모델 호출 없음)
- 대상 영역: 첫 쪽 앞 300자(표지 제목 부분)만. 면책문·비교기업 표는 보지 않는다.
- 종목코드: 명시 표기만 — `(A123456)`, `(123456)`, `123456 KS`/`KQ` — 고정 해시 `stock-master.json`으로 companyId. 회사명: 같은 영역에서 `namesInTitle` 규칙.
- 결과: 코드와 이름이 같은 회사 하나 → 확정. 서로 다른 회사가 둘 이상이거나 코드·이름이 충돌 → `HOLD_REPORT_COMPANY_AMBIGUOUS`. 없음(업종·전략 리포트) → `HOLD_REPORT_COMPANY_UNKNOWN`. 판별 근거(코드/이름/위치)를 payload에 저장.
- 리포트 신호(`kind REPORT`)에 제목을 붙인다(급변 종목 "설명됨" 판정용). 뉴스 매칭(`matchIssues`)에는 계속 넣지 않고, 확정 회사가 있는 리포트 문서는 그 회사의 근거 문서(`via REPORT`)가 된다.

## §5 급변 종목 조건과 재대기
- `mover_days(company_id, kst_day, first_at)` — 가격·등락률 없음, 7일 보관. KIS 국내 회차가 **state OK(coverage 기준 통과)이고 08:10~20:00 안**일 때만 한 트랜잭션으로 기록(INSERT OR IGNORE).
- 리포트(확정 회사, 텔레그램 최초 확인의 KST 날짜 = 오늘)가 그 회사의 오늘 `mover_days`에 있으면 TRIAGE로. 아니면 `HOLD_REPORT_NO_MOVE`.
- 재대기: 급변 단계가 오늘 새로 급변한 회사에 대해, 같은 KST 날짜의 `HOLD_REPORT_NO_MOVE` 리포트를 한 번만 TRIAGE로(payload `requeuedDay`). 리포트 먼저/급변 먼저, 재시작, 자정(날짜가 다르면 안 올림), 중복 회차 모두 한 번.

## §6 모델 예산
- `runs`에 `budget_class`(GENERAL|REPORT) 열. REPORT 근거 문서가 포함된 실행(선별·작성·검증 모두)은 REPORT. 실행 예약 트랜잭션에서 **전체 하루 150과 REPORT 하루 30을 함께** 검사(KST 하루). REPORT 30을 넘으면 `MODEL_REPORT_BUDGET`로 다음 KST 자정까지 대기.

## §7 기사 작성 규칙 (사용자: "핵심 내용만 … 분석을 많이")
- **직접 인용 없음.** 작성기는 지금처럼 원문을 보지 않고 검증된 사실 묶음만 받는다. 리포트에서 쓰는 사실은 투자의견·목표주가·실적 추정·핵심 근거(사실 요약) 뿐이고, 출처 귀속 문장으로 쓴다. 기존 독창성 검사(원문과 36자 연속 중복 거부)를 그대로 적용한다.
- 의견 표시: "OO증권은 OO일 보고서에서 투자의견 ○○, 목표주가 ○원을 제시했다"처럼 **작성일 당시 증권사 의견**으로 쓰고 사실과 구분한다. 서비스 자체의 매수·매도 권유, "리포트 때문에 주가가 움직였다" 같은 인과 서술은 금지(프롬프트 규칙 + 검증 지시).
- 출처: 증권사명·보고서 제목·작성일(또는 "확인일")·원문 링크(`REPORTED` 역할). 첫 쪽에 애널리스트 이름이 명시 패턴(`Analyst 이름`, `연구원 이름`)으로 있으면 함께 표기.
- 검증: 리포트 근거 기사는 출처 귀속 문장 필수, 숫자는 기존 사실 대조, 표·차트·면책문 내용 금지.

## §8 클라우드 전달 (사용자 승인 전 차단)
- 처리기 설정 `reportDeliveryApproved`(기본 false). false면 REPORT 근거가 하나라도 있는 초안은 **`enqueueSubmit` 자체를 하지 않는다**(전달 대기열에 들어가지 않음, 사유 `REPORT_DELIVERY_NOT_APPROVED` 기록). 푸시 ON이어도 연결·전송 0회.
- 사용자가 승인하면: 클라우드 `real_mode.allowed_source_hosts`에 리포트 호스트 추가(DB 변경, 별도 묶음) + 설정 true + 보류 초안 명시적 재대기.

## 시험
- 접속: 텔레그램만 읽기, 비텔레그램 증권사 보류, 기업 피드 제외 유지, 3번/4번 이동 경계(3xx+meta refresh), https·robots·간격·크기·시간, 문서 안 링크 미추적, 미등록 목적지 보류, 허가 취소 중 요청·파싱 경합.
- 추출: 고정 한글 PDF 텍스트·제목·작성일 근거 3종, 쪽·항목·글자 한도, 손상·암호화 PDF, 작업자 강제 종료·메모리 초과, 이미지 smoke test.
- 회사 판별: 명시 코드만, 이름·코드 충돌, 여러 회사, 업종 리포트, 판별 근거 저장.
- 급변 조건: 리포트 먼저/급변 먼저, 재시작, 자정, 중복 회차 → 한 번만 TRIAGE; `mover_days`에 가격 없음, state OK일 때만 기록.
- 예산: REPORT 30·전체 150 동시 검사(경합 포함).
- 전달: 푸시 ON에서도 REPORT 초안 전송 0회, 승인 후 재대기.
- 작성: 출처 귀속 필수, 인과·권유 표현 지시 존재, 독창성 검사 유지.
- `verify:integration`, Codex 구현 검수, 배포 후 실제 리포트 몇 건 처리 확인.

## rev 3 보완 (Codex rev 2 지적 반영 — 아래가 위 내용보다 우선)

### R1 PDF 격리 (§3 대체)
- 파싱은 **별도 자식 프로세스**(`child_process.fork`, `--max-old-space-size=256`)에서 한다. 부모는 20초 제한과 함께 자식의 RSS(`/proc/<pid>/status` VmRSS)를 200ms마다 보고 512MB를 넘으면 `SIGKILL`. 자식이 죽거나 비정상 종료하면 `PDF_EXTRACT_LIMIT` 보류, 부모 처리기는 계속 돈다. 한 번에 자식 하나.
- 시험: 자식 안에서 큰 외부 메모리(ArrayBuffer)·무한 루프를 일으키는 가짜 파서로 부모가 살아남고 보류 사유가 남는지.

### R2 텔레그램 최초 확인 시각 (§3·§5)
- 텔레그램 가져오기에서 작업이 **처음 만들어질 때만** payload에 `telegramFirstSeen`(그 링크의 수집기 관측 시각)을 쓴다(이후 바뀌지 않음).
- 이 값이 없는 기존 보류 작업(이번 변경 전 리포트 325개 등)은 날짜 근거가 없으므로 `HOLD_REPORT_DATE_UNKNOWN` — 선별·작성으로 가지 않는다(리포트 신호·근거 연결만).

### R3 급변 기록과 재대기 (§5 대체)
- `mover_days(company_id, kst_day, first_at, PRIMARY KEY(company_id,kst_day))`. 그 **회차의 |등락률|≥5% 목록만** 기록.
- `report_docs(job_id PRIMARY KEY, company_id, report_day, requeued_day)`(리포트 판별 결과, report_day = telegramFirstSeen의 KST 날짜).
- 한 트랜잭션: `INSERT OR IGNORE mover_days` → 새로 들어간 회사에 대해 `UPDATE report_docs SET requeued_day=? WHERE company_id=? AND report_day=? AND requeued_day IS NULL` → 그 job들만 `HOLD_REPORT_NO_MOVE → TRIAGE`. 리포트가 나중에 오면 판별 시점에 `mover_days`를 보고 바로 TRIAGE(같은 트랜잭션에서 requeued_day 기록). 어느 순서·재시작·중복 회차에도 한 번.

### R4 전달 차단 전 경로 (§8 대체)
- `draft_exports`에 `has_report INTEGER NOT NULL DEFAULT 0`(내보낼 때 근거 문서 kind로 결정, 이후 불변).
- `reportDeliveryApproved`가 false이면: (1) 초안 확정 시 enqueue 안 함, (2) 시작 시 READY 백필에서 has_report 제외, (3) 전송기(sender)가 has_report 제출을 보내지 않고 대기 중인 것은 `REPORT_DELIVERY_NOT_APPROVED` 격리 상태로. true→false로 바뀌면 다음 주기에 대기 중인 REPORT 제출을 격리.
- 시험: 처음 시작, 재시작 백필, 푸시 ON 전송 0회, true→false 전환.

### R5 출처 자격과 HTML (§2·§4)
- 문서 출처에 `provenanceVerified`를 그대로 저장(이미 있는 필드). false(제이조AI 자체 리포트)면 기사 사실로 못 쓰고(기존 `ORDINARY_FACT` 규칙) **근거 연결(`via REPORT`)에도 넣지 않는다**. 리포트 신호 제목만 남는다.
- HTML 리포트 경로는 모든 리포트 호스트에 같다: 받은 페이지에서 본문 추출, 실패하면 `ARTICLE_BODY_NOT_IDENTIFIED` 보류. 키움 상세 페이지도 같은 경로(페이지 안 링크 미추적).

### R6 표·차트·면책 제외 (§3·§7)
- 결정적 전처리 후의 텍스트만 문서 본문이 된다(모델·검증기는 이것만 본다): 앞 3쪽만, 줄 단위로 숫자·기호가 60% 이상인 줄(표 행)·차트 축/범례 같은 짧은 숫자 줄 제거, 면책·고지 시작 표지("Compliance Notice", "본 조사분석자료는", "고지사항", "투자의견 및 목표주가 변동", "이해관계") 이후 전부 제거. 단, 표지의 투자의견·목표주가 줄("투자의견 Buy", "목표주가 36,000원")은 표 행이라도 남긴다.

### R7 진리표 (P2)
- 회사: 코드만 → 그 회사 / 이름만 → 그 회사 / 같은 회사 반복 → 그 회사 / 확정 회사 하나 + 목록에 없는 이름 → 그 회사 / 서로 다른 목록 회사 둘 이상 또는 코드·이름 불일치 → AMBIGUOUS / 없음 → UNKNOWN.
- 날짜: 첫 쪽 텍스트 순서에서 범위 안의 **첫 번째** 날짜.

### R8 예산 열 (P2)
- `runs.budget_class TEXT NOT NULL DEFAULT 'GENERAL' CHECK(budget_class IN ('GENERAL','REPORT'))`(ALTER로 추가, 기존 행 GENERAL). 실행 예약 전에 문서들로 분류를 정하고 바꾸지 않는다. 같은 트랜잭션에서 오늘 전체 ≥150이면 `MODEL_DAILY_BUDGET`, REPORT이고 오늘 REPORT ≥30이면 `MODEL_REPORT_BUDGET`.

### R9 표현 검증 (P2)
- 결정적 검사 `REPORT_WORDING`(리포트 근거 기사만): 서비스가 직접 권하는 표현(“매수하라/매도하라/사라/팔라/매수 추천/지금 사야”), 리포트를 주가 움직임의 원인으로 쓰는 표현(“보고서(리포트) (때문|영향|여파)에 … (급등|급락|상승|하락)”), 투자의견·목표주가를 말하는 문장에 증권사명과 날짜 귀속(“OO증권은 … 보고서에서”)이 없는 경우를 보류. 이 세 가지를 담은 고정 초안으로 거부되는지 시험.

## rev 4 보완 (Codex rev 3 지적 반영 — R1·R3·R4·R6·R9를 대체)

### R1' PDF 추출 전용 컨테이너 (운영체제가 메모리를 막음)
- 같은 이미지로 compose 서비스 `pdf-extractor`를 하나 더 둔다: `network_mode: none`, `read_only: true`, `mem_limit: 768m`, `memswap_limit: 768m`, `pids_limit: 64`, `cpus: 1`, `restart: unless-stopped`, 사용자 node.
- 처리기와는 공유 볼륨 `pdfq`(입력 `in/`, 출력 `out/`)로만 주고받는다. 처리기가 `in/<id>.pdf`(0600, 원자적 이름 바꾸기)를 쓰면 추출기가 하나씩 처리해 `out/<id>.json`(텍스트·쪽 수·메타데이터)을 쓰고 입력을 지운다. 처리기는 최대 30초 기다리고, 없으면 입력을 지우고 `PDF_EXTRACT_LIMIT` 보류.
- 추출기가 메모리 초과로 죽어도 cgroup 안에서만 죽고(도커가 다시 띄움) 처리기는 계속 돈다. 추출기는 파일 하나당 20초 제한(넘으면 스스로 종료 → 재시작).
- 시험: 가짜 파서로 메모리 폭주·무한 루프 → 처리기 쪽 30초 시간 초과 경로; 배포 후 서버에서 `docker inspect`로 메모리 제한·네트워크 없음 확인, 실제 리포트 PDF 1건 왕복.

### R3' 급변 조건 유지와 원자적 재대기
- `mover_days` 기록 조건: KIS 국내 회차 **state OK(coverage 기준 통과)**, 08:10~20:00 안, 그 회차의 |등락률|≥5% 목록. 셋 다 맞을 때만.
- 재대기는 한 문장: `UPDATE jobs SET state='TRIAGE' WHERE state='HOLD_REPORT_NO_MOVE' AND id IN (SELECT job_id FROM report_docs WHERE company_id=? AND report_day=? AND requeued_day IS NULL)` 후 **바뀐 job만** `report_docs.requeued_day` 기록(같은 트랜잭션). 상태가 이미 다르면 requeued_day를 쓰지 않는다.

### R4' 전송 직전 승인 재확인
- 전송기는 REPORT 제출 **각각을 보내기 직전**(재시도 포함) 승인 값을 설정 파일에서 캐시 없이 다시 읽고(읽기 실패 = 미승인), 미승인이면 보내지 않고 격리. 시험: 꺼낸 뒤·네트워크 호출 전에 승인이 꺼지는 경우.

### R6' 산문만 남기기 (PDF·HTML 공통)
- HTML은 추출 전에 `<table>`·`<figure>`·`<svg>`·`<canvas>` 요소를 지운다. 이후 PDF·HTML 모두 같은 규칙: 줄을 문장으로 나눠 **산문 문장만** 남긴다 — 한글 20자 이상이고 숫자·기호 비율 30% 이하이며 한국어 문장 끝(다.·음.·임.·함.·요.)이나 마침표로 끝나는 문장. 예외로 표지의 투자의견·목표주가 한 줄은 남긴다. 면책·고지 표지 이후는 전부 제거.
- 회사 판별의 "표지 영역" = 이 전처리 **전** 본문의 앞 300자(PDF 첫 쪽, HTML 본문 시작).

### R9' 표현 검사 확대
- 정규화(공백 제거, NFKC) 후 문장 단위로 검사:
  - 권유: `매수(해야|하라|하자|할s*때|할s*만|기회|추천|권고)`, `매도(해야|하라|권고)`, `비중s*(확대|축소)`, `(사야|팔아야|담아야)` — **증권사 귀속**(`(증권|투자증권|리서치)[^.]{0,20}(은|는|이|가)`와 `(보고서|리포트)`)이 같은 문장에 없으면 보류.
  - 인과: `(보고서|리포트|목표주가s*(상향|하향))[^.]{0,40}(후|뒤|때문|영향|여파|힘입|이끌|견인|끌어올|밀어올)[^.]{0,40}(급등|급락|상승|하락|올랐|내렸)`는 귀속과 상관없이 보류.
  - 투자의견·목표주가를 말하는 문장에 증권사명 + 날짜(또는 "보고서에서")가 없으면 보류.
- 시험: 거부 표본(“매수해야 한다”, “비중 확대가 유효하다”, “보고서 발표 후 급등”, “목표주가 상향이 상승을 이끌었다”)과 허용 표본(“OO증권은 26일 보고서에서 비중 확대를 권고했다”, “OO증권은 보고서에서 목표주가를 36,000원으로 낮췄다”).

## rev 5 보완 (Codex rev 4 지적 반영)

### R4'' 최종 결정은 서버(클라우드 접수 RPC)에서
- 처리기의 승인 값은 **앞단 차단**일 뿐이다. 최종 결정은 클라우드 접수 함수가 **같은 트랜잭션 안에서** `real_mode.allowed_source_hosts`로 출처 호스트를 검사하는 기존 규칙이다(지금 DART·KIND만 → 리포트 출처 초안은 서버가 거부). 승인 = 허용 목록에 리포트 호스트를 넣는 DB 변경, 승인 취소 = 빼는 DB 변경 → 서버에서 원자적으로 적용되므로 처리기 쪽 경합(재확인 직후 취소)이 있어도 접수되지 않는다.
- 시험: 처리기 승인 true로 강제해도 허용 목록에 없는 리포트 호스트 초안은 접수 RPC가 거부(기존 접수 시험 재사용, 로컬 DB).

### R9'' 인과 검사는 어순과 무관
- 한 문장 안에 (a) 리포트 쪽 말(`보고서|리포트|목표주가|투자의견`), (b) 주가 움직임 말(`급등|급락|상승|하락|올랐|내렸|강세|약세|주가`), (c) 인과 말(`때문|영향|여파|힘입|덕분|이끌|견인|끌어올|밀어올|촉발|불러`, `후|뒤`는 (a) 다음에 올 때)이 **모두** 있으면 귀속과 상관없이 보류.
- 거부 표본에 "OO증권은 보고서에서 목표주가 상향이 상승을 이끌었다" 추가. 허용 표본: 주가 움직임과 리포트 의견이 **다른 문장**에 있는 경우.

### R6'' PDF 보수 규칙
- 캡션·출처 줄 제거: `^(그림|도표|표|Figure|Chart|Table|자료\s*:|주\s*:|출처\s*:)`로 시작하는 줄.
- 전처리 뒤 산문이 300자 미만이면 `HOLD_REPORT_TEXT_TOO_LITTLE`(선별로 보내지 않음).
- 거부 표본: 산문처럼 보이는 표 셀("2026E 매출액은 1,234억원으로 전년 대비 증가"가 표 행 안에 반복), 그림 캡션.

### R4''' 서버 쪽 직렬화 (rev 5 보완)
- 지금(승인 전)은 허용 목록에 리포트 호스트가 없으므로 취소할 승인이 없고 경합도 없다 — 리포트 출처 초안은 언제나 거부된다.
- 승인 묶음(사용자 승인 후 별도 DB 변경)에서 함께 바꾼다: 접수 RPC가 `private.real_mode` 행을 `SELECT … FOR SHARE`로 읽고 그 잠금을 쓰기 끝까지 유지, 승인 취소는 같은 행의 `UPDATE`(행 잠금)로 한다. 그러면 취소는 진행 중인 접수가 끝날 때까지 기다리고, 취소 뒤 시작한 접수는 새 목록을 본다. 시험: 두 세션에서 접수와 취소를 겹치게 실행(로컬 DB).
- 이번 처리기 단계의 범위에는 DB 변경이 없다.
