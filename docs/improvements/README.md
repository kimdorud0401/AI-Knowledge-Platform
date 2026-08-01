# PAIKP 문서셋 v1.0 → v1.1 개선 제안

- 기준선: PAIKP Document Set v1.0 (2026-07-17, Baseline)
- 목적: 구현 착수 전에 요구사항·설계의 완성도를 높인다. 코드 구현은 범위에 포함하지 않는다.
- 형식: 문서셋의 변경관리 규칙(DOC-00 §6)에 따라 **Change Request(CR)** 단위로 작성하고, 기술 선택이 필요한 항목은 CR 내부에 **Proposed ADR 초안**을 포함한다.

## 제안 목록

| ID | 제목 | 유형 | 해소하는 리스크/미결정 | 상태 |
|---|---|---|---|---|
| [CR-001](CR-001_mvp-scope-rephasing.md) | MVP 내부 마일스톤 재구성 (M1–M3) | Roadmap/Requirement 재배치 | MVP 95건 일정 리스크 (검토보고서 §5.1) | Proposed |
| [CR-002](CR-002_korean-search.md) | 한국어 검색 설계 구체화 + Tokenizer Adapter 요구사항 | 설계 상세화 + 신규 요구사항 | OI-03, RSK-001, Recall 게이트 | Proposed (ADR-017 초안 포함) |
| [CR-003](CR-003_authorization-module.md) | 중앙 권한 평가 모듈 + Existence-leak 표면 정의 | 설계 상세화 + 신규 요구사항 | AC-01/02, ACL leak=0 게이트 (§5.4) | Proposed (ADR-018 초안 포함) |
| [CR-004](CR-004_performance-budget.md) | 검색 P95 2초의 단계별 Latency Budget과 검증 설계 | NFR 상세화 + 신규 요구사항 | NFR-001 vs OI-05, RSK-012 (§5.3) | Proposed (ADR-016 초안 포함) |
| [GAP-ANALYSIS](GAP-ANALYSIS.md) | 요구사항 갭 분석과 신규 요구사항 12건 제안 | 신규 요구사항 + 정합성 지적 | 문서셋 커버리지 | Proposed |
| [GAP-ANALYSIS-2](GAP-ANALYSIS-2.md) | 평가 체계·Connector 계약 갭 분석 (신규 6건) | 신규 요구사항 + 설계 스케치 | KPI 측정, Source 권한 동기화, SPI | Proposed |
| [DD-001](DD-001_context-pack-v1.1.md) | Context Pack Schema v1.1 상세설계 | Schema 개정 | ADR-011 계약의 검증 가능성 (스키마: `spec/v1.1/`) | Proposed |
| [DD-002](DD-002_workflow-dsl.md) | Workflow 정의 DSL 상세설계 | 설계 상세화 + Schema 신설 | WFL-001 검증 기준, 표현 언어 통제 | Proposed |

## 적용 절차 (제안)

1. 각 CR을 Architecture·Security·Product 검토 주체가 승인/기각/수정 결정한다.
2. 승인된 CR은 다음을 갱신하여 **v1.1 기준선**으로 재발행한다:
   - `requirements_catalog.json` / `requirements_traceability.csv` — 신규·개정 요구사항 반영
   - 해당 DOCX 문서 (02, 05, 08, 09, 11)
   - DOC-12에 ADR-016~018 추가 (Proposed → Accepted)
3. 신규 요구사항 ID는 기존 영역 Prefix의 다음 Sequence를 사용하며 기존 ID는 재사용하지 않는다 (DOC-02 §3 규칙 준수).

## 요약: v1.1에서 달라지는 것

- MVP가 3개의 릴리스 가능한 마일스톤(M1 Evidence Search Core → M2 Hybrid RAG & Q&A → M3 Connected Knowledge)으로 분해되고, 95개 MVP 요구사항이 마일스톤에 재배치된다.
- 한국어 검색이 "Adapter로 검토한다" 수준에서 **이중 인덱스(형태소+문자 n-gram) 전략, 벤치마크 설계, 언어별 품질 게이트**를 가진 검증 가능한 설계로 격상된다.
- 권한 평가가 retriever별 구현이 아닌 **단일 AuthorizationService**로 규정되고, existence-leak을 막아야 하는 **12개 표면이 명시적 적합성 시험 대상**이 된다.
- 검색 P95 2초가 **단계별 예산(stage budget)** 으로 분해되어 P0 Spike에서 측정·판정 가능해지고, Vector adapter 선택 기준이 ADR 초안으로 정리된다.
- 신규 요구사항 12건(SRCH-023~025, ING-013, EXP-013~014, SEC-017~018, ADM-013, NFR-031, WFL-017, MCP-017)과 문서 정합성 지적 3건이 추가된다.
