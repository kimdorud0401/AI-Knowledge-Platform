# 프로젝트 설계·구현 검수 — 2026-09-25

이 문서는 **수정 전 기준선**이다. 후속 코드 변경과 현재 검증 결과는 [개선 결과](REMEDIATION_2026_09_25.md)를 참고한다. 아래 재현 스크립트는 수정 전 결함을 확인한 기록이며, 현재 회귀 검사는 `src/server/audit-remediation.test.ts`를 사용한다.

검수 기준: Git `cfd1f3f`, 요구사항 v1.1(182건), Node.js 24.15.0, Windows. 기존 사용자 변경인 `.claude/`는 검수 산출물과 무관하다.

**판정: 기능을 시연하고 개발을 이어갈 기반은 갖췄지만, 현재 상태로 기업용 운영 승인 또는 전체 요구사항 완료 판정을 내리기 어렵다.** 권한 없는 쓰기·읽기, 존재 정보 누출, 실제 작업 없이 완료되는 실행 경로, 원본이 빠진 백업의 성공 판정을 재현했다. 신규 기능 확장보다 아래 P1 해소가 우선이다.

기존 회귀 시험 **41개 파일·205개 테스트**, 타입 검사, 배포 빌드는 통과했다. 이 결과와 별개로 **P1 8건, P2 6건**을 확인했다. R01–R11은 격리 환경의 실행 또는 생성 산출물로 확인했고, R12–R14는 코드·계약·평가 산식 대조 결과다. 결함 수정은 이번 검수에 포함하지 않았다.

## 범위와 판정 기준

- 목록·구조 점검 대상: `src`의 테스트 외 TS/TSX/CSS/HTML 75개, 약 29,155줄; 테스트 41개; README·`docs`·`deploy`의 Markdown/HTML 54개; 계약 및 온톨로지 JSON 7개. 수치는 이번 보고서 추가 전 기준이다.
- 기능별 구현과 테스트, 설계 요구사항, 운영 절차, CI·Docker·오프라인 번들을 교차 검토했다. 전체 파일 목록 점검과 위험 경로 집중 검토이며, 모든 코드 분기와 182개 요구사항을 각각 수용시험한 전수 인증은 아니다.
- 45개 로컬 Markdown 링크의 파일 존재 여부와 JSON 파싱은 통과했다. 링크 앵커·외부 사이트의 현재 유효성까지 검증한 수치는 아니다.
- `node_modules`, 빌드 산출물, 운영 `.data`, 과거 설계 ZIP/중복 추출 폴더는 현재 구현의 원본으로 평가하지 않았다. 운영 데이터에 재현용 계정·문서를 만들지 않았다.
- P1: 권한 경계, 데이터 복구, 실행 결과의 신뢰성 또는 핵심 배포를 깨뜨리는 결함. 해당 기능을 운영하기 전에 수정해야 한다.
- P2: 검색·계약·품질 판정의 정확성과 운영 규모 검증을 저해하는 결함.

재현 스크립트: [`scripts/review-2026-09-25.mjs`](../scripts/review-2026-09-25.mjs). 결과: `reproduction.json`(당시 로컬 경로 `output/review-2026-09-25/reproduction.json`). 계약·파일 목록 점검: `inventory.json`(당시 로컬 경로 `output/review-2026-09-25/inventory.json`).

## 주요 발견 사항

### R01 · P1 · 신규 업로드가 대상 컬렉션의 권한을 확인하지 않는다

**근거:** `src/server/app.ts:2377`, `src/server/ingest.ts:347`, `src/server/ingest.ts:410`.

업로드 API는 사용자가 보낸 `collection_id`를 그대로 넘긴다. 수집 함수의 `accessScope` 검사는 중복 원본이 이미 존재할 때만 실행되며, 신규 원본은 컬렉션 접근 여부·쓰기 권한 검사 없이 `published`로 저장된다. 존재하지 않는 컬렉션도 자동 생성한다. 화면의 컬렉션 선택 제한으로 서버 API를 보호할 수 없다.

**재현:** `review_allowed`만 가진 직원이 `review_forbidden`에 새 Markdown을 전송하자 HTTP 201과 게시 문서가 생성됐다. 해당 직원의 동일 문서 읽기는 404였다. 권한 없는 지식 영역의 검색 결과를 오염시킬 수 있다.

**수정·완료 기준:** 업로드·일괄 업로드·재수집·커넥터의 신뢰 경계를 분리하고, 원본 기록 전에 대상 테넌트/컬렉션/프로젝트와 쓰기 권한을 확인한다. 비허용 대상의 요청은 거부하고 DB·원본·색인·이벤트에 부작용이 없어야 한다. 관련 요구사항: SEC-002/017, ADM-002.

### R02 · P1 · 프로젝트 소속이 비어 있으면 모든 프로젝트를 읽을 수 있다

**근거:** `src/server/authz.ts:81`, `src/server/local-auth.ts:64`.

프로젝트 ACL은 `projectIds.length > 0`일 때만 검사한다. 로컬 계정은 항상 `projectIds: []`를 반환하므로, 컬렉션과 보안 등급이 맞으면 소속되지 않은 프로젝트의 문서를 읽는다. 프로젝트 claim이 없는 OIDC 사용자도 같은 분기에 들어간다.

**재현:** 로컬 직원 계정에 컬렉션만 부여한 상태에서 `review_unassigned` 프로젝트 문서 상세가 HTTP 200으로 반환됐고 본문 fragment도 포함됐다.

**수정·완료 기준:** 빈 목록은 프로젝트 권한 없음으로 정의한다. 전체 프로젝트 접근은 별도의 명시적 권한으로 표현한다. 로컬 계정의 프로젝트 소속 저장·관리 기능을 제공하고 REST·검색·MCP·Context Pack에서 동일하게 검증한다. 관련 요구사항: SEC-002/017, SRCH-009/010.

### R03 · P1 · 부가 응답 경로에서 비허용 자료의 존재 정보가 노출된다

**근거:** `src/server/app.ts:2776`(jobs), `:2791`(gaps), `:3242`(telemetry export), `:2182`(notifications), `src/server/subscriptions.ts:32` 이후.

일반 직원도 테넌트 전체 jobs와 telemetry export를 조회할 수 있다. 이 경로는 문서 ACL 또는 운영자 역할을 검사하지 않는다. topic 구독은 전체 원문의 키워드와 매칭해 알림을 만들고, 알림 조회도 현재 대상 자료의 접근 권한을 다시 확인하지 않는다. gaps는 질문 작성자 제한 없이 테넌트 전체 질문을 반환한다.

**재현:** 직접 읽으면 404인 문서 ID가 `/api/v1/jobs`와 `/api/v1/telemetry/export`에서 HTTP 200으로 노출됐다. 직원이 `reviewsecrettopic`을 구독한 뒤 다른 주체가 제한 컬렉션에 restricted 문서를 색인하자, 해당 문서 ID가 직원 알림에 나타났다. 알림의 대상 문서 읽기는 계속 404였다.

**수정·완료 기준:** 운영 자료는 역할을 제한하고, 사용자용 job·알림·질문은 소유자 및 현재 리소스 ACL을 적용한다. 알림 내용뿐 아니라 개수·대상 ID·링크도 검사한다. 권한 회수 후 기존 알림의 노출도 차단한다. 관련 요구사항: SEC-007/018, EXP-013.

### R04 · P1 · 테넌트 삭제가 인증과 데이터 접근을 차단하지 않는다

**근거:** `src/server/enterprise.ts:718`, `src/server/authn.ts:35`, `src/server/app.ts:477`.

`softDeleteTenant`는 테넌트 행의 상태만 변경한다. 인증과 공통 요청 경로에는 active 테넌트 검사나 해당 테넌트 세션 폐기가 없다. 테넌트 설정·키 변경은 막으면서 실제 지식 접근은 허용하는 상태가 된다.

**재현:** 정상 삭제 함수로 `status='deleted'`를 만든 뒤, 삭제 전에 발급된 로컬 세션으로 문서 본문을 조회하면 HTTP 200이다. demo 헤더만으로 확인한 결과가 아니다.

**수정·완료 기준:** 인증 후 공통 경계에서 테넌트 상태를 확인하고, 삭제 시 로컬/OIDC/MCP 세션과 예약 작업의 후속 실행을 차단한다. 보존을 위한 soft delete와 사용 권한 종료를 구분한다. 관련 요구사항: ADM-001, SEC-003/011.

### R05 · P1 · 기본 OCR이 이미지 바이트를 텍스트로 간주하고 정상 근거로 게시한다

**근거:** `src/server/analyzers.ts:35`, `src/server/ingest.ts:216`, `:451`.

기본 OCR은 픽셀 인식을 하지 않고 이미지 바이트를 UTF-8로 해석한다. 해석 결과가 짧으면 `OCR text recovered from ...`라는 문장을 만든다. 이에 임의의 OCR 신뢰도를 부여하며, 수집기는 evidence confidence를 1.0으로 저장한다. `stub`이라는 이름이 있지만 운영 수집 경로에서 직접 호출한다.

**재현:** 글자가 없는 1×1 PNG가 `indexed`로 완료됐다. 본문은 `PNG ... IHDR IDATx c IEND B`, OCR confidence는 0.91, evidence confidence는 1이었다.

**수정·완료 기준:** 실제 OCR이 없으면 `ocr_unavailable` 또는 검수 대기로 처리한다. 운영에서 stub을 선택하지 못하게 하고, 실제 어댑터의 추출문·위치·신뢰도를 보존한다. 빈 이미지, 스캔 PDF, 한글 표본의 정답과 대조해야 한다. 관련 요구사항: ING-006/007, BR-003.

### R06 · P1 · Workflow DSL의 일반 단계가 실제 실행 없이 완료된다

**근거:** `src/server/workflows.ts:453`, `:1069`, `:1155`; 관련 경로 `src/server/mcp.ts:572` 이후.

파일 변경 단계에는 preview·승인·실제 쓰기 경로가 있다. 그러나 그 외 단계는 기본 출력 또는 요청자가 제공한 출력으로 완료된다. `wait`, 일반 connector/tool 등의 실행 의미를 수행하는 dispatch가 없다. DSL에서 허용한 단계와 runtime의 동작이 다르다. `agent.delegate`의 별도 스케줄러도 실제 하위 실행 결과 없이 성공 결과를 생성한다.

**재현:** 발생하지 않은 이벤트를 기다리는 wait 단계와 등록하지 않은 connector 단계를 가진 workflow를 실행했다. 두 단계가 즉시 `completed`, run은 `verifying`가 됐고 connector 출력은 `{status:'completed'}`였다. 이는 최종 검증 완료를 뜻하지는 않지만, 단계 실행 완료 기록 자체가 실제 작업과 일치하지 않는다.

**수정·완료 기준:** 지원 단계별 executor와 durable wait/resume을 구현한다. 미지원 단계는 생성 또는 실행 시 명확히 거부한다. 정책 판정·실행 출력은 신뢰된 executor에서 생성하고 호출자의 임의 `step_outputs`와 분리한다. 동일 원칙을 보상 작업과 Agent 위임에도 적용한다. 관련 요구사항: WFL-001/005/012/013, MCP-014.

### R07 · P1 · 원본 저장소 교체 후 누락된 백업도 검증 성공으로 표시된다

**근거:** `src/server/ingest.ts:331`, `:367`; `src/server/backup.ts:143`, `:218`.

원본 수집은 `config.objectStorePath`에 파일을 직접 쓴다. 백업은 선택한 `ObjectStoreAdapter.list()`를 사용한다. 저장소 어댑터를 교체하면 두 경로가 서로 다른 저장소를 바라본다. 백업 검증은 manifest에 열거된 파일만 확인하며 DB의 `document_versions.object_path`가 모두 복구 가능한지는 검사하지 않는다.

**재현:** memory object store를 선택한 상태에서 신규 문서를 색인했다. 선택 저장소의 원본은 0개였다. DB에 5개 문서가 있어도 백업의 object count는 0이고 `verified=true`였다.

**수정·완료 기준:** 수집·재처리·원문 읽기·패키지·백업의 원본 IO를 하나의 어댑터 계약으로 통일한다. 백업 검증은 snapshot DB의 원본 참조와 manifest를 전수 대조하고, 새 데이터 경로에서 원문 읽기/재처리까지 확인한다. 관련 요구사항: BR-010, ING-003, NFR-008/024/030.

### R08 · P1 · 오프라인 번들에 실제 기동에 필요한 Compose 구성이 없다

**근거:** `scripts/offline-bundle.mjs:30`, `:47`; `compose.yaml:3`, `:8`.

번들은 루트 Compose를 복사한다. 이 파일은 `build: .`와 `.env`를 요구하지만, 번들에는 Dockerfile/소스와 루트 `.env`가 없고 `deploy/offline.env`만 들어 있다. 로드한 이미지에 연결하는 `image:`도 없다. manifest의 안내는 그대로 `docker compose --env-file deploy/offline.env up -d`를 실행하도록 돼 있다. CLI의 변수 파일 지정으로 서비스의 별도 `env_file: .env` 경로가 바뀌지는 않는다.

**확인:** 격리 폴더에 시험용 이미지 파일로 번들을 생성하자 해시 검증은 성공했지만 `image:`·Dockerfile·루트 `.env`는 모두 없었다. 실제 Docker 이미지 로드/기동 시험은 실행하지 않았다. 시험 파일은 컨테이너 이미지가 아니라 번들 구성 검사용 fixture다.

**수정·완료 기준:** 오프라인 전용 Compose를 생성해 고정 이미지 태그 또는 digest와 실제 환경 파일 경로를 지정한다. 네트워크·소스 checkout이 없는 새 호스트에서 번들만으로 기동·인증·검색·복구 smoke를 통과해야 한다. 관련 요구사항: BR-007, NFR-010.

### R09 · P2 · Context Pack의 token budget은 내용 제한이 아닌 표시값 제한이다

**근거:** `src/server/context-pack.ts:195`–`:199`.

직렬화 크기를 계산해도 내용은 줄이지 않고 `used = Math.min(estimated, tokenBudget)`만 적용한다. 섹션 메타데이터를 더한 최종 크기도 재계산하지 않는다.

**재현:** 400 budget 요청의 반환 JSON은 3,610자였다. 코드 자체의 3.6자/token 추정으로도 1,003인데 `used`는 400이었다. 실제 모델 tokenizer를 측정한 수치는 아니며, 내부 추정 기준 자체가 지켜지지 않음을 뜻한다.

**수정·완료 기준:** 최종 직렬화 기준으로 예산을 계산해 섹션과 근거를 제거·요약한다. 최소 메타데이터도 담을 수 없는 예산은 명시적으로 거부한다. `used`는 실제 계산값을 표시하고 잘림 및 continuation 계약을 함께 검증한다. 관련 요구사항: SRCH-018/019/025, MCP-012.

### R10 · P2 · Metadata 필터가 엔터티·페이지 검색 경로에 일관되게 적용되지 않는다

**근거:** `src/server/search.ts:347` 이후 `entityAndPageResults`, `:530` 이후 결과 결합.

fragment 조회에는 collection/project/language/security 필터가 있지만 엔터티·페이지 추가 결과에는 같은 필터가 적용되지 않는다. 최종 공통 필터는 type만 확인한다. 접근 권한 안에 있는 자료라도 사용자가 선택한 검색 범위를 벗어난다.

**재현:** 두 컬렉션을 읽을 수 있는 사용자에게 `collectionId='review_allowed'`로 검색했는데, `review_forbidden`에만 있는 문서의 엔터티가 반환됐다. 이 재현은 권한 누출이 아니라 검색 범위 위반이다.

**수정·완료 기준:** 경로별 결과를 공통 metadata 계약으로 정규화하고 모든 필터를 pagination/total 이전에 적용한다. fragment·entity·wiki·faq별 필터 조합을 시험한다. 관련 요구사항: SRCH-001/005/006.

### R11 · P2 · ACL 후검사 전에 후보를 잘라 접근 가능한 검색 결과를 놓친다

**근거:** `src/server/search.ts:234`, `:278` 이후 `keywordRanks`, `:447` 이후 후보 구성.

FTS는 프로젝트·문서 상태·개별 문서 권한 검증 전에 posting 480개를 잘라 160개로 줄인다. 로컬 벡터 경로 역시 최근 fragment 240개를 가져온 뒤 권한을 검사한다. 비허용 자료가 앞의 후보를 차지하면 이후의 허용 자료에 접근하지 못한다.

**재현:** 같은 컬렉션의 다른 프로젝트 문서 481개와 현재 프로젝트의 정확히 일치하는 문서 1개를 색인했다. 허용 문서의 fragment 날짜를 오래된 시점으로 지정한 뒤 고유 검색어를 조회하면 fragment 결과는 0건이었다. 검색어는 허용 문서 원문에 실제로 존재한다.

**수정·완료 기준:** 전체 권한·상태 조건을 후보 제한 이전에 적용하거나, 충분한 허용 결과가 확보될 때까지 후보를 보충한다. 이 재현을 최소 회귀 사례로 유지하고 ACL 밀도·문서 나이별 recall을 측정한다. 관련 요구사항: SRCH-002/003/009/010, NFR-023.

### R12 · P2 · 백만 건 성능 게이트가 실제 애플리케이션 경로를 검증하지 않는다

**근거:** `scripts/performance-spike.mjs:84`, `:93`, `:137`; `src/server/graph.ts:30`, `:36`; `src/server/providers.ts:74` 이후.

성능 스크립트는 별도 간이 스키마·`tinyVectorScore`·worker threads를 사용한다. 실제 서버의 synchronous SQLite, 검색 계획·권한·인용·감사·응답 직렬화 경로를 통과하지 않는다. 실제 Graph 조회는 테넌트 전체 엔터티/관계를 JS로 가져와 권한을 검사한다. HTTP 임베딩 경로는 매 검색마다 가시 fragment 전체를 읽고 누락 임베딩을 생성한다.

따라서 과거 스파이크 수치로 현재 서버의 100만 fragment/동시 사용자 50명 P95를 보증할 수 없다. 이번 검수에서 해당 규모의 실제 서버 부하 시험은 하지 않았으므로, 구체적인 실패 지연 수치를 주장하지 않는다.

**수정·완료 기준:** 실제 HTTP/MCP 서버 대상으로 부하를 주고 인증·Audit·Graph·캐시 비적중·권한 밀도를 포함해 P95/P99, event-loop 지연, 메모리, recall을 함께 기록한다. 임베딩은 수집/색인 단계로 분리하고 Graph는 필요한 범위를 DB에서 조회한다. 관련 요구사항: NFR-001/004/021/029/031.

### R13 · P2 · OpenAPI가 실제 REST 표면과 크게 다르다

**근거:** `spec/v1.1/paikp_openapi_3.1.1.json`, `src/server/app.ts:788`, `src/server/contracts.test.ts:44`.

OpenAPI는 54개 path/65개 operation이다. 직접 문자열로 선언된 `/api/v1` REST operation 139개를 중복 제거하고 서버 base path와 path parameter 이름을 정규화해 비교한 결과, 78개가 계약에서 발견되지 않았다. 배열 alias와 간접 등록은 이 계수에 포함하지 않았다. 테넌트, 커넥터, 프롬프트, quota, workflow 등 주요 관리 API가 빠져 있다.

계약 시험은 OpenAPI 문서 자체의 유효성과 operation ID 중복을 검사하며 실제 route와의 일치 여부는 검사하지 않는다. SDK 생성·권한 설명·Idempotency-Key 요구사항의 단일 기준으로 사용하기 어렵다.

**수정·완료 기준:** route/요청/응답 schema와 API 문서를 같은 정의에서 생성하거나 양방향 conformance 검사를 도입한다. 누락 API, local cookie 인증, 오류·pagination·멱등성 계약을 포함한다. 관련 요구사항: ADM-010, NFR-015/020.

### R14 · P2 · 품질 게이트가 답변의 충실성과 보류 precision을 확인하지 않는다

**근거:** `eval/run-evaluation.ts:52`, `:55`, `:71`–`:73`; `docs/DEVELOPMENT_PLAN.md:34` 이후.

`citation_coverage`는 citation ID 유무만 세며 인용의 정답성과 문장 뒷받침 여부는 평가하지 않는다. `abstention_precision`은 실제로 정답이 insufficient인 질문 중 보류한 비율을 계산해 recall에 해당한다. 답변 가능한 질문을 잘못 보류한 경우는 분모에 들어가지 않는다. 출력 문장이 0개면 citation coverage도 1로 처리한다.

따라서 검색을 정상 유지하고 모든 답변을 insufficient로 바꾼 답변기도 이 두 게이트를 만족할 수 있다. 이름상 Recall@20도 각 질문에서 예상 제목 하나가 나타나는지 측정하는 hit rate 성격이다. Golden 평가는 builtin 함수를 직접 호출하므로 실제 HTTP LLM의 faithfulness 평가를 대신하지 않는다.

**수정·완료 기준:** answerable/unanswerable 전체 confusion matrix, 문장별 support/contradiction, citation precision, 정답 관련 문서 집합 기반 recall을 분리한다. 정상·반대 의미 답변·무조건 보류하는 더미 답변기를 gate에 넣어 의도대로 실패하는지 확인한다. 관련 요구사항: BR-003, SRCH-012/013/021, NFR-023.

## 설계·구현 수준 평가

| 영역 | 확인된 구현 | 현재 수준·조건 |
|---|---|---|
| 요구사항·설계 | 182건 catalog/traceability, CR·DD, Context Pack·Workflow schema | 목적·원칙·단계 구분은 명확하다. 개별 요구사항을 현재 코드/시험/결함/배포 조건에 연결하는 상태표가 필요하다. |
| 서버 구조 | strict TypeScript, 공통 scope, 도메인 모듈, 일부 route 분리 | 서비스 경계는 있으나 `app.ts` 약 3,300줄, SQL·권한·도메인 처리가 route에 혼재한다. 중앙 권한 서비스의 존재만으로 모든 경계 적용이 보장되지 않는다. |
| 인증·권한 | local password hash/session, OIDC JWT/PKCE/refresh, role 및 ACL | 기반은 구현돼 있다. R01–R04 때문에 권한 격리 완료 판정은 불가하다. demo 모드는 명시된 시연 기능으로 평가했다. |
| 수집·문서 생명주기 | 다형식 파서, hash dedup, 원본/버전, 삭제 전파·재처리, checkpoint | 일반 문서 경로와 회귀 시험이 있다. OCR은 R05로 미완료이며 어댑터 원본 경로는 R07의 영향을 받는다. |
| 검색·답변 | 이중 FTS, hash vector, RRF, 관련 지식, 근거 인용, HTTP provider | 실행 가능한 MVP. 필터·후보 제한·평가의 R10–R14를 해소해야 품질/규모를 판정할 수 있다. |
| Ontology·Graph | 팩/확장 버전, 검수, 방향·시점, 근거 기반 관계 추출, timeline | 규칙 기반 관계 추출과 변경 생명주기 시험이 있다. 일반 문서 이해·실제 고객 토폴로지 자동 복원을 보증하지 않는다. 대규모 Graph는 R12 검증 필요. |
| Wiki·FAQ·게시 | 근거 연결 초안, revision, stale 처리, 게시 승인, 카테고리 | 핵심 편집·게시 흐름이 구현돼 있다. 본 보고서의 공통 ACL·검색 문제 영향은 별도다. |
| MCP·Context Pack | 도구 목록·프로필·입력 schema, session, resource, task 상태 | 읽기 도구의 통합 구현은 있다. budget R09, 실행/위임 R06, 재시작 복구 검증이 남는다. |
| 승인·Workflow | 승인 결합, 자기 승인 방지, preview/diff, 파일 쓰기·snapshot | 승인 장치는 존재한다. DSL 전체 실행 의미와 외부 작업 완료 증명은 R06으로 부분 구현이다. |
| Connector | SPI, HTTP/filesystem 경로, delta·permission sync, 격리 | 적합성 및 권한 회귀 시험이 있다. 실제 각 SaaS/권한 제공자 운영 연결 성공을 뜻하지 않는다. |
| 관리·EvalOps | prompt/dataset registry, quota/budget, flags, feedback, 실험/교정 | API와 시험이 있다. 모든 기능의 운영 UI가 있는 것은 아니며, 계약 누락 R13 및 품질 의미 R14를 보완해야 한다. |
| 운영 자동화 | outbox delivery·retention 함수, 승인 재알림 API | `index.ts`/Compose에는 delivery·retention의 주기 실행 worker가 없다. Runbook은 외부 호출을 요구한다. 함수 구현과 운영 자동 실행을 구분해야 한다. |
| 저장·복구·보안 운영 | SQLite WAL, audit chain, 암호화 키, legal hold, package, SBOM | 개별 메커니즘은 구현됐다. 원본 완전성 R07과 독립 호스트 복구 시험을 완료해야 운영 복구 기준을 충족한다. |
| Enterprise/HA | active-passive 배포 지침, 외부 복제/키/스케줄러 요구 | 설계·운영 가이드 수준이다. 포함된 실행물만으로 HA·RPO/RTO·10억 건 규모를 달성했다고 평가하지 않는다. |
| Portal | 화면 분리, 공통 resource/error 처리, 요청 취소, 키보드/모바일 회귀 | UI 구조는 개선돼 있다. 이번에는 jsdom 및 코드 경로를 검수했으며 새 브라우저 시각 검사는 하지 않았다. |

## 문서 정합성 및 운영 인수 조건

1. **현재 기능 표를 단일화해야 한다.** README는 넓은 P2/P3 구현을 설명하지만 OCR·Workflow runtime·어댑터 경계에서 완료로 읽히는 표현과 실제 동작이 다르다. `구현 및 검증`, `부분 구현`, `외부 구성 필요`, `목표`를 구별하고 해당 결함 ID를 연결한다.
2. **역사 문서는 보존하되 현재 상태와 연결해야 한다.** `docs/README.md`가 과거 검증을 현재 보증으로 읽지 않도록 안내하는 점은 적절하다. `README.design.md`의 “구현 착수 전”도 날짜와 역사 문서 표시를 보강할 필요가 있다. 과거 성능·커버리지 수치는 이번 결과로 덮어쓰지 않는다.
3. **추적표의 test_id는 실행 증거와 별개다.** 현재 CSV의 `T-...` 식별자와 실제 Vitest 사례·커밋·실행 결과의 연결이 부족하다. 테스트 파일에 요구사항 ID가 없다는 것만으로 미시험이라고 판정하지 않았으며, 182건 완료율도 산정하지 않았다.
4. **백업의 보안 단위를 명시해야 한다.** 현재 백업은 전체 노드 DB·원본 복사다. 테넌트 ID로 목록을 제한하더라도 파일의 데이터 범위는 전체 노드다. 기존 GUI 보고서는 이를 명시한다. 운영 전달·보관·복원 권한을 이 단위에 맞춰야 한다.
5. **운영 자동화 인수물을 추가해야 한다.** webhook·retention·backup·미완료 task 복구의 실제 프로세스, 실행 주기, lease/retry, backlog/오류 경보와 재시작 절차가 필요하다. 메모리 callback으로 예약한 MCP 작업은 DB 상태만으로 자동 재개되지 않는다.
6. **공급망과 파일 보안의 보장 범위를 좁혀야 한다.** `assertSafeUpload`의 악성 파일 검사는 EICAR 문자열과 형식·압축 크기 검사 중심이다. 실제 악성코드 탐지 엔진의 검사 결과를 제공하지 않는다. 해시 manifest/SBOM과 악성코드·취약점 검사를 같은 보증으로 설명하면 안 된다.
7. **Solaris/Oracle Wiki는 운영 참고자료로 유지한다.** 23개 운영 문서·수집 안내·온톨로지의 구조, 적용 범위 및 출처 표기를 검토했다. 고객 환경·MOS 인증·패치·실제 장애 자료와 분리한 설명은 적절하다. 이번 검수는 Oracle 원문 전체와 명령을 실장비에서 대조한 기술 인증이 아니며, 자료에 적힌 과거 운영 반영 사실을 현재 서버 상태로 재확인하지 않았다.
8. **실행 명령도 계약에 포함해야 한다.** `package.json`의 `clean:data`는 존재하지 않는 `scripts/reset-data.ts`를 가리킨다. 부차적인 문서/스크립트 정합성 문제로, 실제 데이터 삭제를 시도하지 않았다.

## 이번 검증 결과

| 검증 | 결과 | 해석 |
|---|---|---|
| `npm.cmd run check` | 통과: 41 files, 205 tests, skip 0, 63.17초 | TypeScript 및 현재 회귀 시험 |
| `npm.cmd run build` | 통과 | 서버/웹 배포 산출물 생성 |
| `npm.cmd run coverage` | 통과: 205 tests, 46.02초 | 아래 7개 모듈 한정 |
| Coverage | statements 91.95%, branches 83.02%, functions 96.88%, lines 95.21% | 전체 제품 커버리지 비율이 아님 |
| 검수 재현 스크립트 | 완료 | R01–R11의 현재 결함 동작과 산출물 확인 |
| 계약·문서 정적 점검 | JSON 7개 파싱, 로컬 링크 45개 파일 존재 통과 | OpenAPI의 실제 route 누락은 R13 |
| `npm audit --json` | 완료하지 못함 | 외부 registry 접근 실패 후 자동 승인 검토가 의존성 정보 전송을 거부. 별도 승인 질문을 남김 |
| 실제 외부 LLM/OIDC/SaaS | 미실행 | 등록 계정/실제 제공자와의 운영 통합 성공을 보증하지 않음 |
| Docker/폐쇄망 신규 설치·독립 호스트 복구 | 미실행 | 오프라인 번들 구성 결함만 생성 산출물로 확인 |
| 현재 코드의 100만 건 HTTP 부하·브라우저 시각 QA | 미실행 | 과거 보고서 수치를 현재 결과로 재사용하지 않음 |

Coverage 대상은 `analyzers`, `authz`, `backup`, `context-pack`, `graph`, `knowledge`, `search` 7개다. `app`, local/OIDC 인증, ingest, workflows, connectors, packages, providers, Portal 등은 이 coverage gate의 비율에 포함되지 않는다. 관련 테스트 자체가 없다는 뜻은 아니다.

재현 방법:

```powershell
npm.cmd run build
node scripts/review-2026-09-25.mjs
```

스크립트는 실행마다 OS 임시 폴더에 독립 DB를 만들고 실제 앱 함수와 Supertest API를 사용한다. 마지막 검색 재현은 허용/비허용 문서 482개를 생성한다. 현재 결함을 확인하는 검수 도구이므로 수정 후 assertion이 실패하는 것은 예상 동작이다. 릴리스 회귀에는 거부·보류·정상 결과를 기대하는 시험으로 전환해야 한다.

## 권장 수정 순서와 재검수 기준

1. **권한 경계:** R01–R04. local/OIDC의 빈 scope·권한 회수·테넌트 삭제를 포함하고 jobs/notifications/telemetry/gaps까지 동일한 누출 시험을 적용한다.
2. **근거·실행·복구의 진실성:** R05–R08. 미지원 기능은 보류/실패로 표현하고, 실제 executor와 원본 참조 완전성으로 완료를 판정한다. 새 호스트의 오프라인 설치와 복구를 검증한다.
3. **검색·Agent 계약:** R09–R11. 필터 전 경로 적용, ACL 제한 전 후보 확보, 최종 Pack 크기를 검증한다.
4. **검증·문서:** R12–R14. 실제 서비스 부하와 faithfulness/abstention 평가를 추가하고 route/요구사항/시험을 연결한다. 그 결과에 맞춰 현재 기능 표를 갱신한다.

운영 승인 재검수에서는 P1 재현이 모두 차단되고, 원본 복구·실제 작업 실행이 확인되며, 운영할 corpus와 인증 환경에서 권한 및 검색 수용 기준을 충족해야 한다. 전체 테스트 수 증가만으로 승인 판정을 바꾸지 않는다.
