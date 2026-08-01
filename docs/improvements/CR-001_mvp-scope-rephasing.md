# CR-001 — MVP 내부 마일스톤 재구성 (M1–M3)

- 대상 문서: DOC-11 (로드맵), DOC-02 (SRS Phase 열), requirements_traceability.csv
- 변경 유형: Requirement 재배치 (Scope 축소 아님 — MVP Exit 기준은 유지)
- 상태: Proposed

## 1. 문제

P1 MVP에 전체 요구사항의 58%(95건)와 MCP Tool 57종이 배정되어 있고 목표 기간은 12–16주다. DOC-11 §4.2가 "Ingest → Evidence 모델 → Index/Search → Answer → Portal → MCP → hardening → Pilot" 순서를 제시하지만, 순서일 뿐 **중간 검증 지점(릴리스 가능한 상태)** 이 정의되어 있지 않다. 이 상태에서는:

- 16주차까지 어떤 요구사항도 "Verified" 상태에 도달했다고 선언할 근거가 없다.
- Graph·Wiki·비교질의 같은 후반 기능의 지연이 검색 코어의 Pilot 투입까지 함께 지연시킨다.
- 품질 게이트(Recall, Citation, ACL leak=0)를 마지막에 한꺼번에 통과해야 하는 빅뱅 검증이 된다.

## 2. 제안: 릴리스 가능한 3개 마일스톤

각 마일스톤은 자체 Exit Criteria를 갖고, 통과 시 해당 범위의 요구사항을 Verified로 전환한다. MVP 전체 Exit(DOC-11 §4.4)은 M3 완료와 동일하다.

### M1 — Evidence Search Core (주 1–6)

"문서를 넣으면 권한이 적용된 키워드 검색과 원본 근거 확인이 된다."

| 영역 | 포함 요구사항 |
|---|---|
| Ingestion | ING-001, 003, 004, 005, 006, 008, 010 (파일 업로드·파싱·Chunk·Job 복구) |
| Knowledge | KNO-004 (Entity 식별 — Document/Fragment/Evidence 한정), KNO-015 (Evidence 역추적) |
| Search | SRCH-001(문서·Fragment 한정), 002 (Keyword/FTS), 005 (Metadata filter), 009/010 (ACL 선필터·후검증), 022 (Cache 안전성) |
| Experience | EXP-001 (검색 화면 한정), EXP-002 (근거 카드) |
| Security | SEC-001, 002, 003, 007, 009, 012 + 신규 SEC-017/018 (CR-003) |
| Ops/NFR | NFR-008 (backup), 011 (관측성), 013, 017, 026, 27, NFR-031 (CR-004) |

**Exit**: Pilot 문서 100개 수집·재처리 멱등성 확인. Keyword 검색 Golden lookup 질의 통과. Cross-tenant/ACL leak 자동화 테스트 CI 상시 통과. 백업→복원 smoke 통과.

### M2 — Hybrid RAG & Evidence Q&A (주 5–11, M1과 2주 중첩 가능)

"질문하면 문장별 근거가 달린 답변이 나오고, Agent가 같은 근거를 Context Pack으로 받는다."

| 영역 | 포함 요구사항 |
|---|---|
| Search | SRCH-003 (Vector), 006 (Fusion), 007 (Rerank), 008 (Query 이해), 016 (다국어 — CR-002 설계 적용), 011/012/013 (Evidence Pack·Citation·Abstention), 017, 018/019 (Context Pack), 021 (평가 Pipeline) |
| Knowledge | KNO-001 (Core Ontology 스키마), KNO-007 (지식 유형), KNO-009 (충돌 보존) |
| MCP | MCP-001, 002, 003, 004, 005, 010, 011, 012, 013, 016 + Tool: knowledge.*, document.*, evidence.* (R1/R2 read 계열) |
| Experience | EXP-001 (AI 질문 화면), 답변 상태 표시 (supported/insufficient/conflicting) |
| Model | ADM-004 (Model 관리), NFR-023 (품질 회귀 게이트) |

**Exit**: Golden query에서 Recall@20 ≥ 0.90, Citation coverage/precision ≥ 0.95, Faithfulness ≥ 0.90, Abstention precision ≥ 0.90 (언어별 — CR-002). 표준 MCP Client가 search/ask/context/resource 호출. 검색 P95 stage budget 준수 (CR-004).

### M3 — Connected Knowledge (주 10–16)

"검색이 사람·프로젝트·Process·영향 경로로 확장되고, Wiki/FAQ가 자동 생성된다."

| 영역 | 포함 요구사항 |
|---|---|
| Knowledge | KNO-005 (Entity 해소), 006 (Relation Provenance), 010 (Graph 탐색), 011 (영향 분석), 014 (Constraint) |
| Search | SRCH-004 (Graph 검색), 014 (비교), 015 (관련 지식 확장), 020은 Growth 유지 |
| Experience | EXP-003 (Wiki), 004 (FAQ), 006 (Graph Explorer), 007/008/009 (Project/Person/Process View) |
| MCP | entity.*, graph.*, ontology read, wiki/faq/person/project/process read·draft, workflow.discover/get_status, memory.*, 나머지 MVP 57종 완성 |
| 기타 | ADM-002, 006, 010, BR 계열 최종 확인, 잔여 NFR |

**Exit**: DOC-11 §4.4의 MVP Exit 전체 + UAT-01~08 통과.

## 3. 재배치 원칙

1. **Phase 열은 유지하고 Milestone 열을 추가한다** — traceability.csv에 `milestone` 열(M1/M2/M3)을 추가하며, 기존 Phase 의미(MVP)는 변경하지 않는다. 기준선 호환 유지.
2. Graph 관련 스키마(entity/relation/statement 테이블)는 M1 DDL에 포함하되 기능은 M3에 활성화한다 — "Growth 이후 기능도 MVP Schema에 확장 Hook을 남긴다"(DOC-00 §3.1) 원칙의 MVP 내부 적용.
3. SRCH-007(Rerank)은 Should이므로 M2에서 adapter 계약만 구현하고 실제 모델 투입은 M2 게이트 미달 시에만 활성화한다 (비용 절감).
4. 마일스톤 중첩(M1–M2 2주)은 팀이 2개 workstream 이상일 때만 적용한다.

## 4. 영향

- DOC-11 §4에 M1–M3 절 추가, §4.2 순서를 마일스톤 Exit로 대체.
- requirements_traceability.csv에 milestone 열 추가 (164행 중 MVP 95행에 값 부여).
- 시험 계획(DOC-10): 품질 게이트를 M2/M3 2회로 분할 실행. Golden dataset은 M2 시점에 lookup/semantic 중심 부분집합으로 선행 확보.
- 리스크 완화: RSK-001/002(검색·근거 품질)를 M2에서 조기 검증, RSK-011(수집이 SLO 침해)을 M1 부하시험에서 조기 노출.
