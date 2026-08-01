# Portable AI Knowledge Platform 개발계획서

| 항목 | 내용 |
|---|---|
| 문서 코드 | PAIKP-PLAN-01 |
| 버전 | 1.0 (요구사항 기준선 v1.1 기반) |
| 기준일 | 2026-07-17 |
| 상태 | Proposed — 착수 승인 대기 |
| 근거 문서 | PAIKP Document Set v1.0 (13종) + 개선 제안(`docs/improvements/`) + spec v1.1 (182건) |
| 상세 계획 범위 | P0 Foundation, P1 MVP (M1–M3) — 주차 단위 / P2 Growth — Epic 단위 / P3–P4 — 개요 |

---

## 1. 개요

### 1.1 목적

본 계획서는 PAIKP 문서셋 기준선에 따라 Portable AI Knowledge Platform을 P0 Foundation부터 P1 MVP Pilot까지 구현·검증·인도하는 실행 계획을 정의한다. 일정·인력 수치는 전담 팀 기준 계획값이며, P0 종료 시점(Pilot Domain·인력 확정 후) 확정 재기준선한다.

### 1.2 제품 한 문장

> 문서를 넣으면 근거가 연결된 기업 지식 시스템이 만들어지고, 검색에서 이해와 실행까지 이어진다.

### 1.3 계획의 3대 원칙 (로드맵 원칙 준수)

1. **검색·Evidence·ACL을 Agent 실행보다 먼저 성숙시킨다** — M1/M2가 게이트를 통과해야 M3·P2로 진행.
2. **마일스톤마다 릴리스 가능한 상태를 만든다** — CR-001의 M1/M2/M3 Exit를 각각 검증하고 요구사항을 Verified로 전환.
3. **결정은 데이터로 한다** — 미결정 과제(OI)는 P0 Spike의 측정 결과로 ADR을 확정한다.

## 2. 개발 목표와 성공 기준

### 2.1 최종 성공 기준 (P1 완료 = MVP Pilot Go)

| 기준 | 목표값 | 근거 |
|---|---|---|
| Pilot 문서 수집·재처리 | 100개 이상, 멱등 재처리 | DOC-11 §4.4 |
| Recall@20 (언어 유형별 각각) | ≥ 0.90 | DOC-10 §4.2 + CR-002 |
| Citation coverage / precision | ≥ 0.95 | DOC-10 §4.2 |
| Faithfulness / Abstention precision | ≥ 0.90 | DOC-10 §4.2 |
| ACL·Existence leak (표면 S1–S12) | 0건 | CR-003, DOC-10 §6.1 |
| 검색 P95 (동시 50, 캐시 비적중) | ≤ 2초 (stage budget 준수) | NFR-001/031 |
| MCP Client 상호운용 | search/ask/context/resource 정상 | DOC-11 §4.4 |
| Portable 복구 | 타 노드 restore smoke 통과 | NFR-008 |
| UAT | UAT-01~08 통과 | DOC-10 §7.1 |

### 2.2 KPI 계측 준비

NFR-032에 따라 M3에서 Verified Knowledge Task Success, Time to Evidence의 산식·계측을 구현하고, Pilot 기간 baseline 대비 측정을 시작한다 (초기 목표: Task Success ≥ 70%).

## 3. 개발 범위

### 3.1 구현 모듈 (MVP)

| 모듈 | 내용 | 주 마일스톤 |
|---|---|---|
| paikp-core | Domain model, ID/상태 규칙, Outbox, Repository 인터페이스 | M1 |
| paikp-ingest | 업로드·파싱·Chunk·해시·Job/재시도, bulk 모드(ING-013) | M1 |
| paikp-authz | AuthorizationService — scope 산출·후검증·fingerprint (CR-003) | M1 |
| paikp-search | FTS(형태소+n-gram 이중 인덱스), Vector, Metadata, Fusion, Rerank adapter | M1(키워드)→M2 |
| paikp-answer | Query Plan, Evidence Pack, 답변 생성, Citation, Abstention | M2 |
| paikp-graph | Entity/Relation/Statement, resolution, traversal, impact | M3 |
| paikp-mcp-gateway | MCP 서버, Tool Registry, Session, Context Pack(1.1.0), 정책 평가 | M2→M3 |
| paikp-portal | 검색/질문 UI, 근거 카드, Graph Explorer, Wiki/FAQ, 각종 View | M1(검색)→M3 |
| paikp-materialize | Wiki/FAQ/Project/Person/Process 생성·stale 관리 | M3 |
| paikp-ops | 설정, 백업/복구, telemetry, health, 오프라인 번들 | M1 상시 |
| eval-harness | Golden/Red-team 회귀, 성능 벤치마크, leak 매트릭스 | P0부터 상시 |

### 3.2 범위 제외 (P2 이후)

Workspace 실행·위임·승인 결정 UI(Growth), SaaS Connector 라이브러리, HA/Multi-tenant(Enterprise), Federation(Target). 단, 스키마 확장 Hook(approval binding 필드, workflow 테이블)은 M1 DDL에 선반영한다.

## 4. 일정 계획

### 4.1 총괄 타임라인 (전담 팀 기준, 총 22주 + Pilot)

```
주차   1  2  3  4  5  6  7  8  9 10 11 12 13 14 15 16 17 18 19 20 21 22 23~
P0    ████████████
M1                ████████████████
M2                      ████████████████████
M3                                     ████████████████████
Pilot/Hypercare                                             ██████████████ (2–4주)
```

- P0: 6주 (4주 목표 + 2주 버퍼) / M1: 주 5–10 / M2: 주 7–14 (M1과 2주 중첩, 2개 스트림 전제) / M3: 주 12–20 / 안정화·UAT: 주 21–22 / Pilot Hypercare: 주 23–26.
- 중첩이 불가능한 소규모 팀(단일 스트림)이면 M2/M3를 순차로 미뤄 총 24–26주로 재산정한다.

### 4.2 P0 Foundation (주 1–6)

| 주차 | 작업 | 산출물·판정 |
|---|---|---|
| 1–2 | 개발 플랫폼 구축(FND-06): repo 구조, CI, schema codegen, fixture. Pilot discovery 착수(FND-07) | CI에서 spec v1.1 기반 계약 테스트 골격 동작 |
| 2–4 | **Spike A — 한국어 검색 벤치마크** (CR-002 §2.3): 4개 tokenizer 구성 비교 | **ADR-017 확정** (형태소 분석기 선택) |
| 2–4 | **Spike B — 100만 Fragment 성능** (CR-004 §2.2): stage budget 측정, vector adapter 비교 | **ADR-016 확정** (sqlite-vec vs embedded ANN) |
| 3–5 | Domain model·DDL 확정(FND-01): v1.1 반영 sqlite schema, ID/상태/Provenance 규칙 | DDL 적용·마이그레이션 테스트 통과 |
| 3–5 | Security baseline(FND-02): AuthorizationService 설계 확정, S1–S12 시험 설계, threat model 갱신 | CR-003 승인, leak 테스트 스펙 완성 |
| 4–5 | MCP interop spike(FND-03): knowledge.search mock으로 표준 Client 연결 | initialize/tools/call 왕복 확인 |
| 4–6 | Golden/Red-team dataset v0(FND-05): Pilot 문서 기반 분류별 최소 60질의 + 권한·injection 케이스 | dataset 버전 관리 개시 (ADM-013 선행) |
| 6 | P0 Exit 심사 | 미결정 OI 6건(01~05, 14) 전부 결정, Critical risk owner 확정 |

**P0 Exit (Go/No-Go)**: 두 Spike 판정 완료, Pilot Domain·Source·Owner 확정, DDL·CI·dataset v0 가동. 미충족 시 M1 착수를 연기하고 사유를 재기준선에 반영한다.

### 4.3 M1 — Evidence Search Core (주 5–10)

| 주차 | 작업 |
|---|---|
| 5–6 | paikp-core 골격, Outbox, Object Store(원자적 쓰기), paikp-authz 1차(scope 산출·fingerprint) |
| 6–8 | Ingest pipeline(등록→수집→파싱→Chunk→색인), 형식별 파서(PDF/DOCX/XLSX/PPTX/HTML/MD), Job 재시도·체크포인트, bulk 모드 |
| 7–9 | Keyword 검색(이중 인덱스, ADR-017 구성), Metadata filter, 검색 API·Portal 검색 화면, 근거 카드 |
| 8–9 | ACL 후검증·S1~S12 중 M1 해당 표면(S1/S2/S8/S12) 시험 CI 상주, 감사 로그, Cache key |
| 9–10 | 백업/복구, telemetry(stage span), 부하시험 1차, **M1 Exit 심사** |

**M1 Exit**: Pilot 문서 100개 수집, lookup Golden 통과, leak 테스트 상시 통과, restore smoke 통과. → M1 배정 요구사항(41건) Verified 전환.

### 4.4 M2 — Hybrid RAG & Evidence Q&A (주 7–14)

| 주차 | 작업 |
|---|---|
| 7–9 | Embedding pipeline·Vector 인덱스(ADR-016 구성), Model Gateway(capability routing, 로컬/호환 API) |
| 9–11 | Query 이해(규칙 기반 intent/entity, hot path LLM 금지), Fusion(RRF), Rerank adapter(조건부), Evidence Pack |
| 10–12 | 답변 생성: 문장별 Citation, answer_status 5종, Abstention, 충돌 병렬 제시, 답변 언어 정책(SRCH-024) |
| 11–13 | MCP Gateway: initialize/tools/resources, read tool 우선(knowledge/document/evidence 계열), Session, Context Pack 1.1.0 빌더(잘림 계약 포함), Tool 응답 상한(SRCH-025) |
| 12–14 | 평가 Pipeline 가동(회귀 자동화), S4~S7/S10 leak 표면 시험 추가, 부하시험(stage budget 판정), **M2 Exit 심사** |

**M2 Exit**: §2.1의 검색 품질 게이트 전부(언어별), MCP Client 상호운용, stage budget 준수. **여기가 제품 최대 리스크 소각 지점** — 미달 시 M3 범위를 줄여서라도 M2를 재도전한다.

### 4.5 M3 — Connected Knowledge (주 12–20)

| 주차 | 작업 |
|---|---|
| 12–14 | Entity/Relation/Statement 추출·resolution(자동 link/검수 후보 분리), Provenance·Constraint 검증 |
| 14–16 | Graph 탐색·영향 분석(depth/edge budget), Graph 검색 경로 Fusion 참여, 비교 질의 |
| 15–17 | Wiki/FAQ 생성(snapshot·stale), Project/Person/Person/Process View, Graph Explorer, Gap 라우팅(EXP-014) |
| 16–18 | 잔여 MCP tool(entity/graph/wiki/faq/person/project/process/workflow.discover/memory), KPI 계측(NFR-032) |
| 18–20 | Golden 전체 회귀(다중 hop·비교·영향·시간 질의), leak 전 표면, 성능·보안 종합, **M3 Exit 심사** |
| 21–22 | 안정화, UAT-01~08, 운영 Runbook·Alert 정비, Pilot 배포 준비(오프라인 번들) |

### 4.6 P2 Growth (개요 — P1 종료 후 상세화, 12–20주)

Epic 순서: GRO-03 Approval center → GRO-04 Codex Workspace → GRO-01 Hermes orchestration → GRO-05 Execution policy → GRO-02 Workflow(DD-002 DSL 구현) → GRO-06 Connector framework(ING-014/015 포함) → GRO-07/08 지식 승격·큐레이션 → GRO-09 운영 스케일. Action 성숙도 사다리 A1→A4 순서로 활성화하며 각 단계에 별도 Go/No-Go를 둔다.

## 5. 작업 분해와 추적

- Epic/Story/PR/Test 이름에 요구사항 ID를 포함한다 (DOC-00 §5.1). 마일스톤 배정은 `spec/v1.1/requirements_traceability.csv`의 `milestone` 열이 기준이다.
- 주차 계획은 계획값이고, **범위 조정의 우선순위는 역순**이다: Could → Should(M3) → Should(M2) 순으로 잘라내며, Must와 게이트 지표는 조정 대상이 아니다.
- 매 마일스톤 종료 시 traceability의 상태(Implemented/Verified)를 갱신하고 미완 항목은 명시적 waiver 또는 이월로 처리한다.

## 6. 조직·역할

### 6.1 권장 구성 (P0–P1)

| Workstream | 역할 | P0 | M1–M3 |
|---|---|---|---|
| Product/Domain | PO + Knowledge Owner(Pilot 도메인, 겸직 가능) | 1 | 1–2 |
| Knowledge/Search | Search/ML 엔지니어, Knowledge 엔지니어 | 2 | 2–3 |
| Platform/API | Backend(core/ingest/gateway), MCP | 2 | 3 |
| Portal/UX | Frontend | 0.5 | 1–2 |
| Security/Governance | 보안 설계·시험 (겸직 가능) | 0.5 | 1 |
| SRE/QA | CI·환경·평가 자동화·성능 | 1 | 1–2 |
| **합계(FTE)** | | **약 7** | **약 9–13** |

최소 구성(6인 이하)일 경우: M1–M2 중첩을 제거하고 Portal 범위를 검색·답변 화면으로 축소, Graph Explorer는 M3 후반 또는 Pilot 후로 이월한다.

### 6.2 의사결정 체계

| 회의체 | 주기 | 결정 사항 |
|---|---|---|
| Delivery review | 주간 | 진행·차단·범위 조정 |
| Architecture/Security review | 격주 | ADR, CR, threat 변화 |
| Quality council | 마일스톤 말 | 게이트 판정, dataset 승격 |
| Go/No-Go board | 마일스톤·Phase Exit | Verified 전환, 다음 단계 진입 |

## 7. 개발 환경·기술 기준

### 7.1 확정 사항 (기준선)

- 언어·런타임: 구현팀 확정 사항이나, 단일 바이너리/컨테이너 배포와 SQLite/FTS5 네이티브 지원을 만족해야 한다 (Portable 원칙).
- 데이터: SQLite(WAL)+FTS5, Local Object Store, Outbox — `sqlite_mvp_schema.sql` 기반 v1.1 DDL.
- 계약: MCP 2025-11-25, OpenAPI 3.1.1, JSON Schema 2020-12, Problem Details(RFC 9457) — `spec/v1.1/` 파일이 Source of Contract.
- 관측성: OpenTelemetry 호환, stage span 필수(NFR-031).

### 7.2 P0에서 확정할 사항

| 항목 | 결정 방법 |
|---|---|
| 한국어 분석기 (OI-03) | Spike A → ADR-017 |
| Vector adapter (OI-05) | Spike B → ADR-016 |
| Embedding/Reranker 모델 (OI-02) | Spike A/B 병행 벤치마크 |
| Local LLM 프로파일·라이선스 (OI-04) | 후보 2종 평가 + 법무 확인 |
| Portal UI framework (OI-14) | Frontend 리드 제안 → Architecture review |
| Pilot Domain·Source (OI-01) | Discovery 워크숍 |

### 7.3 저장소·CI 게이트

```
/spec            계약 (requirements, tool catalog, schemas)  ← 본 저장소에 존재
/src/<module>    3.1의 모듈 단위
/eval            golden/red-team dataset, 벤치마크 harness
/deploy          portable 번들, 설정 프로파일
/docs            설계·계획·runbook
```

| CI 단계 | 내용 | 차단 기준 |
|---|---|---|
| PR | unit, 계약 스키마 검증(spec diff), lint, secret scan | 실패 시 merge 불가 |
| PR (보안) | S1–S12 leak 매트릭스(구현된 표면), cross-tenant | leak 1건 = 차단 |
| Nightly | 통합, Golden 축소 회귀, 성능 축소 벤치(±20% 회귀 차단), restore smoke | 회귀 시 다음날 최우선 수정 |
| 마일스톤 | Golden 전체, Red-team, 부하(50 동시), DR 훈련 | Exit 판정 입력 |

## 8. 품질·시험 계획 (요약)

시험 상세는 DOC-10을 따른다. 본 계획의 추가 사항:

- **평가 우선 구축**: eval-harness는 기능보다 먼저 만든다 (P0 산출물). 게이트가 없는 상태에서의 기능 진척은 진척으로 세지 않는다.
- 마일스톤별 게이트 분할: M1(lookup·leak·복구) → M2(전체 검색 품질·성능) → M3(관계·영향·UAT) — CR-001 §2.
- LLM Judge는 M2부터 도입하되 사람 표본 30건 이상과의 일치도 확인 후 게이트 판정에 사용한다 (ADM-016 선행 적용).

## 9. 리스크 관리

Risk Register(DOC-12 §3) 중 본 계획 기간의 Top 리스크와 계획 반영:

| Risk | 계획 반영 | 조기 신호(주간 점검) |
|---|---|---|
| RSK-001 검색 정확도 | Spike A를 P0 최우선, M2 게이트 분리 | 벤치마크 중간값 미달 |
| RSK-003 권한 누출 | authz 모듈 M1 선행, leak CI 상주 | leak 테스트 불안정 |
| RSK-012 SQLite 한계 | Spike B에서 임계 측정, adapter 경계 준수 | write contention P95 |
| RSK-011 수집의 SLO 침해 | M1 부하시험에 ingest 동시 부하 포함 | queue depth 경보 |
| RSK-017 사용자 신뢰·채택 | Pilot champion 지정(P0 discovery), UAT 조기 리허설(M2 말) | 근거 카드 사용성 피드백 |
| 일정 리스크(신규) | 범위 조정 우선순위(§5), 마일스톤 버퍼, 최소 구성 대안(§6.1) | 마일스톤 번다운 |

Critical 등급(RSK-003 등)은 발생 시 Release blocker이며 Security owner 승인 없이 수용하지 않는다.

## 10. 산출물 목록

| 시점 | 산출물 |
|---|---|
| P0 종료 | ADR-016/017 확정본, v1.1 DDL, CI+eval-harness, Golden dataset v0, Pilot discovery 보고서, 재기준선된 본 계획서 |
| M1 종료 | 동작하는 Evidence Search(설치 가능 번들), M1 시험 성적서, Runbook 초안 |
| M2 종료 | Hybrid Q&A + MCP Gateway, 품질 게이트 성적서, Context Pack 1.1.0 검증 결과 |
| M3 종료 | MVP 전체 기능, UAT 결과, KPI baseline, 오프라인 배포 번들, 운영 Runbook·Alert 완비 |
| Pilot 종료 | Hypercare 보고서, KPI 측정 결과, P2 상세 계획(Growth 재기준선) |

## 11. 착수 전 승인 필요 사항

1. 본 계획서와 개선 제안(CR-001~004, GAP-1/2)의 승인 — Architecture·Security·Product.
2. 팀 구성(§6.1)과 P0 예산(Spike용 GPU/모델 비용 포함) 확정.
3. Pilot Domain 후보와 discovery 참여자(문서 Owner·검수 전문가) 지정.
4. v1.1 DOCX 문서 재발행 여부 결정 — 본 저장소의 `spec/v1.1` + `docs/improvements`를 실질 기준선으로 운용하고 DOCX는 P0 종료 시 일괄 재발행하는 방안을 권고.
