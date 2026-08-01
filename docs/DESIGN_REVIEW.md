# PAIKP 문서셋 v1.0 — 기능·설계 검토 보고서

- 검토 대상: `PAIKP_Document_Set_v1.0.zip` (Portable AI Knowledge Platform, 기준일 2026-07-17, Baseline)
- 검토일: 2026-07-17
- 검토 범위: DOCX 기준 문서 13종 전체, 기계가독 산출물 9종, QA Report

---

## 1. 검증 결과 요약

문서셋이 스스로 선언한 "완료 기준"(DOC-00 §7)을 기계가독 산출물 기준으로 재검증한 결과, 모두 일치했다.

| 항목 | 선언 수량 | 실측 결과 |
|---|---|---|
| 시스템 요구사항 | 164 (Must 125 / Should 38 / Could 1) | 164건, ID 중복 0 — 일치 |
| 요구사항 추적표 (CSV) | 164행 | 164행, ID·Phase·Component·Test·설계문서 연결 완비 |
| MCP Core Tool | 84종 | 84종 (MVP 57 / Growth 25 / Enterprise 2) |
| Tool 위험 등급 분포 | R0–R5 | R0:3, R1:45, R2:18, R3:11, R4:7 |
| Agent Gateway REST | 81 Endpoint | OpenAPI 3.1.1 파싱 정상, 81 Operations, operationId 중복 0 |
| Phase별 요구사항 | — | MVP 95 / Growth 41 / Enterprise 22 / Target 3 / 전이 3 |

문서 간 용어·수치 정합성이 높고, 요구사항 ID → 설계 문서 → Tool/API → Test ID 추적 체계가 실제로 파일 수준에서 연결되어 있다. **구현 착수 기준선으로 사용 가능한 상태다.**

## 2. 제품 정의 (문서 기준)

> "문서를 넣으면 근거가 연결된 기업 지식 시스템이 만들어지고, 검색에서 이해와 실행까지 이어진다."

- **파이프라인**: Documents → Ontology → Knowledge Graph → Wiki/FAQ/RAG → MCP/API/Agent Tools → Governed Work
- **핵심 원칙**: 검색 서비스는 Agent 없이 독립 완결 제품(Search First), 원본 Evidence 우선(Evidence First), Agent는 Gateway의 Policy·Approval·Audit를 우회할 수 없는 통제된 Client(Governed Action), 단일 노드·폐쇄망 일급 지원(Portable by Default)

### 제품 계층 (6계층)

| 계층 | 역할 |
|---|---|
| Knowledge Experience | Search, Chat, Wiki, FAQ, Graph Explorer, Project/Person/Process View |
| Knowledge Services | Ingest, Extraction, Ontology, Graph, Hybrid RAG, Evidence |
| Agent Plane | MCP, Context Pack, Session, Memory, Agent Run |
| Execution Plane | Workspace, Preview, Test, Connector Action, Workflow |
| Governance Plane | ACL, Policy, Approval, Quality, Audit, Retention |
| Platform Plane | Storage, Model Gateway, Job, Observability, Backup, Package |

## 3. 기능 요약

### 3.1 지식 수집·모델링 (ING 12건, KNO 16건)
- 지원 형식: PDF/DOCX/XLSX/PPTX/HTML/MD/TXT/EML/이미지/JSON/CSV. 원본은 Content Hash 기반 불변 보관, 파생물과 분리.
- 파이프라인: Register → Acquire → Parse → Chunk(계층형, 300–900 tokens, overlap 10–15%) → Extract → Resolve → Align → Index → Materialize → Validate/Publish.
- Ontology: Core 14 Class(Person, Project, Rule, Decision, Risk, System 등) + 16 Core Relation, Tenant별 승인형 Domain 확장, Semantic Versioning.
- 지식 유형을 **Fact / Claim / Decision / Hypothesis / Requirement / Generated**로 구분하고 답변 정책을 달리 적용. 상충 Claim은 자동 병합하지 않고 conflict group으로 보존.
- 모든 Relation/Statement에 Provenance(추출기 버전, confidence, 유효기간, 승인 상태) 필수. 지식 상태 lifecycle: candidate → validated → approved → published → deprecated/superseded/rejected.

### 3.2 검색·RAG (SRCH 22건, EXP 12건)
- Hybrid Retrieval: Keyword(BM25/FTS5) + Vector + Graph + Metadata를 RRF(k=60, intent별 가중치)로 융합, 선택적 Rerank.
- 10단계 Query Pipeline: 인증/Scope → 정규화 → Intent/Entity → Query Plan → 병렬 Retrieve(ACL pushdown) → Fusion/Rerank → **ACL 재검증** → Evidence Pack → Answer → Format/Observe.
- Answer Contract: 문장별 Citation 필수, answer_status = supported/partial/insufficient/conflicting/stale. 근거 부족 시 추측 대신 Abstention(EVIDENCE_INSUFFICIENT를 정상 결과로 취급).
- Wiki/FAQ/Project/Person/Process 페이지는 전부 재생성 가능한 Materialized View — snapshot·stale 관리, 게시는 승인 정책 경유.
- 사람과 Agent가 **동일한 Evidence Pack**에서 파생된 응답(Human view / Context Pack)을 사용.

### 3.3 Agent 통합 (MCP 16건, WFL 16건)
- MCP 2025-11-25 (Streamable HTTP + STDIO Proxy) + REST(OpenAPI 3.1.1) 이중 계약. 동일한 Tool Registry·Policy·Approval·Audit 공유.
- Core Tool 84종 / 8개 영역: Knowledge Search 8, Document&Evidence 12, Entity/Graph/Ontology 16, Wiki/FAQ/People/Project/Process 14, Workflow 8, Agent Context&Memory 8, Workspace&Execution 8, Governance&Platform 10.
- 위험 등급 R0(상태)–R5(운영 배포·대량 삭제). R3+는 Policy 조건부 승인, R4+는 사람 승인 필수, R5는 이중 승인.
- Agent Profile 6종(knowledge-reader, knowledge-orchestrator=Hermes, codex-developer, knowledge-curator, workflow-operator, platform-admin)으로 Tool 노출 제한: `VisibleTools = Registry ∩ Profile ∩ TokenScopes ∩ TenantPolicy ∩ SessionScope ∩ ProjectScope ∩ EnvPolicy`.
- Context Pack: chunk 배열이 아닌 facts/claims/rules/evidence/entities/conflicts/allowed·prohibited actions 구조화 계약 (JSON Schema 제공).

### 3.4 실행 통제 (Workflow·Workspace)
- Propose–Approve–Execute–Verify–Record lifecycle. 승인은 `hash(tool, version, arguments, plan, targets, agent, session, workspace, expiry)`에 결합 — 승인 후 변경 시 재사용 불가, single-use execution token.
- 자기 승인 금지(SoD), Agent에게 approve/reject Tool 미제공.
- Workspace: allowed/denied path manifest, network 기본 deny, secret은 broker가 실행 시점 단기 주입. Codex는 MVP/Growth에서 Patch+Test artifact까지만 생성, commit/deploy는 별도 승인 Workflow.
- 위임(delegation)은 부모 권한의 strict subset만 자식 Session에 부여.

### 3.5 보안·거버넌스 (SEC 16건 + Control Matrix 10종)
- RBAC + ABAC + ReBAC + Resource ACL + Tool Scope + Session Scope 교집합 평가.
- Prompt Injection: 검색 문서를 지시가 아닌 비신뢰 Evidence로 처리(instruction hierarchy), red-team corpus 상시 평가.
- 검색 결과 개수·자동완성·Graph 형태로도 비공개 Entity 존재를 추론하지 못하게 함(existence leak 방지).
- Audit: append-only + hash chaining, R4/R5는 audit 기록 실패 시 fail-closed.
- Abuse Case 12종(AC-01~12)과 Control Matrix(C-01~10)가 Requirement·Test에 직접 매핑됨.

### 3.6 배포·운영
- MVP: 단일 노드 Modular Monolith(paikp-server/worker/scheduler) + SQLite(WAL, FTS5) + Local Object Store + Model Gateway. 목표 규모 100만 Fragment, 동시 50명, 검색 P95 2초.
- Target: PostgreSQL/OpenSearch/Qdrant급/Graph DB/Redis/Kafka로 Adapter 전환, HA·Multi-tenant·Federation. 전환 Trigger(write contention, index 크기, graph edge 수 등)가 수치로 정의됨.
- RPO/RTO: MVP 24h/4h → Enterprise Critical 15m/1h. 오프라인(폐쇄망) 설치·서명된 업데이트 번들 지원.

### 3.7 로드맵
P0 Foundation(4–6주) → P1 MVP 검색 Pilot(12–16주, 95개 요구사항) → P2 Growth 통제된 Agent 실행(12–20주) → P3 Enterprise(6–12개월) → P4 Federated Target. Agent 성숙도 사다리 A0(Read)→A5(Critical)로 실행 범위를 단계 확대.

## 4. 설계 강점

1. **검색·Agent 분리 원칙이 일관됨** — "검색은 Agent 없이 완전한 제품"(ADR-001)이 요구사항(BR-001), 아키텍처, 로드맵 게이트("검색·Evidence·ACL이 Agent 실행의 선행 Gate")까지 관통한다.
2. **Evidence-first가 데이터 모델에 내장** — Provenance chain(Answer→Statement→Evidence→Fragment→DocumentVersion→SourceObject)이 스키마 수준에서 강제되고, published 지식의 Evidence 연결 100%가 품질 게이트다.
3. **Agent 보안 설계가 구체적** — 승인 불변값 결합, single-use token, SoD, workspace network deny, secret broker 등이 추상 원칙이 아닌 검증 가능한 시험 항목(replay/mutation/escape test)으로 정의됨.
4. **MVP→Target 전환 경로가 현실적** — SQLite-first + Repository Adapter + Outbox로 시작하되, 전환 Trigger가 수치로 명시되고 조기 microservice화를 명시적으로 배제(ADR-002/012/013).
5. **확률적 품질의 제품화** — Faithfulness/Citation/Abstention이 KPI이자 Release Gate이며, Golden/Red-team Dataset 회귀가 Model·Prompt·Parser 변경의 필수 조건(NFR-023).
6. **기계가독 계약 중심** — Tool Catalog·OpenAPI·Schema·DDL이 "문서의 부록이 아니라 구현 계약"으로 선언되고 실제로 파싱·정합성 검증을 통과한다.

## 5. 검토 의견 — 리스크 및 보완 권고

구현 착수 전 아래 항목을 확인·결정할 것을 권고한다.

### 5.1 MVP 범위가 크다 (일정 리스크)
- MVP에 요구사항 95건(전체의 58%), Tool 57종이 배정되어 있다. 12–16주 목표 대비 부담이 크다. 특히 Graph 검색(SRCH-004), 영향 분석(KNO-011), Graph Explorer(EXP-006), 비교 질의(SRCH-014)까지 모두 MVP Must다.
- **권고**: MVP 내부에서도 우선순위 재분류(예: M1 = ingest+FTS+Evidence Q&A+ACL, M2 = graph/impact/wiki)로 단계적 릴리스를 계획할 것. 문서의 "MVP 순서"(DOC-11 §4.2)가 이미 이 순서를 암시하므로 마일스톤으로 공식화하면 된다.

### 5.2 한국어 검색 품질이 미결정 상태 (OI-03)
- 한국어·영어 혼합 질의가 MVP Must(SRCH-016)인데 형태소 분석기/tokenizer 선택이 미결정이다. SQLite FTS5의 기본 tokenizer는 한국어 복합어·조사 처리에 취약해 Recall@20 ≥ 0.90 게이트 달성에 직접 영향을 준다.
- **권고**: P0에서 실제 Pilot 문서로 FTS5 trigram/n-gram 보조 vs 외부 형태소 분석기(예: mecab-ko 계열) 벤치마크를 최우선 Spike로 수행할 것.

### 5.3 단일 노드 성능 목표의 검증 필요 (NFR-001 vs NFR-004)
- 100만 Fragment에서 Keyword+Vector+Graph 병렬 검색 + Rerank + ACL 재검증을 P95 2초에 처리하는 목표는 SQLite 기반 vector adapter(sqlite-vec, OI-05 미결정)로는 도전적이다. Embedding 차원·필터 조합에 따라 ANN 성능 편차가 크다.
- **권고**: P0 Spike(FND-04)에서 목표 규모의 합성 데이터로 retrieval 경로 전체(E2E)를 측정하고, 미달 시 vector adapter를 조기 확정할 것.

### 5.4 ACL leak = 0 게이트의 구현 난이도
- 선필터+후검증 이중 구조는 옳지만, Graph 탐색 경로·검색 결과 count·autocomplete·Citation resource까지 모든 표면에서 existence leak을 막아야 한다(AC-01/02). 이는 사실상 모든 조회 경로에 대한 공통 미들웨어 설계를 요구한다.
- **권고**: ACL 평가를 각 retriever에 개별 구현하지 말고 단일 Authorization 모듈(Effective scope 계산기)로 공통화하고, cross-tenant/leak 자동화 테스트를 P1 첫 스프린트부터 CI에 포함할 것.

### 5.5 Agent 생태계 종속성 관리
- 문서가 Codex·Hermes를 대표 Client로 명명하지만 MCP-016(Client 독립성)과 ADR-006으로 내부 계약의 독립성은 확보되어 있다. 다만 참조 표준(MCP 2025-11-25, OWASP Agentic Top 10 등)은 변화가 빠르다.
- **권고**: 문서가 이미 정의한 Protocol Adapter 경계를 첫 구현부터 물리적 모듈로 분리하고, interop test matrix(NFR-028)를 P1에서 표준 MCP Client 1종으로 최소 가동할 것.

### 5.6 기타 확인 사항
- **미결정 과제 15건(OI-01~15)** 중 P0 시점 결정 항목이 6건(Pilot Domain, Embedding 모델, 한국어 tokenizer, Local LLM profile, vector adapter, Portal UI framework)이다. P0 착수와 동시에 Owner·기한을 배정해야 로드맵이 유효하다.
- **Growth의 Approval/Workspace 의존성**: MVP에서 approval request/status(TOOL-076/077)와 policy.evaluate가 이미 존재하므로, Growth의 승인 결합(WFL-006) 스키마(hash 필드)를 MVP DDL에 선반영해 두면 전환 비용이 줄어든다 (문서의 "확장 Hook" 원칙과 일치).
- **문서 자체 품질**: QA Report 기준 DOCX 렌더링·스키마·DDL 검증 전항 PASS. 본 검토에서도 불일치를 발견하지 못했다.

## 6. 결론

문서셋은 요구사항–아키텍처–상세설계–보안–시험–로드맵이 단일 기준선으로 정합하게 연결된, 드물게 완성도 높은 구현 착수 산출물이다. **P0 Foundation을 즉시 시작할 수 있는 수준**이며, 착수 시 우선 순위는:

1. P0 Spike: 한국어 검색 벤치마크(OI-03) + 목표 규모 retrieval 성능 검증(OI-05, NFR-001)
2. 미결정 과제(OI-01~15) Owner/기한 배정
3. MVP 95건의 내부 마일스톤 분할 (검색 코어 우선, Graph/Wiki 후속)
4. ACL 공통 모듈 + cross-tenant 자동화 테스트를 첫 스프린트 CI에 탑재

---

### 부록 — 문서셋 구성

| # | 문서 | 내용 |
|---|---|---|
| 00 | 문서셋 가이드·추적성 | 기준선, 변경관리, 요구사항 추적 |
| 01 | 제품 비전·범위·업무 요구사항 | 문제, Persona 8종, 시나리오, KPI |
| 02 | SRS | 요구사항 164건 (BR/ING/KNO/SRCH/EXP/MCP/WFL/SEC/ADM/NFR) |
| 03 | 시스템 아키텍처 | 논리 13 컴포넌트, MVP 단일노드, Target 분해, Fitness Function |
| 04 | 지식·데이터·Ontology·Graph | Canonical model 12객체, Core Ontology, Provenance, Package |
| 05 | 검색·RAG·Wiki·FAQ | 10단계 pipeline, RRF, Answer Contract, 평가 지표 |
| 06 | MCP·Gateway API | Tool 84종, REST 81 Endpoint, 승인 결합, 오류 코드 |
| 07 | Agent Runtime·Workflow·Workspace | Hermes/Codex, delegation, workspace 격리, E2E 시나리오 |
| 08 | 보안·권한·감사 | 위협모델, RBAC/ABAC/ReBAC, injection 방어, IR runbook |
| 09 | 배포·운영·DR | 4개 배포모드, SLO, backup/restore, MVP→Enterprise 전환 |
| 10 | 시험·품질·수용 | Golden query 게이트, Agent safety, security blocker, UAT 8종 |
| 11 | 로드맵·Backlog | P0–P4, Epic, 성숙도 사다리, Go/No-Go |
| 12 | 용어집·ADR·Risk | 용어 25+, ADR 15, Risk 20, 미결정 15, 표준 참조 |

기계가독 산출물: `mcp_tool_catalog_84.json`, `agent_gateway_openapi_3.1.1.yaml`, `context_pack.schema.json`, `knowledge_package_manifest.schema.json`, `sqlite_mvp_schema.sql`, `event_catalog.yaml`(39종), `requirements_catalog.json`/`requirements_traceability.csv`(164건), 다이어그램 10종.
