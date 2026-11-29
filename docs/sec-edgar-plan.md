# SEC EDGAR 8-K 보도자료 — 계획 rev 1 (2026-11-30)

사용자 결정(2026-11-30): SEC가 요구하는 연락처 User-Agent에 사용자가 지정한 전용 Gmail 주소를 쓴다(사용 승인 메시지, 주소는
여기 적지 않음). 이 주소는 서버 비공개 파일(권한 600)과 로컬 `.local-data/sec/sec-contact.key`(git 제외)에만 두고,
저장소·로그·상태 파일에는 남기지 않는다. 미국 연방정부 공시 시스템의 공개 문서이며, 원문 문장 대신 사실을 뽑아 한국어로 새로 쓴다.

## 1. 대상 (`data/sec-filers.json`)
- 기획 시트(`data/us-sector-members.json`)의 미국 종목 326개 전체를 SEC 자체 종목 파일(`/files/company_tickers.json`)로 CIK에 연결한다.
  RSS가 없어 해외 기업 목록에서 빠진 회사도 포함된다. 해외 기업 목록에 있는 회사는 같은 issuerId를 쓴다.
- 생성: `node scripts/tools/overseas/sec-filers.mjs --contact-file .local-data/sec/sec-contact.key`.
- 서식: 8-K만, 항목 1.01(중요 계약)·2.01(인수·처분)·2.02(실적)·7.01(공정공시)·8.01(기타 중요 사건)이 하나라도 있는 것. 8-K/A, 6-K는 제외.

## 2. 출처와 권한
- 처리기 설정에 `www.sec.gov` OFFICIAL 출처 하나를 두고 `secFilers`(CIK·issuerId·이름·티커)를 단다(`enable-overseas-sources.mjs`).
- 권한은 경로 단위다. `/Archives/edgar/data/<목록의 CIK>/<18자리 접수번호>/<파일>`(쿼리 없음)만 권한이 있고, 그 권한의 발행처는 그 CIK의 회사다.
  다른 경로(`/cgi-bin`, `/search`, 홈 등)와 목록에 없는 회사의 문서에는 권한이 없다.
- 국내 기업 사이트 루프와 해외 피드 루프는 이 출처를 다루지 않는다.

## 3. 수집 (`sec-filings.mjs`)
- 회사별로 `https://data.sec.gov/submissions/CIK##########.json`(SEC 공식 API)을 읽고, 새 8-K마다 접수 색인 페이지
  `…/<접수번호>-index.htm`을 한 번 읽어 EX-99.1(없으면 첫 EX-99.x) 문서를 찾아 일반 작업으로 넣는다. 본문은 원문 읽기 경로가 읽는다.
- 예의: 연락처 User-Agent(`JudojuNews/1.0 <주소>`, SEC 호스트에만, 주소가 없으면 SEC 요청 없음), 호스트별 robots.txt(robots가 막는
  `/cgi-bin`·`/search`는 쓰지 않음), 한 번에 한 회사, 새 회사는 15초에 하나, 회사마다 2시간 간격, 스캔당 색인 2개까지,
  data.sec.gov 요청 간 1초·www.sec.gov 5초(SEC 한도 초당 10회보다 훨씬 적음). 429·5xx는 모든 SEC 요청을 멈춘다(Retry-After 전부 존중,
  최소 1시간). 401·403·451은 www.sec.gov를 영구 격리한다(해외 격리 표, 수동 해제).
- 제출 목록 응답은 8MB까지(대형 금융사 JSON이 4MB를 넘음, 2026-11-30 실측 JP모건 4.66MB).
- 창: 처음 48시간, 이후 7일. 읽은 접수번호(색인 404·410 포함)는 8일간 기억해 색인을 다시 읽지 않는다.
- 게시 시각: EDGAR 첨부에는 날짜 표지가 없으므로 스캐너가 기록한 SEC 접수 시각(acceptanceDateTime)을 쓴다. 스캐너가 찾지 않은
  SEC 링크(예: 텔레그램)는 날짜 미확인으로 보류된다.
- 403은 SEC가 한도 초과나 User-Agent 문제에도 돌려주므로, 격리되면 원인을 확인하고 `overseas_feeds`의 www.sec.gov 행을 수동 해제한다.
- 본문: EDGAR HTML은 기사 표지가 없으므로 문서 전체 글을 본문으로 쓰고 표(재무제표)는 뺀다. 제목은 발행 회사 이름과 파일 이름이다.
- 모델 예산: 해외 문서 하루 20회 몫을 함께 쓴다.

## 4. 한국 경로
- 발행처는 해당 CIK의 회사(issuerId)다. 기업 발행처 규칙(rev 5 §4)과 같이 기획 시트의 섹터 연결로만 한국 경로를 인정한다.
  `data/sec-filers.json`의 티커로 시트 섹터를 찾는다.

## 5. 게시 경로
- 출처 역할 PRIMARY, 출처 시장 US. 랭킹의 근거 기관은 `issuer:<issuerId>`.
- 마이그레이션 68 / CLOUD18: CLOUD17 목록 위에 www.sec.gov를 official과 allowed(보고서 호스트 앞)에 추가(허용 513, 공식 505). 사전 가드는
  CLOUD17 정확 지문·버전 20261129000113, 기록 버전 20261130000115. 복원 SQL(버전 116)은 쓰기 표를 SHARE 잠금하고 www.sec.gov를 인용한
  살아 있는 게시본·AI 초안·편집 초안이 없을 때만 CLOUD17로 되돌린다.
- 순서: CLOUD18 적용·확인 → 처리기 배포(`SEC_IN_CLOUD = true`, 배포 묶음에 `data/sec-filers.json`과 비공개 연락처 파일).

## 6. 시험·검수
- `tests/sec-edgar.test.mjs`: 경로 권한, 설정 검사, 연락처 User-Agent(주소 없으면 요청 없음, SEC 외 호스트에는 안 감), 색인 해석, 본문 해석,
  스캔(항목·서식·창 필터, 색인 1회), 429 전체 정지, 403 격리, 디스패치 조건, 한국 경로·랭킹·게시 매핑, CLOUD18 생성기.
- `tests/overseas-rollback-db.test.mjs`: CLOUD18 전진·재실행 거부·SEC 초안이 있으면 복원 거부·깨끗한 복원.
- 필수 검사(`verify:integration`) PASS와 같은 후보에 대한 Claude 독립 검수 READY·Codex 검수 READY.

## rev 2 (2026-11-30): 6-K 외국 상장사
- 사용자 "이부분 해주고": 대만·네덜란드 등 외국 상장사(6-K)를 추가한다. 기획 시트에는 외국 상장사가 없으므로, 검수된 별도 표
  `data/sec-foreign-filers.json`(TSMC, ASML, UMC, ASE, Arm, Sony, Novo Nordisk, Toyota, Honda, Ericsson, Nokia — 각 회사의 한국 섹터
  이름과 이유)을 두고 해시(`FOREIGN_FILERS_SHA256`)로 고정한다. 섹터 이름이 하나라도 시트에 없거나 바이트가 다르면 연결 없음.
- `data/sec-filers.json`은 이 표의 CIK를 SEC 종목 파일로 찾아 `foreign: true`로 더한다(337곳).
- 6-K는 항목 번호가 없으므로 모두 대상이다. 첨부 EX-99.1(없으면 첫 EX-99.x), 그것도 없으면 6-K 문서 자체를 읽는다
  (TSMC는 본문 문서에 내용을 싣고, ASML은 첨부에 싣는다). 8-K는 표지 문서로 대체하지 않는다.
