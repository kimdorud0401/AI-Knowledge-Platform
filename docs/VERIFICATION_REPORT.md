# PAIKP v1.1 MVP Verification Report

> 이 문서는 2026-07-19 당시의 검증 기록이다. 아래 성능·커버리지·완료 수치를 현재 변경본의 결과로 해석하지 않는다. 2026-09-23 보완 내역과 남은 한계는 [현재 검수 기록](CODEBASE_REVIEW_2026-09-23.md)을 참고한다.

검증일: 2026-07-19  
기준선: `spec/v1.1` 182개 요구사항 중 개발계획이 상세 구현 대상으로 지정한 P1 M1–M3 108개(M1 41, M2 43, M3 24)  
판정: **MVP Pilot Go**

P2 Growth, P3 Enterprise, P4 Target에 배정된 나머지 74개 요구사항은 `docs/DEVELOPMENT_PLAN.md`의 명시적 후속 범위이며 이 보고서의 완료 주장에 포함하지 않는다.

## 릴리스 게이트

| Gate | 결과 | 재현 명령 |
|---|---:|---|
| TypeScript·계약·통합·ACL·UAT | 27/27 통과 | `npm.cmd run check` |
| UAT-01~08 | 8/8 통과 | `eval/uat.test.ts` |
| Golden query | 60개, Recall@20 1.00 | `npm.cmd run eval` |
| Citation coverage | 1.00 | `npm.cmd run eval` |
| Abstention precision | 1.00 | `npm.cmd run eval` |
| Existence leak | 0건 | `npm.cmd run eval` |
| Golden search P95 | 9.18ms | `npm.cmd run eval` |
| MVP 용량 | Fragment 1,000,000 · Entity 100,000 · Relation 1,000,000 · 동시 Session 50 | `npm.cmd run benchmark:full` |
| 용량 검색/Graph P95 | 45.74ms / Retrieval 예산 700ms | `npm.cmd run benchmark:full` |
| 수집 처리량 | 1,936,230 pages/hour / 목표 10,000 | `npm.cmd run benchmark:ingest` |
| 핵심 Domain coverage | Statements 92.87% · Functions 93.18% · Lines 92.87% | `npm.cmd run coverage` |
| Production build | 통과 | `npm.cmd run build` |
| Dependency audit | 취약점 0건 | `npm.cmd audit --audit-level=high` |
| Offline Bundle | 7개 파일 SHA-256 검증 통과 | `npm.cmd run bundle:verify -- <bundle>` |

수집 처리량은 1,000개의 합성 일반 페이지와 로컬 SSD 환경에서 계산한 단일 노드 수치다. 용량 시험은 200개 질의에 FTS 후보 생성, 로컬 rerank, ACL 후보, 2-hop Graph 조회를 포함한다.

## 성능 결정

초기 100만 Fragment 시험에서 FTS5의 전역 `ORDER BY rank`가 공통 용어의 전체 posting list를 점수화해 P95 893.35ms로 700ms 예산을 넘었다. 후보 생성을 480개 posting window로 제한하고, 그 안에서 BM25와 로컬 cross-feature rerank를 수행하도록 실제 검색 경로와 Spike를 함께 변경했다. 같은 DB·동시성 조건의 최종 P95는 45.74ms다. Coarse ACL은 FTS 단계에 pushdown되고 Document·Project·상태 권한은 행 구체화와 응답 직전에 다시 검증된다.

## 요구사항 감사

아래 표의 `Verified`는 실행 코드와 자동 시험 또는 재현 가능한 운영 Spike가 모두 존재한다는 뜻이다.

| Milestone | 요구사항 | 구현·검증 근거 | 상태 |
|---|---|---|---|
| M1 | ADM-002, BR-007, EXP-001, EXP-002 | Collection policy API, Portable Portal, Docker/Compose, offline bundle | Verified |
| M1 | ING-001, ING-003, ING-004, ING-005, ING-006, ING-008, ING-010, ING-013 | `ingest.ts`, immutable Object Store, malware/archive policy, checkpoint retry, bulk throttle, UAT-02 | Verified |
| M1 | KNO-004, KNO-015 | stable Entity ID·alias·external ID·Evidence, `evidence.trace`, resource URI | Verified |
| M1 | NFR-007, NFR-008, NFR-010, NFR-011, NFR-012, NFR-013, NFR-016, NFR-017, NFR-024, NFR-025, NFR-026, NFR-027, NFR-031 | Transaction/Outbox, verified DB+Object backup, OTLP JSON export, env config, UTC/locale, RFC 9457, idempotency, stage budget | Verified |
| M1 | SEC-001, SEC-002, SEC-003, SEC-007, SEC-009, SEC-012, SEC-017, SEC-018 | OIDC/OAuth bearer validation, RBAC+ABAC+project relation+resource ACL, tenant keys, central authz, policy-versioned hash-chain audit, leak matrix | Verified |
| M1 | SRCH-001, SRCH-002, SRCH-005, SRCH-009, SRCH-010, SRCH-022 | dual FTS, metadata, ACL pushdown/postcheck, fingerprinted cache | Verified |
| M2 | ADM-004, ADM-006, ADM-010, BR-001, BR-003, BR-005 | Model/Tool Registry, versioned REST and MCP, Portal/API shared engine | Verified |
| M2 | KNO-001, KNO-007, KNO-009 | Core Ontology, typed knowledge status, evidence-preserving conflict groups | Verified |
| M2 | MCP-001, MCP-002, MCP-003, MCP-004, MCP-005, MCP-010, MCP-011, MCP-012, MCP-013, MCP-016, MCP-017 | MCP 2025-11-25, 57-profile tool exposure, JSON Schema, resource ACL, Agent Registry, Session/Pack/Tool limits | Verified |
| M2 | NFR-001, NFR-015, NFR-020, NFR-023, NFR-028 | latency gates, schema versions, OpenAPI 3.1.1, 60-query regression, REST/MCP/Codex profile matrix | Verified |
| M2 | SEC-004, SEC-005, SEC-006 | least-visible tools, R0–R5 policy, document-as-untrusted-evidence instruction and red-team | Verified |
| M2 | SRCH-003, SRCH-006, SRCH-007, SRCH-008, SRCH-011, SRCH-012, SRCH-013, SRCH-016, SRCH-017, SRCH-018, SRCH-019, SRCH-021, SRCH-023, SRCH-024, SRCH-025 | local vector, RRF, local reranker adapter, Query Plan, sentence citation, abstention, multilingual evaluation, multi-turn Session, Context Pack 1.1.0 and token/response limits | Verified |
| M3 | BR-002, BR-004, EXP-003, EXP-004, EXP-006, EXP-007, EXP-008, EXP-009, EXP-014 | ingest-to-search/graph/materialization, Wiki/FAQ/Project/Person/Process, gap routing, Portal UAT | Verified |
| M3 | KNO-005, KNO-006, KNO-010, KNO-011, KNO-014 | scored resolution/manual merge, relation provenance, direction/type/depth/time/ACL traversal, impact paths, Ontology constraints | Verified |
| M3 | MCP-006, MCP-008 | evidence-answer/impact/change-plan prompts, MCP Codex client profile | Verified |
| M3 | NFR-004, NFR-006, NFR-019, NFR-032 | full capacity/ingest Spikes, 92.87% core coverage, KPI numerator·denominator·source and live telemetry | Verified |
| M3 | SRCH-004, SRCH-014, SRCH-015, WFL-002 | Graph route, structured evidence comparison, related context, objective/Entity-ranked workflow discovery | Verified |

## UAT 시나리오

1. 정책 질문의 문장별 Citation과 근거 부족 Abstention
2. 안전한 불변 수집, 악성 콘텐츠 차단, 실패 Job checkpoint 재시도
3. Restricted와 nonexistent의 동일 응답 및 reviewer 허용
4. Graph 영향 분석, 방향·시간 제한, Wiki/FAQ/Project/Person/Process View
5. 상충 Claim 보존, Entity 해소, Ontology 위반 검출
6. 다회전 Session, Context Pack, 동시 Tool Call 한계
7. MCP 협상과 Collection·Model·Tool·Agent Registry
8. SQLite+Object 복구 백업, KPI와 OTLP Trace·Metric·Log Export

## 운영 판정

Hash-chain 감사 무결성, Object 포함 백업, 오프라인 Bundle 해시 검증, Stage budget, Golden/UAT/coverage/dependency gate를 CI에 연결했다. Nightly·수동 Capacity job은 100만 Fragment/10만 Entity/100만 Relation과 수집 처리량을 재측정한다.

## 검증 2026-08-01 P2 P3 구현

이 절은 2026-07-19 MVP 보고서 이후의 증분 검증 기록이다. 따라서 머리말의 P2/P3 제외 문구는 당시 MVP 판정 범위를 설명하는 역사적 기준선이며, 아래에 명시한 P2/P3 구현은 이번 릴리스 판정에 추가한다.

이번 릴리스에서 추가한 자동 검증 파일은 다음과 같다.

- `src/web/accessibility.test.ts`: EXP-011·NFR-018 skip link, interactive control의 accessible name, tab semantic과 focus outline 정적 검증
- `src/server/search-acl-performance.test.ts`: NFR-029 검색 경로의 baseline/ACL 조건 30회 P95 및 20% overhead gate 검증

릴리스 gate는 기존 기준선 110개 테스트에 접근성 3개와 ACL 성능 1개를 더한 전체 `npm.cmd run check`가 모두 green이고 `npm.cmd run build`가 통과하는 것이다. 2026-08-01 루트 릴리스 검증 결과는 **22개 test file, 114/114 테스트 통과**이며, 이어 실행한 production build도 **통과**했다.
