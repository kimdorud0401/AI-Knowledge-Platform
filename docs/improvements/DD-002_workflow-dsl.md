# DD-002 — Workflow 정의 DSL 상세설계

- 대상: DOC-07 §6 (Workflow Engine)의 정의 구조를 검증 가능한 계약으로 상세화
- 산출물: `spec/v1.1/workflow_definition.schema.json` (JSON Schema 2020-12)
- 상태: Proposed
- 연결 요구사항: WFL-001~016, WFL-017(신규), NFR-015

## 1. 문제

DOC-07 §6.1은 Workflow 정의 예시(JSON)와 step 유형 표를 제공하지만:

- 정의를 검증할 Schema가 없다 — WFL-001의 검증 방법이 "Definition validation"인데 검증 기준이 미정의.
- `${instance.id}` 같은 보간 표현이 예시에 등장하나 **표현 언어의 범위**(무엇을 참조할 수 있고, 어떤 연산이 허용되는가)가 없다. 무제한 표현식은 정의 주입 공격면이 된다.
- 실행 순서 모델(순차? DAG?), step 실패 시 전파 규칙, compensation 실행 순서가 산문으로만 존재한다.
- "정의 변경은 기존 Instance에 소급 적용하지 않는다"는 원칙은 있으나 정의 등록 시점의 정적 검증 목록이 없다.

## 2. 정의 구조

최상위: `workflow_id, version(semver), title, risk, description, inputs_schema, outputs_schema, roles, steps[], timeouts, retention, on_failure` — 전체 형식은 스키마 파일 참조. 핵심 의미 규칙만 아래에 정리한다.

### 2.1 실행 순서 모델: 명시적 DAG

- 각 step은 `depends_on: [step_id]`를 가진다. 생략 시 **직전 step 하나에 의존** (배열 순서 = 기본 순차 실행). 이 규칙으로 단순 Workflow는 depends_on 없이 작성 가능하고, 병렬은 depends_on으로 명시된다.
- 등록 시 DAG 검증: 순환 금지, 존재하지 않는 step 참조 금지, 도달 불가 step 금지.
- `parallel` 유형은 제거한다 — DAG가 병렬을 표현하므로 중복. `map`(동일 step을 컬렉션 원소별 실행)만 유지한다. (DOC-07 §6.2 표의 "parallel/map"을 "map"으로 개정.)

### 2.2 표현 언어 (제한적 보간)

허용 형식: `${<root>.<path>}` — 문자열 내 치환 또는 값 그대로 전달.

| Root | 내용 | 예 |
|---|---|---|
| `inputs` | Instance 시작 입력 (inputs_schema 검증 후) | `${inputs.project_id}` |
| `instance` | `id`, `workflow_id`, `version`, `started_at` | `${instance.id}:create_tasks` |
| `steps.<id>.output` | 완료된 선행 step의 출력 (outputs_schema 준수 값만) | `${steps.collect.output.context_pack_id}` |
| `item` / `item_index` | map step 내부의 현재 원소 | `${item.entity_id}` |
| `roles.<name>` | 해석된 역할 principal 참조 | `${roles.quality_reviewer}` |

**금지**: 함수 호출, 산술·논리 연산, 현재 시각, 난수, 환경 변수, 정의 밖 상태 접근. 조건 분기는 표현식이 아니라 `condition` step의 **구조화 비교**(`{left, op, right}`, op ∈ eq/ne/gt/gte/lt/lte/in/exists)로만 수행한다.
근거: 표현력이 필요한 로직은 tool/agent step으로 내려보내는 것이 통제 모델(Tool Registry·Policy를 통과)과 일치한다. 표현 언어가 강해질수록 Workflow 정의 자체가 감사 불가능한 실행 계층이 된다.

### 2.3 Step 공통 필드

```
{ id, type, title?, depends_on?, when?,            // when: 구조화 조건 — 불충족 시 skipped
  timeout_seconds?, retry?: {max_attempts, backoff_seconds, retryable_errors[]},
  idempotency_key?,                                 // 외부 side effect step은 필수 (정적 검증)
  compensation?: {tool|connector action, arguments},
  on_failure?: "fail" | "continue" | "escalate" }   // 기본 "fail"
```

### 2.4 Step 유형별 의미

| type | 필수 필드 | 의미·제약 |
|---|---|---|
| `tool` | `tool` (Core Tool 이름), `arguments` | Tool Call 상태기계(DOC-06 §8.1)를 그대로 따름. R3+면 Policy·승인 경로 통과 |
| `agent` | `profile`, `objective`, `expected_outputs` | 위임 규칙(DOC-07 §4.2) 적용 — strict subset scope |
| `approval` | `policy` (승인자 결정 정책 ref), `summary_template` | 결과는 approved/rejected/changes_requested/expired. rejected·expired는 on_failure 경로 |
| `connector` | `connector`, `action`, `arguments`, `idempotency_key` | idempotency_key 필수. `read_back: true`면 완료 후 원격 상태 재조회로 검증(DOC-07 §7.3) |
| `condition` | `checks[]` (구조화 비교), `then`, `else?` | then/else는 step id 집합의 활성화 게이트 (DAG의 조건부 가지) |
| `map` | `items` (표현식), `step` (내장 step 정의), `max_concurrency?`, `failure_threshold?` | 원소별 idempotency_key에 `${item_index}` 포함 강제 |
| `wait` | `until`: {event_type, correlation} 또는 {duration_seconds} | durable state 저장, worker 비점유(DOC-07 §6.3) |
| `manual` | `assignee_role`, `form_schema?` | waiting_input 상태로 전이, 입력은 form_schema 검증 |

`compensation`은 step 유형이 아니라 **step의 속성**이다 (v1.0 표의 "compensation" 유형 제거). 근거: 보상은 항상 특정 step의 side effect에 결합되며, 독립 step으로 두면 어떤 효과를 보상하는지의 결합이 느슨해진다.

### 2.5 실패·보상 의미

1. step 실패(재시도 소진) 시 `on_failure`에 따라: `fail` → Instance를 compensating으로 전이, `continue` → 기록 후 진행(비핵심 알림 등), `escalate` → waiting_input으로 사람 개입.
2. **Compensating**: 완료된 step 중 compensation이 정의된 것들을 **완료 역순(LIFO)** 으로 실행한다. skipped·미완료 step은 대상이 아니다.
3. compensation 자체가 실패하면 Instance는 `compensation_failed` 종료 상태가 되고 manual escalation과 감사 이벤트를 생성한다 — 침묵 실패 금지.
4. Instance 상태기계: `created → running → (waiting_approval | waiting_input | waiting_event)* → completed | failed | compensating → compensated | compensation_failed | cancelled`.

### 2.6 등록 시 정적 검증 (Registry Gate)

| # | 검증 | 근거 |
|---|---|---|
| V1 | Schema 적합 + DAG 무결성 (순환·미참조·도달불가) | WFL-001 |
| V2 | `workflow.risk ≥ max(step 유발 risk)` — R4 connector step을 가진 Workflow는 R4 미만으로 선언 불가 | SEC-005 |
| V3 | R4+ 유발 step의 모든 DAG 경로 상류에 approval step 존재 | WFL-005 |
| V4 | 외부 side effect step(connector, R3+ tool)의 idempotency_key 정의 | WFL-013, NFR-027 |
| V5 | 외부 side effect step의 compensation 또는 명시적 `compensation: "manual"` 선언 | WFL-013 |
| V6 | 표현식 문법·참조 유효성 (존재하는 root·선행 step만) | §2.2 |
| V7 | tool step의 tool 존재·인자 스키마 정합 (Tool Registry 대조) | ADM-006 |
| V8 | approval step의 policy ref 유효성, 요청자·승인자 분리 가능성 | WFL-007 |

V1–V8은 workflow 등록 API와 CI(정의 파일 lint) 양쪽에서 동일 코드로 실행한다.

### 2.7 버전·이행

- Instance는 시작 시 `(workflow_id, version, inputs_hash)`를 고정한다 (기존 원칙 유지).
- Semver 규칙: 설명·title 변경 = patch / step 추가·optional 입력 추가 = minor / step 제거·의미 변경·risk 상승·입출력 required 변경 = **major**.
- major 변경 시 구버전은 `deprecated` 상태로 신규 Instance 생성만 차단하고, 실행 중 Instance는 완주 또는 명시적 migration(운영자 승인) 대상.

## 3. 예시 — 시정조치 Workflow (v1.0 예시의 완전판)

```json
{
  "workflow_id": "wf_corrective_action", "version": "1.3.0", "risk": "R4",
  "title": "규정 변경 시정조치",
  "inputs_schema": {"type":"object","required":["rule_entity_id"],
    "properties":{"rule_entity_id":{"type":"string"}}},
  "roles": {"requester": {}, "quality_reviewer": {"policy": "quality_owner"}},
  "steps": [
    {"id":"collect","type":"tool","tool":"knowledge.get_context",
     "arguments":{"topic_entity_id":"${inputs.rule_entity_id}"}},
    {"id":"impact","type":"tool","tool":"graph.analyze_impact",
     "arguments":{"target":{"entity_id":"${inputs.rule_entity_id}"},"relation_depth":4}},
    {"id":"draft","type":"agent","profile":"knowledge-orchestrator",
     "depends_on":["collect","impact"],
     "objective":"영향 프로젝트별 시정조치 계획 초안 작성",
     "expected_outputs":["plan"]},
    {"id":"approve","type":"approval","policy":"quality_owner","depends_on":["draft"],
     "summary_template":"영향 ${steps.impact.output.impacted_count}건에 대한 시정조치 승인"},
    {"id":"create_tasks","type":"map","depends_on":["approve"],
     "items":"${steps.impact.output.impacted_projects}",
     "max_concurrency":3,"failure_threshold":0,
     "step":{"id":"create_task","type":"connector","connector":"ticketing",
       "action":"task.create",
       "arguments":{"project":"${item.project_id}","plan":"${steps.draft.output.plan}"},
       "idempotency_key":"${instance.id}:task:${item_index}",
       "read_back":true,
       "compensation":{"connector":"ticketing","action":"task.cancel",
         "arguments":{"task_id":"${steps.create_tasks.output[item_index].task_id}"}}}}
  ],
  "on_failure":"escalate",
  "timeouts":{"instance_seconds":604800,"default_step_seconds":600},
  "retention":{"instance_days":365}
}
```

## 4. 영향

- DOC-07 §6.1–6.3을 본 설계로 대체·확장, §6.2 표에서 parallel·compensation 유형 정리.
- WFL-001 검증 방법을 "workflow_definition.schema.json 적합 + V1–V8 정적 검증"으로 구체화.
- Growth Epic GRO-02(Workflow plan/simulate)의 simulate는 V1–V8 통과 정의에 대해 DAG를 실제 호출 없이 순회하며 approval·비용·영향 예측을 생성하는 것으로 정의가 명확해진다.
