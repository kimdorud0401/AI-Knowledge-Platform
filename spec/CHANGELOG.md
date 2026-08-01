# 요구사항 기준선 변경 이력

## v1.1 (Proposed) — 2026-07-17

원본: `spec/v1.0/` (PAIKP Document Set v1.0 기계가독 산출물에서 복사, 무변경)
개정본: `spec/v1.1/`

### 요약

| 항목 | v1.0 | v1.1 |
|---|---|---|
| 요구사항 수 | 164 | **182** (+18) |
| Priority | Must 125 / Should 38 / Could 1 | Must 131 / Should 49 / Could 2 |
| 추적표 열 | 10열 | 11열 (`milestone` 추가) |
| MVP 마일스톤 배치 | — | M1: 41 / M2: 43 / M3: 24 (MVP·전이 108건 전수 배치) |
| 신규 스키마 | — | `context_pack.schema.json` 1.1.0, `workflow_definition.schema.json` 1.0.0 |

### 신규 요구사항 (12건)

| ID | 제목 | Pri | Phase/MS | 출처 |
|---|---|---|---|---|
| SRCH-023 | Text Analyzer Adapter | Must | MVP/M2 | CR-002 |
| SRCH-024 | 답변 언어 정책 | Should | MVP/M2 | GAP |
| SRCH-025 | Tool 응답 크기 계약 | Must | MVP/M2 | GAP |
| ING-013 | 초기 대량 적재 모드 | Should | MVP/M1 | GAP |
| EXP-013 | 지식 변경 구독 | Could | Growth | GAP |
| EXP-014 | Zero-result·Gap 라우팅 | Should | MVP/M3 | GAP |
| SEC-017 | 중앙 권한 평가점 | Must | MVP/M1 | CR-003 |
| SEC-018 | Existence-leak 표면 적합성 | Must | MVP/M1 | CR-003 |
| ADM-013 | 평가 Dataset 거버넌스 | Should | Growth | GAP |
| NFR-031 | 검색 단계별 성능 예산 | Must | MVP/M1 | CR-004 |
| WFL-017 | 승인자 경험 | Should | Growth | GAP |
| MCP-017 | Session 동시성·수명 한계 | Should | MVP/M2 | GAP |

### 신규 요구사항 2차 (6건, GAP-ANALYSIS-2)

| ID | 제목 | Pri | Phase/MS | 출처 |
|---|---|---|---|---|
| ING-014 | Source 권한 동기화 | Must | Growth | GAP-2 |
| ING-015 | Connector SPI 적합성 | Should | Growth | GAP-2 |
| NFR-032 | KPI 측정 정의 | Should | MVP/M3 | GAP-2 |
| ADM-014 | Online 표본 품질 평가 | Should | Growth | GAP-2 |
| ADM-015 | 검색 구성 실험 | Should | Growth | GAP-2 |
| ADM-016 | Judge 보정 주기 | Should | Growth | GAP-2 |

신규 항목은 JSON에 `added_in` 필드로 표시된다.

### 개정 요구사항 (4건, `changed_in` 필드로 표시)

| ID | 변경 | 출처 |
|---|---|---|
| SRCH-016 | 언어·표기 유형별 Recall 게이트 개별 충족 요건 추가 | CR-002 |
| SRCH-009 | pushdown 조건의 출처를 중앙 Authorization 모듈로 명시 | CR-003 |
| SRCH-010 | 후검증 API의 출처를 중앙 Authorization 모듈로 명시 | CR-003 |
| NFR-001 | 측정 조건(동시 50 세션, ACL 적용, 캐시 비적중) 명시 | CR-004 |

### milestone 열 규칙

- `M1` Evidence Search Core / `M2` Hybrid RAG & Evidence Q&A / `M3` Connected Knowledge (CR-001 정의).
- Phase가 MVP, MVP→Growth, MVP→Target인 행에만 값이 있고, Growth 이후 행은 공란.
- Phase 열의 의미는 v1.0과 동일하게 유지된다 (하위 호환).

### Tool Catalog v1.1 (`spec/v1.1/mcp_tool_catalog_84.json`)

- **F-01 반영**: `risk_model_notes.R5` 추가 — R5 행위는 Core Tool로 노출하지 않고 승인형 Workflow(WFL-016)로만 수행함을 명문화. Tool 84종·Schema 무변경.
- **F-03 반영**: `memory.checkpoint`(MVP 유일의 approval_mode=policy tool)에 `pkp/mvpPolicyDefault: auto_with_audit` 명시 — 승인 결정 API가 Growth에 도입될 때까지의 기본 정책을 고정.

### 미반영 (후속 결정 필요)

- F-02 (SRCH-007 Rerank 우선순위 재판정)는 P0 Spike B 결과로 결정한다 (CR-004).
- ADR-016~018은 P0 Spike 결과 확정 후 DOC-12에 편입한다.
- DOCX 문서 13종의 v1.1 재발행은 P0 종료 시 일괄 수행을 권고 (DEVELOPMENT_PLAN §11).
