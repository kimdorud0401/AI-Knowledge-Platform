# DD-001 — Context Pack Schema v1.1 상세설계

- 대상: `context_pack.schema.json` 1.0.0 → **1.1.0** (`spec/v1.1/context_pack.schema.json`)
- 관련 문서: DOC-05 §6.2–6.3, DOC-06 §7.2.6, DOC-07 §3.1, ADR-011
- 상태: Proposed
- 연결 요구사항: SRCH-018/019 (기존), SRCH-024/025, SEC-017, NFR-023 (v1.1 신규·개정)

## 1. v1.0의 갭

ADR-011은 "Chunk 배열 대신 구조화 계약"을 결정했고 v1.0 스키마가 골격(facts/claims/rules/evidence/actions)을 잡았지만, 계약으로서 검증 가능하지 않은 부분이 남아 있다.

| # | 갭 | 결과 |
|---|---|---|
| G1 | `conflicts`, `knowledge_gaps`, `workflows`, `policy_context`가 `additionalProperties: true` 자유 객체 | 핵심 차별 기능(충돌 보존, gap 안내)이 Schema 검증 불가 — Contract test(T-MCP-012) 무력화 |
| G2 | 잘림(truncation) 표현 부재 — `token_budget.used`만 존재 | Agent가 잘린 목록을 전체로 오인. "rules 3건 중 3건인지, 30건 중 3건인지" 구분 불가 |
| G3 | Statement에 lifecycle 상태 없음 | candidate 지식과 published 지식이 같은 형태로 전달 — "Agent는 후보를 공식 지식으로 취급하지 않는다"(DOC-04 §7) 원칙을 데이터가 지원하지 않음 |
| G4 | Relation에 approved/candidate 구분 없음 | "확정 관계와 추정 관계를 구분한다"(DOC-04 §5.3)가 스키마에 없음 |
| G5 | Pack 자체의 생성 이력 부재 | 평가 재현(NFR-023)·감사 추적에서 어떤 query plan·모델 버전이 이 Pack을 만들었는지 알 수 없음 |
| G6 | ACL 결합 부재 | Pack 재사용 시 다른 principal에게 전달되는 것을 스키마 수준에서 탐지 불가 (Cache 안전성 SRCH-022의 사각) |
| G7 | `allowed/prohibited_actions`가 문자열 배열 | 범위 제한("이 경로 한정")과 판정 근거(policy 버전)를 실을 수 없음 |
| G8 | Evidence에 authority·effective date·superseded·번역 여부 없음 | Rerank feature(DOC-05 §4.2)가 계산한 정보가 Agent에 전달되지 않음. 다국어 인용(SRCH-024) 표현 불가 |
| G9 | `schema_version`이 required 아님 | 버전 협상 불가 |

## 2. v1.1 변경 요약

### 신규 최상위 필드

| 필드 | 목적 | 갭 |
|---|---|---|
| `provenance` (required) | builder version, query_plan_id, trace_id, 구성요소 모델 버전 맵 — 평가 재현·감사 | G5 |
| `acl_fingerprint` (required) | 생성 시점 principal ACL fingerprint (CR-003 §2.3). Gateway는 소비 시점 fingerprint와 불일치하면 Pack 사용을 거부하고 refresh를 유도 | G6 |
| `sections` (required) | 최상위 배열별 `{total_available, included, truncated, truncation_basis, continuation, estimated_tokens}` | G2 |
| `as_of`, `locale` | Temporal 질의 기준·번역 표시 기준 | G8 |
| `freshness` | projection lag·stale source 경고 — "Projection lag 시 freshness warning"(DOC-03 §7.2)의 전달 통로 | — |

### 구조화된 하위 계약 (자유 객체 제거)

- **`conflict`**: `{conflict_id, statement_ids(≥2), status, summary, resolution_hint}` — resolution_hint는 권고일 뿐 확정 판단이 아님을 주석으로 명시 (DOC-04 §6.2의 "원본 Claim 보존" 원칙).
- **`knowledge_gap`**: `{gap_id, question, missing, suggested_owner_entity_ids, suggested_sources}` — EXP-014(Gap 라우팅)와 같은 구조를 공유해 사람·Agent 경험을 일치시킨다.
- **`workflow_ref`**: `{workflow_id, version, title, risk, applicability, resource_uri}` — 전체 정의 대신 참조만. 정의는 workflow.get으로 조회 (token 절약, DD-002와 정합).
- **`action_constraint`**: `{tool_name, scope_limit, reason, policy_ref}` — "참고용 사전 판정, 최종 판정은 실행 시 재평가"를 description으로 계약에 고정.
- **`policy_context`**: `policy_bundle_version` 필수화 + `approval_hints[]` (tool별 예상 승인 모드) — Agent가 승인 필요 여부를 계획 단계에서 예측 가능.

### Statement/Relation/Evidence 강화

- `statement.knowledge_status` (required): candidate/validated/approved/published/deprecated/superseded — G3 해소. `evidence_ids`에 `minItems: 1` 추가 (Evidence 없는 statement 금지 — KNO-006/DOC-04 §5.3과 정합).
- `statement.source_authority`, `attributed_to`(Claim 주체), `conflict_id`(미해결 충돌 역참조), `language`.
- `relation.status` (required): approved/candidate — G4 해소. temporal validity 추가.
- `evidence.document_title`, `source_authority`, `effective_date`, `superseded`, `quote_language`, `translated` — G8 해소.
- statement/relation/evidence 모두 `additionalProperties: false`로 전환 — 계약 위반을 조기 검출 (v1.0은 true여서 오타 필드가 침묵 통과).

## 3. 소비 규칙 (Gateway·Agent 계약)

1. **Fingerprint 검증**: Gateway는 Pack 조회·참조(tool 입력 `context_pack_id`) 시마다 현재 principal의 fingerprint와 비교한다. 불일치 → `RESOURCE_ACCESS_DENIED` + refresh 안내. (Pack을 Agent 간 전달해도 권한 승격이 일어나지 않는 구조적 보장.)
2. **잘림 인지 의무**: Agent instruction(DOC-06 §2.1)에 추가 — "truncated=true인 섹션을 근거로 전체를 단정하지 말고, 필요 시 continuation으로 추가 조회하라."
3. **candidate 취급**: `knowledge_status != approved/published`인 statement는 답변·계획에서 추정으로만 인용한다. Prompt template(answer-with-evidence 등)이 이 필드를 조건 분기에 사용한다.
4. **compact 시 불변 조건**: `agent.compact_context_pack`은 sections의 total_available을 유지한 채 included만 줄인다 — 압축이 "존재 정보"를 지우지 않는다.

## 4. 호환성·이행

- 1.0.0 → 1.1.0은 **breaking** (required 추가, additionalProperties 축소). MVP 시점 소비자가 내부(Answer/Gateway/평가 harness)뿐이므로 coordinated release로 전환하고, 스키마 협상은 `schema_version` const 매칭으로 한다.
- NFR-015(Schema 호환성)에 따라 이후 1.x 변경은 optional 추가만 허용, required·의미 변경은 2.0.0.
- mcp_tool_catalog의 `agent.build_context_pack`/`agent.compact_context_pack` outputSchema 참조를 1.1.0으로 갱신해야 한다 (v1.1 문서셋 재발행 시).

## 5. 남은 결정

- `sections.continuation`의 cursor 형식 (opaque string 권장, TTL은 Pack expires_at 이하) — Gateway 구현 설계에서 확정.
- `source_authority` 어휘(공식 등급 체계)는 Tenant 정책으로 정의 가능하게 할지, 플랫폼 고정 enum으로 할지 — Knowledge Owner 결정 필요 (OI로 등록 권고).
