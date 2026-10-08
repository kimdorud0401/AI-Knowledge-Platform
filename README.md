# Portable AI Knowledge Platform

문서를 넣으면 권한이 적용된 검색·근거 답변·Knowledge Graph·Wiki/FAQ·Agent Context Pack으로 이어지는 단일 노드 기업 지식 플랫폼이다. 설계 기준선 v1.1의 검색·지식 관리·승인 흐름을 구현했으며, 실행기 연결과 운영 규모 검증이 필요한 기능은 아래에 구분했다.

## 바로 실행

```powershell
npm.cmd ci
npm.cmd run check
npm.cmd run build
npm.cmd start
```

브라우저에서 `http://localhost:4310`을 연다. 최초 시작 시 한국어 정책·프로젝트·운영 문서가 들어 있는 시연 Dataset이 자동 생성된다. 프로젝트 기본 AI는 **Codex GPT-6 Luna / high**이며 서비스 실행 계정의 Codex 로그인이 필요하다. 설정과 검증은 [Codex 연결 안내](docs/CODEX_LUNA.md)를 참고한다. 명시적인 폐쇄망 설정은 외부 호출을 차단한다. 개발 기본 인증은 demo이며, 운영 인증은 자체 이메일 계정(`PAIKP_AUTH_MODE=local`) 또는 OIDC(`PAIKP_AUTH_MODE=oidc`)를 사용할 수 있다. 외부에 노출하는 운영 환경에서 demo 인증을 사용하지 않는다.

로컬 `npm start`와 `npm run dev:api`는 `.env`와 `.env.codex`가 있으면 읽는다. 중복 설정은 `.env.codex`가 우선하며, 프로세스에 직접 주입한 환경변수가 파일보다 우선한다. PowerShell에서는 `$env:PAIKP_PORT='4310'`처럼 지정한다. 자체 이메일 계정의 가입·운영 및 관리자 초기화는 [운영 Runbook](docs/RUNBOOK.md#자체-이메일-계정)을 참고한다. 조직 인증 서버 연결은 [연결과 관리 기능 안내](docs/COMPLETION_2026-09-23.md)를 참고한다.

테스트는 실행마다 별도의 임시 데이터 폴더를 사용하며 앱의 `PAIKP_DATA_DIR`에 쓰지 않는다. 시험 결과 DB를 특정 위치에 보관하려면 전용 빈 폴더를 `PAIKP_TEST_DATA_DIR`로 지정한다. `coverage`는 별도 커버리지 검사이고, `eval`·`seed`는 이 테스트 격리를 적용받지 않는다. HTTP 벤치마크는 자체 임시 폴더를 사용한다.

## 구현 범위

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
- React Portal: Evidence spine, 문서 수집, Graph Explorer, Agent Gateway, 운영 Console

**P2 Growth 및 Enterprise:** 요청 원문·대상·diff에 결합된 Approval Center와 이중 통제, plan·simulate·verify·handoff와 승인된 파일 변경을 제공하는 Workflow DSL, Tenant별 workspace 격리·기본 egress deny·변경 전 preview diff를 구현했다. MCP 비동기 task와 agent run, Hermes profile, Principal/Tenant/Tool/Model/Connector quota·비용 계측·batch 성능 격리, 수집 민감도 분류·삭제 전파·외부 OCR 연결 지점·증분 재처리, conformance kit를 갖춘 Connector SPI와 permission sync를 제공한다. Ontology 확장 versioning·review·시간 유효성 timeline, 검색 explainability·feedback·export·subscription, Prompt Registry·feature flag·webhook·dataset governance, online evaluation experiment와 judge calibration도 포함한다. 보안·관리 범위는 incident response endpoint와 policy simulation, Tenant 관리·암호화·retention·legal hold, WORM Audit export·SBOM·secret broker·전용 deployment channel까지 확장되며, Knowledge Package export/import와 Model·Vector Index·Graph Store·Object Store·Agent Runtime adapter seam으로 배포와 저장 계층을 교체할 수 있다.

문서 생명주기 개선의 작업별 범위와 완료 기준은 [개선 계획](docs/DOCUMENT_LIFECYCLE_IMPLEMENTATION_PLAN.md), 검증 결과는 [문서 생명주기 검토](docs/DOCUMENT_LIFECYCLE_REVIEW.md)를 참고한다.

2026-09-24 전체 기능 검수와 페이지별 GUI 개선 내용은 [전체 기능·GUI 검수 기록](docs/FULL_REVIEW_AND_GUI_2026_09_24.md)에 정리했다.

프로젝트 기본 `codex` 답변기는 Luna/high로 원문 근거를 인용한 문장을 생성한다. 오프라인용 `builtin`은 원문에서 근거 문장을 선택한다. `http` 모델·벡터 어댑터를 선택하면 등록된 모델 서버로 생성형 답변과 저장된 임베딩으로 검색 후보를 재정렬한다. 임베딩은 관리자가 `/api/v1/models/embeddings/index`에서 배치 색인해야 하며, 검색 요청 중 원문 전체를 임베딩하지 않는다. 허용 주소·전송 정책·인증·시간 제한과 인용 검사를 적용한다. 포털의 **지식 관리**에서 Wiki·FAQ 생성·편집·버전 비교·게시 검토와 관계 관리를 제공하며, **Wiki와 맥락**에서는 게시된 지식과 원문을 확인한다. 문서별 목적과 최신 검수 결과는 [문서 안내](docs/README.md)를 참고한다.

2026-09-25 결함 수정과 검증 범위는 [개선 결과](docs/REMEDIATION_2026_09_25.md)를 참고한다. OCR 엔진이 없으면 이미지·스캔 문서 수집은 `OCR_UNAVAILABLE`로 실패한다. 파일 변경 외 Workflow 단계는 신뢰된 서버 실행기를 등록해야 하며, 미등록 단계와 Agent 위임은 성공으로 처리되지 않는다. 기본 답변기는 강화된 평가에서 불필요한 답변 보류가 발견되어 품질 출시 기준을 아직 통과하지 못했다.

## 구조

화면별 소스와 서버 경계는 [프로젝트 구조 안내](docs/PROJECT_STRUCTURE.md), 외부 Agent 검색 연결과 기능 검토는 [Agent 연결 안내](docs/AGENT_INTEGRATION.md), 온톨로지 기반 검색과 저장 규칙은 [온톨로지와 검색 동작](docs/ONTOLOGY_AND_SEARCH.md), LLM·Wiki·그래프 관리 검수는 [LLM·Wiki·그래프 검수](docs/LLM_WIKI_GRAPH_REVIEW.md)를 참고한다.

```text
src/server/   core, ingest, search, authorization, graph, MCP, operations
src/web/      Portal UI
src/shared/   public TypeScript contracts
spec/v1.1/    requirements, MCP catalog, JSON Schema, OpenAPI
docs/         design baseline, development plan, runbook
deploy/       offline deployment profile
```

Agent 검색 연결은 서버 실행 후 `npm.cmd run verify:agent`로 확인한다. MCP 주소는 `http://127.0.0.1:4310/mcp`이며, 검색 본문·근거를 구조화 결과와 텍스트 양쪽으로 반환한다.

API 계약은 `GET /api/v1/openapi.json`, MCP endpoint는 `POST /mcp`다. 운영 절차는 [docs/RUNBOOK.md](docs/RUNBOOK.md), Enterprise HA·DR·확장 배포 기준은 [deploy/enterprise-profile.md](deploy/enterprise-profile.md), 원본 개발계획은 [docs/DEVELOPMENT_PLAN.md](docs/DEVELOPMENT_PLAN.md)를 참고한다.

용량 게이트는 `npm.cmd run benchmark:full`, 수집 처리량은 `npm.cmd run benchmark:ingest`로 재현한다. 60개 다국어 Golden query와 UAT-01~08은 `npm.cmd run check`에 포함된다.
