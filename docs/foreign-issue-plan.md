# Finlight 급변 검색 간격 단축 · 해외 이슈 GNews 재매칭 계획 (rev 4, 2026-11-29)

사용자 지시 (2026-11-29):
- "Finlight는 15분에 한 번이고, 하루 한도 300 중 최소 45회를 이 검색용으로 남겨 둡니다 — 이부분 간격 줄일수 있나 그리고 한국 뉴스에서 이슈가 미국 이나 중국 이슈라면 GNews를 다시 매칭해야할것 같은데 검수해줘"
- "이부분 출처가 한국보다는 해외로 남기는게 나을것 같아서" → 해외 이슈는 해외 원문 보도를 대표 출처로 남긴다.

## §1 Finlight 급변 검색: 15분 → 5분, 하루 45회 별도 몫

- 원장: 합계 `finlight_ledger(day, used)` 그대로 + 새 `finlight_mover_ledger(day, used)`. 한 `BEGIN IMMEDIATE` 안에서 합계와 급변을 함께 올린다(실패·불명 호출도 예약 시점에 계산).
- 허용: 정기 = (합계 − 급변) < 255 이고 합계 < 300, 2쪽은 (합계 − 급변) < 230. 급변 = 급변 < 45 이고 합계 < 300. 31일 9,300은 합계에 적용.
- 적용 시점: 새 계산은 **다음 UTC 날짜부터**. 배포 당일(이미 섞인 합계가 있는 날)은 지금 규칙(정기 255·급변 300 공유)을 그대로 쓴다(`finlight_meta.split_from` = 배포 다음 UTC 날짜).
- 급변 단계 주기: service 루프 15분 → 5분. 급변 종목이 없으면 호출 없음, 같은 회사 2시간 제한 그대로.
- 시험: 정기 255가 급변 사용량과 무관, 급변 45, 합계 300, 2쪽 230(정기 기준), 정기·급변 번갈아 예약, 배포 당일 기존 규칙, UTC 경계·재시작 유지.

## §2 해외 이슈 한국 뉴스 → GNews 영어 원문 후보 연결, 해외 원문을 대표 출처로

### 용어표 `data/foreign-terms.json` (형식 `FOREIGN_TERMS_V1`, sha256 고정, 생성·검토 후 해시 갱신)
- 항목: `termId`(고정), `ko`(한국어 표기들), `en`(영어 제목 별칭들), `query`(GNews 검색어), `region`(US|CN), `kind`(COMPANY|PERSON|INSTITUTION|POLICY), `requiresAnchor`(POLICY는 true).
- 예: 엔비디아/Nvidia, 마이크론/Micron, 테슬라/Tesla, 애플/Apple, 마이크로소프트/Microsoft, 알파벳·구글/Alphabet·Google, 아마존/Amazon, 메타/Meta, 인텔/Intel, AMD, 퀄컴/Qualcomm, 브로드컴/Broadcom, TSMC, 화웨이/Huawei, SMIC, CATL, BYD, 샤오미/Xiaomi, 알리바바/Alibaba, 텐센트/Tencent; 연준·FOMC/Federal Reserve·Fed·FOMC, 파월/Powell, 트럼프/Trump, 시진핑/Xi Jinping, 미 상무부/Commerce Department, 중국 상무부/MOFCOM; 관세/tariff(s), 수출규제·수출통제/export control(s), 희토류/rare earth(s), 반도체 보조금/chip subsidies 등. 약 50개.
- 검증(생성 스크립트와 로더 둘 다): `termId`는 `^[a-z0-9-]{2,40}$`이고 유일, `ko`·`en`은 비어 있지 않은 배열, 각 표기 2~30자, NFKC 정규화 후 `toLocaleLowerCase('und')`로 접은 값 기준으로 **표 전체의 한국어 표기와 영어 별칭을 합친 하나의 이름 공간에서** 유일, `query` 2~80자, `region`∈{US,CN}, `kind`∈{COMPANY,PERSON,INSTITUTION,POLICY}, `requiresAnchor === (kind === 'POLICY')`. 하나라도 어기면 표 전체를 쓰지 않는다(기능 꺼짐). 해시는 처리기에 고정, 용어 추가는 생성 → 시험 → 해시 갱신 → 검수 순서.

### 판정 (한국 쪽)
- 대상 신호: 최근 2시간, 제목에 한글이 있고 kind≠REPORT, `sources` JSON 배열을 읽어 다음 출처 중 하나가 **정확히** 있는 신호: `finlight:kr`, `gnews:headlines-kr-business`, `gnews:sector-ko`, `gnews:macro-ko`, `gnews:mover-ko`(텔레그램 링크는 같은 URL에 이 출처가 함께 있을 때만).
- 제목 정규화(NFKC), 한국어 표기는 `namesInTitle`과 같은 경계·조사 규칙. 영어 표기가 섞인 제목(“Nvidia 실적”)은 영어 별칭 규칙으로도 찾는다.
- COMPANY·PERSON·INSTITUTION 용어는 단독으로 해외 이슈. POLICY 용어는 같은 제목에 지역 표지(미국·美·중국·中·미중·워싱턴·베이징) 또는 같은 지역의 다른 용어가 있을 때만.
- 판정된 기사는 `foreign_candidates(ko_url REFERENCES news_signals(url) ON DELETE CASCADE, term_id, detected_at, expires_at, state CHECK(state IN ('PENDING','SEARCHED')), PRIMARY KEY(ko_url,term_id))`, 인덱스 (state, detected_at). `expires_at` = min(한국 신호 만료, 감지+24시간). PENDING은 검색되거나 만료될 때까지 유지.

### 검색 (영어 쪽)
- 먼저 재사용: 최근 24시간의 영어 GNews 신호(정기 섹터·매크로·헤드라인 결과 포함) 중 제목이 그 용어의 영어 별칭과 맞는 기사가 있으면 추가 호출 없이 연결.
- 없으면 추가 검색: GNews `search`(lang en, `q` = query, 최근 24시간, 25건), 용어별 3시간에 한 번, **가장 오래 기다린 PENDING 용어부터**. 한 회차(pass)에 최대 1회, 정기 6칸 뒤.
- 예산: 같은 `BEGIN IMMEDIATE`에서 합계(`gnews_ledger`)·해외(`gnews_foreign_ledger`)·용어 시도 기록을 함께 올린다. 허용: 해외 < 60, 정기 = (합계 − 해외) < 840, 합계 < 900. 실패·불명도 계산. 주말 조용한 구간에는 추가 검색 없음(재사용 연결은 함).
- 용어 결과 기록: `foreign_term_searches(term_id PRIMARY KEY, last_attempted, last_succeeded, outcome CHECK(outcome IN ('FOUND','NONE','FAILED')))`. 지표용 추가 전용 기록 `foreign_events(id, at, kind CHECK(kind IN ('REUSE_LINK','SEARCH_ATTEMPT','SEARCH_OK','SEARCH_FAIL')), term_id)`, 인덱스 (at), 7일 보관.

### 연결 (영어 쪽 조건)
- 영어 제목 정규화(NFKC, 소문자), 단어 경계·소유격('s)·복수(s) 허용 별칭 일치. POLICY 용어는 영어 제목에 같은 지역 표지(US/U.S./American/Washington 또는 China/Chinese/Beijing)도 있어야 함.
- 연결 표 `foreign_links(ko_url REFERENCES news_signals(url) ON DELETE CASCADE, en_url REFERENCES news_signals(url) ON DELETE CASCADE, term_id, strength CHECK(strength IN ('RELATED','STRONG')), via CHECK(via IN ('REUSE','SEARCH')), linked_at, expires_at, PRIMARY KEY(ko_url,en_url,term_id))`, 인덱스 (ko_url), (expires_at). `expires_at` = min(한국 신호 만료, 영어 신호 만료, 연결+7일). 한 한국 기사당 영어 기사 최대 3건(STRONG 먼저, 다음 최근 순).
- 강도:
  - **STRONG**(같은 사건일 가능성이 높음): 한국 제목과 영어 제목에 용어표의 **서로 다른 용어 2개 이상이 함께** 있고(예: 엔비디아+중국, 트럼프+관세), 영어 기사가 한국 기사보다 **먼저, 12시간 안에** 나옴.
  - **RELATED**: 그 외 위 조건(용어·지역)만 맞는 경우. 같은 사건 확정이 아니며 근거 문서가 아니다(뉴스는 읽지 않는다, 결정 B).
- 정리: `maintain`에서 만료된 candidates·links·events·7일 지난 term_searches를 지운다(외래 키 cascade와 별도로).

### 대표 출처 (사용자 지시)
- `sourceForSignal(db, ko_url)`: **STRONG** 연결이 있을 때만 그 영어 원문(가장 이른 것 = 원보도에 가까운 것)을 대표 출처로, 한국 기사를 보조로 돌려준다. RELATED만 있으면 대표는 한국 기사 그대로이고 영어 기사는 "관련 해외 보도"로 붙는다. 연결이 없으면 한국 기사.
- 사용처(이번 단계): 홈 미리보기(`homePreview`)의 이슈별 뉴스 링크에서 위 순서(대표, 보조, 관련 해외 보도)로 보여 준다(진단 전용). 순위 점수·LINKED/ZERO 판정·링크 수에는 넣지 않는다.
- 한계(문서·상태에 표시): STRONG도 제목 기반 추정이다. 확정이 필요하면 이후 AI 확인(하루 호출 상한 안) 단계를 별도 계획한다.
- 이후 단계: 해외 이슈를 다루는 글을 쓸 때 출처 표기에 이 대표 출처를 쓴다(미국 공식 자료 SEC·미국 기업 IR 연결과 함께, 별도 계획).

### 상태
- `sources.gnews.foreign24h`: 대기 후보 수, `foreign_events` 24시간 집계(재사용 연결·검색 시도·성공·실패), STRONG/RELATED별 연결된 한국 기사 수·영어 기사 수. URL은 넣지 않는다.

### 시험
- 용어 판정(조사·경계, 영어 섞인 제목, POLICY 지역 표지 필요, “관세청”·“관세사” 같은 다른 낱말 제외), 리포트·한글 없는 제목 제외, PENDING 유지·만료, 오래 기다린 용어 우선, 재사용 연결이 추가 호출을 막음, 3시간 제한·해외 60·정기 840·합계 900 한 트랜잭션, 실패도 계산, 한 회차 1회, 주말 조용한 구간에 추가 검색 없음, 영어 쪽 별칭·지역 조건, 한 한국 기사당 3건, 만료 = 최소값, 대표 출처는 STRONG만(용어 2개+영어 먼저 12시간 안), RELATED는 대표가 아님, 순위 점수·링크 수 불변, 용어표 검증 규칙 전부(정규화 후 전역 중복 금지 포함)·해시 고정, 외래 키 cascade·만료·정리, 지표 집계, 출처 판정(JSON 배열 정확 일치).

## 스키마 공통 규칙 (rev 4)
- 모든 열은 `NOT NULL`(선택 값 없음), 모든 표는 `STRICT`, 열거형은 `CHECK(col IN (...))`. `foreign_events.id INTEGER PRIMARY KEY`.
- `foreign_events`에 연결 사건도 기록한다: kind에 `LINK` 추가, 열 `strength`(LINK만 'RELATED'|'STRONG', 그 외 'NONE'), `via`(LINK만 'REUSE'|'SEARCH', 그 외 'NONE'), `ko_key`·`en_key`(URL의 sha256 앞 16자, LINK만, 그 외 '' — URL 원문은 남기지 않음). 24시간 지표(STRONG/RELATED별 한국·영어 기사 수, 재사용·검색별 연결 수)는 이 추가 전용 기록에서 센다(연결 표가 만료·삭제돼도 지표는 유지, 7일 보관).
