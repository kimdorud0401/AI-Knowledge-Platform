# Portable AI Knowledge Platform

문서를 넣으면 권한이 적용된 검색·근거 답변·Knowledge Graph·Wiki/FAQ·Agent Context Pack으로 이어지는 단일 노드 기업 지식 플랫폼이다. 설계 기준선 v1.1의 검색·지식 관리·승인 흐름을 구현했으며, 실행기 연결과 운영 규모 검증이 필요한 기능은 아래에 구분했다.

## 바로 실행

[설치 매뉴얼](docs/INSTALL.md) · [브라우저용 통합 매뉴얼](docs/USER_MANUAL.html) · [운영·복구](docs/RUNBOOK.md) · [전체 문서](docs/README.md)

Node.js 24.x와 npm을 준비한다. 처음에는 [시연용 환경 파일](docs/INSTALL.md#로컬-시연용-환경-파일)로 외부 모델 없이 검색을 확인할 수 있다. 아래 명령은 저장소 루트에서 실행한다. Linux와 macOS에서는 `npm.cmd` 대신 `npm`을 사용한다.

```powershell
npm.cmd ci
npm.cmd run check
npm.cmd run build
npm.cmd start
```

브라우저에서 `http://localhost:4310`을 연다. 최초 시작 시 한국어 정책·프로젝트·운영 문서가 들어 있는 시연 Dataset이 자동 생성된다. 프로젝트 기본 AI는 **Codex GPT-6 Luna / high**이며 서비스 실행 계정의 Codex 로그인이 필요하다. 설정과 검증은 [Codex 연결 안내](docs/CODEX_LUNA.md)를 참고한다. 명시적인 폐쇄망 설정은 외부 호출을 차단한다. 개발 기본 인증은 demo이며, 운영 인증은 자체 이메일 계정(`PAIKP_AUTH_MODE=local`) 또는 OIDC(`PAIKP_AUTH_MODE=oidc`)를 사용할 수 있다. 외부에 노출하는 운영 환경에서 demo 인증을 사용하지 않는다.

로컬 `npm start`와 `npm run dev:api`는 `.env`와 `.env.codex`가 있으면 읽는다. 중복 설정은 `.env.codex`가 우선하며, 프로세스에 직접 주입한 환경변수가 파일보다 우선한다. PowerShell에서는 `$env:PAIKP_PORT='4310'`처럼 지정한다. 자체 이메일 계정의 가입·운영 및 관리자 초기화는 [운영 Runbook](docs/RUNBOOK.md#자체-이메일-계정)을 참고한다. 조직 인증 서버 연결은 [운영 배포 전 확인](docs/RUNBOOK.md#운영-배포-전-확인)을 참고한다.

테스트는 실행마다 별도의 임시 데이터 폴더를 사용하며 앱의 `PAIKP_DATA_DIR`에 쓰지 않는다. 시험 결과 DB를 특정 위치에 보관하려면 전용 빈 폴더를 `PAIKP_TEST_DATA_DIR`로 지정한다. `coverage`는 별도 커버리지 검사다. `eval`도 매번 새 임시 시연 DB를 만들고 종료 시 제거한다. `seed`는 설정된 앱 데이터 폴더에 쓰므로 이 격리를 적용받지 않는다. HTTP 벤치마크는 자체 임시 폴더를 사용한다.

## 구현 범위

온톨로지 비교 평가는 `npm.cmd run eval:ontology -- --output=output/ontology-development.json`으로 실행한다. 기본값은 개발용 자료이며 새 임시 DB와 내장 모델을 강제한다. 전체 평가는 `--split=all`, 개별 단계는 `--phase=relations|search|impact|performance`로 선택한다. 부분 실행 또는 미달 항목이 있으면 종료 코드 1과 `release_ready: false`를 반환한다. 기준과 현재 한계는 [온톨로지와 검색](docs/ONTOLOGY_AND_SEARCH.md#검색-품질-평가-ont-07)를 참고한다. ONT-07 전체 수용 기준은 아직 충족하지 않았다.

- PDF/DOCX/XLSX/PPTX/HTML/Markdown/TXT/EML/JSON/CSV 업로드, 보안 검사, SHA-256 불변 보관, 구조 Chunk와 Job checkpoint
- 한국어 형태소-lite + 문자 2–3gram 이중 FTS, 192차원 토큰 해시 벡터, Metadata·Graph를 RRF로 융합
- 단일 AuthorizationService의 ACL pushdown·후검증·fingerprint와 S1–S12 누출 방지 구조
- 문장별 Citation, supported/partial/insufficient 상태, Knowledge gap, Evidence 역추적
- Entity/Relation/Statement Provenance, Graph 탐색·영향 분석, Wiki/FAQ/Project/Person/Process View
- Context Pack 1.1.0 JSON Schema 검증, 직렬화 크기 기반 Token 추정 예산·잘림·ACL 결합
- MCP 2025-11-25 initialize/tools/resources/prompts와 57개 MVP Tool handler
- OIDC 포털 로그인·갱신·로그아웃, OAuth Token 검증 Adapter, Session 한도, R0–R5 Tool 가시성, RFC 9457 오류
- SQLite WAL, append-only hash-chain Audit, 검증 백업·restore smoke, Stage latency 계측
- Collection·Model·Agent Registry, 실패 Job 재시도, 검증 가능한 오프라인 업데이트 Bundle
- React Portal에서 근거 검색, 문서 수집, 그래프 탐색, [MCP 연결](docs/AGENT_INTEGRATION.md), 운영 관리

**P2 Growth 및 Enterprise:** 요청 원문·대상·diff에 결합된 Approval Center와 이중 통제, plan·simulate·verify·handoff와 승인된 파일 변경을 제공하는 Workflow DSL, Tenant별 workspace 격리·기본 egress deny·변경 전 preview diff를 구현했다. MCP 비동기 task와 agent run, Hermes profile, Principal/Tenant/Tool/Model/Connector quota·비용 계측·batch 성능 격리, 수집 민감도 분류·삭제 전파·외부 OCR 연결 지점·증분 재처리, conformance kit를 갖춘 Connector SPI와 permission sync를 제공한다. Ontology 확장 versioning·review·시간 유효성 timeline, 검색 explainability·feedback·export·subscription, Prompt Registry·feature flag·webhook·dataset governance, online evaluation experiment와 judge calibration도 포함한다. 보안·관리 범위는 incident response endpoint와 policy simulation, Tenant 관리·암호화·retention·legal hold, WORM Audit export·SBOM·secret broker·전용 deployment channel까지 확장되며, Knowledge Package export/import와 Model·Vector Index·Graph Store·Object Store·Agent Runtime adapter seam으로 배포와 저장 계층을 교체할 수 있다.

문서 생명주기 개선의 작업별 범위와 완료 기준은 [개선 계획](docs/DOCUMENT_LIFECYCLE_IMPLEMENTATION_PLAN.md), 검증 결과는 [문서 생명주기 검토](docs/DOCUMENT_LIFECYCLE_REVIEW.md)를 참고한다.

2026-09-24 전체 기능 검수와 페이지별 GUI 개선 내용은 [전체 기능·GUI 검수 기록](docs/FULL_REVIEW_AND_GUI_2026_09_24.md)에 정리했다.

프로젝트 기본 `codex` 답변기는 Luna/high로 원문 근거를 인용한 문장을 생성한다. 오프라인용 `builtin`은 원문에서 근거 문장을 선택한다. `http` 모델·벡터 어댑터를 선택하면 등록된 모델 서버로 생성형 답변과 저장된 임베딩으로 검색 후보를 재정렬한다. 임베딩은 관리자가 `/api/v1/models/embeddings/index`에서 배치 색인해야 하며, 검색 요청 중 원문 전체를 임베딩하지 않는다. 허용 주소·전송 정책·인증·시간 제한과 인용 검사를 적용한다. 포털의 **지식 관리**에서 Wiki·FAQ 생성·편집·버전 비교·게시 검토와 관계 관리를 제공하며, **Wiki와 맥락**에서는 게시된 지식과 원문을 확인한다. 문서별 목적과 최신 검수 결과는 [문서 안내](docs/README.md)를 참고한다.

2026-09-25 결함 수정과 검증 범위는 [개선 결과](docs/REMEDIATION_2026_09_25.md)를 참고한다. OCR 엔진이 없으면 이미지·스캔 문서 수집은 `OCR_UNAVAILABLE`로 실패한다. 파일 변경 외 Workflow 단계는 신뢰된 서버 실행기를 등록해야 한다. 원격 Agent 위임은 계정 소유자가 등록한 실행기가 작업을 가져가서 처리하는 방식이며, 실행기 미등록 시 `AGENT_RUNTIME_UNAVAILABLE`로 거절한다. 작업 수신 프로그램과 설정은 [Agent 연결 안내](docs/AGENT_INTEGRATION.md#원격-agent-실행기와-작업-위임)를 참고한다. 내장 답변기의 한국어 질문 어미·자료 별칭 처리를 보완해 합성 자료 66개 평가를 통과했다. 생성형 모델의 의미 정확성이나 전체 제품의 출시 완료를 뜻하지는 않는다.

## 구조

화면별 소스와 서버 경계는 [프로젝트 구조 안내](docs/PROJECT_STRUCTURE.md), 외부 Agent 검색 연결과 기능 검토는 [Agent 연결 안내](docs/AGENT_INTEGRATION.md), 온톨로지 기반 검색과 저장 규칙은 [온톨로지와 검색 동작](docs/ONTOLOGY_AND_SEARCH.md), LLM·Wiki·그래프 관리 검수는 [LLM·Wiki·그래프 검수](docs/LLM_WIKI_GRAPH_REVIEW.md)를 참고한다.

**온톨로지 그래프**(`#/ontology-graph`)는 접근 가능한 활성 자료팩의 공통·자료팩 정의를 함께 시각화한다. 종류 검색, 방향이 있는 관계선, 종류별 속성·관계 상세와 확대·축소를 제공한다. 출발·대상이 없는 관계 정의는 별도 목록에서 확인하며, 화면에는 최대 60개 종류와 300개 연결을 표시한다. 실제 개체·근거를 보려면 페이지의 **실제 개체 연결 탐색**으로 이동한다.

연결 지식의 **의존 영향** 모드는 검수 근거와 원천 ID가 유효한 실제 개체 사이의 `DEPENDS_ON`을 역방향으로 탐색하고 단계별 원문 근거를 표시한다. 예를 들어 A가 B에, B가 C에 의존하면 C의 변경에서 B·A로 영향 가능 경로를 찾는다. 실제 장애 발생의 판정은 아니다. REST·MCP에서 `mode`를 생략하면 기존 양방향 **관련 대상** 조회를 유지한다. 접근 제한·시점·조회 한도와 지원 범위는 [온톨로지와 검색](docs/ONTOLOGY_AND_SEARCH.md#관련-대상과-의존-영향)을 참고한다.

```text
src/server/   core, ingest, search, authorization, graph, MCP, operations
src/web/      Portal UI
src/shared/   public TypeScript contracts
spec/v1.1/    requirements, MCP catalog, JSON Schema, OpenAPI
docs/         design baseline, development plan, runbook
deploy/       offline deployment profile
```

### Pi와 로컬 모델 연결

| 목적 | 설정 위치 | 확인 |
|---|---|---|
| 웹에서 권한 위임 | **MCP 연결** → 앱·자료·기한 선택 | 자체 계정에서 연결 발급 후 **연결 테스트**와 **MCP 검색 체험** |
| Pi에서 직접 검색 | [Pi 설정](docs/AGENT_INTEGRATION.md#pi에서-로컬-모델로-검색하기) → `~/.pi/agent/mcp.json` | `pi mcp list`로 연결 확인 후 `knowledge.search` 호출 |
| Pi가 사용할 모델 | `~/.pi/agent/models.json` → `/model` | 도구 호출이 가능한 설치 모델 선택 |
| 조직의 답변과 임베딩 | [서버 모델 설정](docs/INSTALL.md#서버-모델-설정) → **운영과 감사** | 연결 검사 후 실제 근거와 색인 상태 확인 |

MCP 주소는 기본 `http://127.0.0.1:4310/mcp`다. 접근 토큰과 연결 기간은 각각 기본 1시간과 30일이며 둘 다 무기한을 선택할 수 있다. 앱 설정 복사는 토큰을 자동으로 갱신하지 않는다. [토큰 교체와 회수](docs/RUNBOOK.md#mcp-연결과-토큰-관리) 절차를 따른다.

`npm.cmd run verify:agent`는 검색·근거·답변·맥락까지 검사한다. 서버에서 선택한 모델을 호출할 수 있다. 인증이 필요한 경우 [검사 환경변수](docs/AGENT_INTEGRATION.md#로컬-기본-연결-검사)를 설정한다.

API 계약은 `GET /api/v1/openapi.json`, MCP endpoint는 `POST /mcp`다. 운영 절차는 [docs/RUNBOOK.md](docs/RUNBOOK.md), Enterprise HA·DR·확장 배포 기준은 [deploy/enterprise-profile.md](deploy/enterprise-profile.md), 원본 개발계획은 [docs/DEVELOPMENT_PLAN.md](docs/DEVELOPMENT_PLAN.md)를 참고한다.

용량 게이트는 `npm.cmd run benchmark:full`, 수집 처리량은 `npm.cmd run benchmark:ingest`로 재현한다. 66개 다국어·자료 범위 Golden query와 UAT-01~08은 `npm.cmd run check`에 포함된다.

기존 원문·Wiki·FAQ를 원격 Agent로 갱신하려면 먼저 `knowledge.get_change_target`(REST: `GET /api/v1/knowledge-change-targets/{source|wiki|faq}/{id}`)으로 현재 내용과 `revision`을 받는다. 이 값을 `knowledge.propose_change`의 `base_revision`으로 전달하면 중간 편집을 덮어쓰지 않는다. 대상 조회와 변경 제안 모두 현재 자료 접근 권한과 `knowledge:propose` 연결 권한을 검사한다.

`target_type: "source"`로 새 원문을 만들 때는 접근 가능한 기존 `collection_id`를 지정한다. 기존 원문은 저장 위치를 유지하며, 외부 연결기 관리 원문은 원래 서비스에서 변경한다. 검증한 문장으로 생성된 원문은 AI 파생 자료로 기록하므로 독립된 사실 근거로 다시 사용할 수 없다. 원문·검증 계보·반영 이력을 한 번에 저장하고, 저장 직전에 권한·근거·대상 버전을 다시 확인한다.

자동 생성 원문을 읽으려면 저장 위치와 원래 근거 모두에 접근할 수 있어야 한다. 근거의 버전·신뢰·유효기간이 바뀌면 해당 반영 버전은 재검토 대상이 되며, 현재 사용 중인 버전이면 검색·답변에서 제외된다. 과거 본문·근거·이력에도 당시 근거의 현재 접근 권한을 적용한다. 사람이 복구하면 이전 파일을 새 버전으로 보존하며 과거 파생 계보와 재검토 상태를 유지한다. 이 기능은 원문 문장과 출처 정책의 일치 검사이며 범용 의미 판단을 완료한 것은 아니다.

Knowledge Package 1.1은 출처 검토 이력·AI 파생 계보·삭제 근거의 접근 메타데이터와 컬렉션별 활성 온톨로지를 함께 보존한다. 가져온 출처는 미검토 상태로 시작하고 자동 생성 자료는 재검증 전까지 검색·답변에서 제외한다. 이전 검토 기록은 문서의 출처 이력에서 확인할 수 있다. 컬렉션 밖의 근거가 필요한 자료는 테넌트 범위로 내보내야 한다. 연결기에서 개별 사용자 권한을 관리하는 원문은 대상 환경의 계정 매핑이 필요하므로 현재 패키지 내보내기를 거절한다. 원문이 든 1.0 패키지는 새 형식으로 다시 내보내야 한다. 패키지는 지식·정책 메타데이터를 이관하며 원본 파일까지 이동하려면 Object Store가 포함된 백업·복원을 사용한다.

## 기본 자료 팩 일괄 관리

**27개 참고 팩 685편**을 앱 시작 또는 `npm.cmd run knowledge:sync`로 순차 등록한다. 집필 원본과 출처·적용 범위는 [기본 참고 자료 안내](docs/wiki/REFERENCE_PACKS.md)에 정리했다. `npm.cmd run pack:references`로 자료를 재생성하며 `PAIKP_SEED_REFERENCE_WIKI=false`로 기본 등록을 끌 수 있다.

지식 관리 → 기본 자료 업데이트 → 팩 원문 일괄 관리에서 새 원문 설치·미수정 원문 갱신·원문 삭제·명시적 복원을 미리보고 실행할 수 있다. 현재 접근 가능한 항목만 표시하고 사용자 수정·삭제·배포 보류는 기본적으로 유지한다. 수정한 자료도 삭제하려면 미리보기 전에 포함 여부를 선택한다. Wiki 본문은 보존하고 새 원문은 출처 미검토 상태로 저장한다.

처리 직전에 항목의 원문·Wiki·권한을 다시 확인한다. 중간 충돌은 해당 항목의 실패로 기록하고 이미 성공한 항목은 유지한다. 화면을 닫거나 서버가 재시작되면 내 일괄 처리 기록에서 남은 항목을 이어서 실행할 수 있다. 같은 항목의 응답 유실 재시도는 새 버전을 중복 생성하지 않는다. 한 팩의 접근 가능한 항목 1,000개, 실행 요청당 최대 10개를 지원한다. 실패한 항목은 최신 비교 내용으로 새 미리보기를 만들어 처리한다. 이 수동 원문 관리 기능은 사실 검증에 따른 자동 게시와 구분된다.

## 이미지·스캔 OCR

로컬 Tesseract OCR은 한국어·영어 PNG/JPEG/WebP와 텍스트층이 없는 PDF를 처리한다. 이미지 파일명에서 내용을 추정하지 않으며 인식한 텍스트·페이지·영역 좌표·영역별 신뢰도를 문서 버전에 저장한다. OCR 결과도 출처 검토와 사실 검증을 거쳐야 자동 지식 변경의 근거로 사용할 수 있다.

```powershell
npm.cmd run ocr:install
$env:PAIKP_OCR_ADAPTER='tesseract'
npm.cmd start
```

설치 명령은 별도 `addons/ocr` 의존성과 고정 버전의 언어 자료를 준비한다. 언어 자료는 [공식 tessdata_fast 저장소](https://github.com/tesseract-ocr/tessdata_fast)에서 받아 SHA-256을 검증한다. 인식 중에는 로컬 파일만 사용하며 외부로 원문을 보내거나 언어 파일을 자동 다운로드하지 않는다. 폐쇄망에서는 연결된 빌드 환경에서 설치한 `addons/ocr` 전체를 함께 옮긴다.

스캔 PDF에는 Poppler의 `pdfinfo`와 `pdftoppm`이 필요하다. Linux에서는 `poppler-utils`를 설치하고, Windows에서는 두 실행파일을 PATH에 두거나 `.env.example`의 `PAIKP_PDFINFO_BIN`·`PAIKP_PDFTOPPM_BIN`에 절대 경로를 설정한다. Dockerfile은 OCR과 Poppler를 이미지에 포함하도록 구성했다. 이 변경의 로컬 Docker 이미지 빌드는 아직 검증하지 않았다.

기본 한도는 PDF 10페이지, 전체 처리 90초, 동시 1건이다. 한도를 넘으면 일부 내용만 조용히 저장하지 않고 실패한다. 텍스트층이 있는 PDF는 기존 텍스트 파서를 사용한다. `운영과 감사` 화면에서 이미지·PDF 설치 상태와 현재 서버 실행 이후 마지막 인식 성공 시각을 확인한다. 설치 상태는 실제 문서의 인식 정확도를 보장하는 지표가 아니다.

`npm.cmd run verify:ocr`는 실제 픽셀 이미지와 두 페이지 스캔 PDF를 수집하고 한국어·영어·페이지·신뢰도·시간 초과·페이지 제한을 검사한다. 엔진이나 Poppler가 없으면 이 명령은 실패한다. 일반 회귀 검사에서는 선택적 OCR 의존성이 없는 환경의 해당 통합 사례를 건너뛰며, `verify:ocr` 결과와 구분한다. 엔진 API는 [Tesseract.js 문서](https://github.com/naptha/tesseract.js/blob/master/docs/api.md)를 따른다.

## 실제 모델 평가

`npm.cmd run eval -- --output=output/evaluation.json`은 선택한 답변·검색 어댑터를 호출한다. 기본 Codex 연결에는 서비스 실행 계정의 로그인이 필요하며 모델 사용량이 발생한다. 어댑터 오류가 나면 평가를 실패로 기록한다. 평가 명령은 `.env` 파일을 자동으로 읽지 않으므로 필요한 재정의는 프로세스 환경변수로 지정한다. 앱 데이터 대신 새 합성 시연 자료만 사용한다.

```powershell
# 내장 답변기 평가
$env:PAIKP_MODEL_ADAPTER='builtin'
$env:PAIKP_VECTOR_INDEX_ADAPTER='builtin'
$env:PAIKP_OFFLINE='true'
npm.cmd run eval -- --output=output/evaluation-builtin.json
```

다른 HTTP 모델은 `--model-config=경로/model.json`으로 지정한다. JSON 필드는 `name`, `endpoint`, `model`, `credential_env`, `data_policy`다. `credential_env`에는 토큰 값이 아닌 환경변수 이름을 적으며 인증 없는 로컬 서버에서는 생략할 수 있다. `data_policy`는 `local-only` 또는 `external_allowed`다. 기존 공급자 주소 허용 목록(`PAIKP_PROVIDER_ORIGINS`)과 폐쇄망 설정도 적용된다. 토큰을 보고서나 설정 파일에 복사하지 않는다.

보고서에는 실제 모델·어댑터, 자료 내용 hash, 사례별 답변·인용·실패 이유와 지연 시간을 남긴다. `--cases=PRIV-01,ATLAS-02`처럼 일부만 실행한 진단은 출시 통과로 계산하지 않으며 종료 코드 1을 반환한다. 전체 실행도 기준을 통과하지 못하면 코드 1을 반환한다.

자동 평가는 현재 원문 버전·접근 권한·선택 범위·인용 일치와 원문 문장 추출을 검사한다. 재서술은 `NON_EXTRACTIVE_OR_UNSUPPORTED_CLAIM`으로 분류하므로 별도 의미 검토가 필요하다. 답변 출처 일치율과 한국어 포함률은 각각 출처 제목과 한글 포함 여부를 확인하는 좁은 지표다. `release_ready`는 이 합성 추출 평가의 통과 여부이며, 원격 클라이언트·OCR·운영 배포를 포함한 [전체 출시 조건](docs/IMPLEMENTATION_RELEASE_2026_10_08.md)을 대체하지 않는다.

재서술 검토는 저장한 보고서에서 빈 양식을 만들고 각 사례의 사실 일치·질문 적합성·언어와 판단 근거를 기록한다. 숫자·날짜·단위·대상·조건·부정을 원문과 대조한다. `uncertain`이 남거나 검토가 비어 있으면 통과할 수 없다. 검토자 종류(`human`/`assistant`)와 방법도 기록한다.

```powershell
npm.cmd run eval:review -- --report=output/evaluation.json --template=output/semantic-review.json
# 양식의 검토자·검토 시각·각 사례 판정과 근거를 채운 뒤 실행
npm.cmd run eval:review -- --report=output/evaluation.json --review=output/semantic-review.json --output=output/reviewed-evaluation.json
```

검토는 원래 보고서 전체의 hash에 결합되며 원문·답변·모델이 바뀌면 재사용할 수 없다. 긍정적인 의미 판정으로 권한·자료 범위·실행 오류·부분 실행 실패를 덮을 수 없다. 사실 일치·질문 적합성은 각각 95%, 언어 적합성은 90%가 기준이다. 원래의 자동 검사 결과는 그대로 보존하며 검토 결과도 지식 게시 권한으로 사용하지 않는다. [실제 Luna 실행](eval/fixtures/codex-luna-2026-10-09.report.json)과 [Codex의 사례별 검토](eval/fixtures/codex-luna-2026-10-09.review.json)는 합성 자료에 대한 재현 예시다. 사람의 승인 기록은 아니며, CTX-08의 응답 언어 불일치를 남겼다.
