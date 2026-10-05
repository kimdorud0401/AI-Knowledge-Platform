# Portable AI Knowledge Platform (PAIKP)

> 문서를 넣으면 근거가 연결된 기업 지식 시스템이 만들어지고, 검색에서 이해와 실행까지 이어진다.

기업 문서와 시스템 데이터를 연결된 지식(Ontology·Knowledge Graph·Evidence)으로 변환하고, 임직원의 검색·질의응답과 Agent(MCP Client)의 통제된 업무 수행을 하나의 Knowledge Engine 위에서 제공하는 플랫폼. 단일 노드·폐쇄망(Portable)에서 시작해 Enterprise/Federated로 확장한다.

## 설계 기준선 작성 당시 상태

**과거 설계 기준선** — 아래 표는 구현 착수 전 기록이다. 현재 구현과 검증 상태는 [README](README.md)와 [2026-09-25 개선 결과](docs/REMEDIATION_2026_09_25.md)를 따른다.

| 단계 | 상태 |
|---|---|
| 설계 문서셋 v1.0 검토 | ✅ 완료 (`docs/DESIGN_REVIEW.md`) |
| 개선 제안 (CR·DD·갭 분석) | ✅ 작성 완료, 승인 대기 (`docs/improvements/`) |
| 요구사항 기준선 v1.1 (182건) | ✅ 생성 완료 (`spec/v1.1/`) |
| 개발계획서 | ✅ 작성 완료, 착수 승인 대기 (`docs/DEVELOPMENT_PLAN.md`) |
| P0 Foundation 착수 | ⏳ 대기 |

## 문서 지도

```
docs/
├─ DESIGN_REVIEW.md          v1.0 문서셋 기능·설계 검토 보고서 (검증 결과·강점·리스크)
├─ DEVELOPMENT_PLAN.md       개발계획서 — P0~P1 주차별 일정, 조직, CI 게이트, 리스크
└─ improvements/             v1.0 → v1.1 개선 제안
   ├─ README.md              제안 목록·적용 절차
   ├─ CR-001 ~ CR-004        MVP 마일스톤 재구성 / 한국어 검색 / 중앙 권한 모듈 / 성능 예산
   ├─ DD-001, DD-002         Context Pack v1.1 / Workflow DSL 상세설계
   └─ GAP-ANALYSIS(-2)       신규 요구사항 18건 + 정합성 지적

spec/
├─ CHANGELOG.md              기준선 변경 이력
├─ v1.0/                     원본 기준선 (무변경 보존)
└─ v1.1/                     구현 계약 (Source of Contract)
   ├─ requirements_catalog.json / requirements_traceability.csv   182건, milestone 열 포함
   ├─ mcp_tool_catalog_84.json                                    Tool 84종 (F-01/F-03 반영)
   ├─ context_pack.schema.json                                    1.1.0
   └─ workflow_definition.schema.json                             1.0.0
```

원본 설계 문서셋(DOCX 13종, 다이어그램 10종 포함)은 `PAIKP_Document_Set_v1.0.zip`으로 별도 관리된다.

## 핵심 설계 원칙

1. **Search First** — 검색은 Agent 없이 독립 완결 제품이다 (ADR-001)
2. **Evidence First** — 모든 답변·지식은 원본 근거로 역추적된다. 근거가 부족하면 추측 대신 보류한다 (ADR-003)
3. **Governed Action** — Agent는 Gateway의 Policy·Approval·Audit를 우회할 수 없다. 승인은 실행 불변값에 결합된다 (ADR-008/009)
4. **Portable by Default** — SQLite + Local Object Store + Local Model로 단일 노드·폐쇄망 실행, Adapter로 Enterprise 전환 (ADR-002/012)

## 다음 단계

1. 개선 제안·개발계획서 승인 (Architecture·Security·Product)
2. 팀 구성·P0 예산 확정, Pilot Domain 지정
3. P0 착수: 한국어 검색 벤치마크(ADR-017)와 100만 Fragment 성능 Spike(ADR-016)를 최우선 수행
