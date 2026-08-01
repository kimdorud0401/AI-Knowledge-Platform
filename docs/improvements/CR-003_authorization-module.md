# CR-003 — 중앙 권한 평가 모듈과 Existence-leak 표면 정의

- 대상 문서: DOC-08 §4 (Authorization·ACL), DOC-05 §8.1, DOC-02 §4.8
- 변경 유형: 설계 상세화 + 신규 요구사항 2건 + Proposed ADR
- 상태: Proposed
- 해소: AC-01/02 (권한 정보·존재 누출), Security Release Blocker "ACL leak 한 건이라도 발견 시 차단", RSK-003

## 1. 문제

현행 설계는 권한 원칙(Effective scope 교집합 공식, 선필터+후검증, existence leak 방지)을 올바르게 선언하지만 **구현 구조를 지정하지 않는다**. 이대로 구현하면:

- Keyword/Vector/Graph/Metadata retriever가 각자 ACL 필터를 구현하게 된다. 4곳의 구현이 미묘하게 다르면 그 차이가 곧 leak이다.
- "결과 count와 autocomplete도 권한 적용"(DOC-05 §8.1) 같은 문장은 있으나, **어떤 표면들이 leak 검사 대상인지 열거된 목록이 없다**. 시험 계획(DOC-10)이 "unauthorized ... leak"을 blocker로 선언해도 검사 대상이 열거되지 않으면 coverage를 주장할 수 없다.
- Cache key에 넣을 "principal_acl_fingerprint"(DOC-05 §8.2)의 정의(무엇의 해시인지, 언제 무효화되는지)가 없다.

## 2. 제안 설계

### 2.1 단일 AuthorizationService

권한 평가를 하나의 모듈로 집중하고, 나머지 컴포넌트는 이 모듈의 산출물만 소비한다.

```
AuthorizationService.resolveScope(token, session) → EffectiveScope
  EffectiveScope = {
    tenant_id,
    principal_id, agent_profile_id,
    pushdown:  { collection_ids[], security_label_max, project_ids[], status[] },  // 선필터용
    acl_fingerprint,        // 아래 §2.3
    evaluated_at, policy_versions[]
  }

AuthorizationService.canRead(scope, resource_ref) → allow | deny          // 후검증용, 배치 평가 지원
AuthorizationService.filterVisible(scope, resource_refs[]) → visible[]   // 결과 목록·count·graph 노드용
```

**규칙**:

1. Retriever는 ACL 로직을 갖지 않는다 — `pushdown` 조건을 쿼리에 그대로 삽입할 뿐이다. pushdown은 **과대허용(superset)이어도 되지만 과소차단이어서는 안 된다**. 최종 판정은 항상 `canRead`/`filterVisible` 후검증이 담당한다 (2단계 의미를 명문화).
2. `canRead`가 판정 불능(정책 조회 실패, 스토어 오류)이면 **deny (fail-closed)**.
3. 모든 응답 표면(§2.2)은 `filterVisible`을 통과한 집합만으로 개수·목록·그래프 형태를 계산한다 — 필터 전 개수를 먼저 계산하고 항목만 지우는 구현을 금지한다.
4. Deny와 Not-found는 사용자 응답에서 구분 불가해야 한다 (DOC-08 §4.4 유지). 실제 사유는 Audit에만 기록한다.

### 2.2 Existence-leak 표면 목록 (정규 목록)

아래 12개 표면이 leak 적합성 시험의 전수 대상이다. 새 표면을 추가하는 PR은 이 목록 갱신을 요구한다 (architecture fitness function으로 CI 검사).

| # | 표면 | leak 경로 예 |
|---|---|---|
| S1 | 검색 결과 목록 | 비허용 문서가 제목·snippet으로 노출 |
| S2 | 결과 개수·페이지네이션 total | 필터 전 count로 존재 추론 |
| S3 | 자동완성·질의 제안 | 비공개 Entity명이 제안에 등장 |
| S4 | Graph 노드·edge·경로 | 비허용 Entity가 이웃 노드로 렌더링, 경로 hop에 포함 |
| S5 | 영향 분석 결과 | impacted set에 비허용 리소스 포함 |
| S6 | Answer 본문·Citation | 비허용 Evidence 내용이 답변 문장에 합성 |
| S7 | Related knowledge 패널 | 관련 문서/사람/프로젝트 추천에 노출 |
| S8 | Resource read (pkp:// URI) | URI 추측으로 본문 접근, 오류 메시지 차등으로 존재 확인 |
| S9 | Wiki/FAQ/Materialized Page | 더 제한적인 Source에서 파생된 Page가 넓게 공개 |
| S10 | Context Pack | Agent에 전달되는 facts/evidence에 비허용 항목 포함 |
| S11 | Timeline·최근 변경 | 비허용 문서의 변경 이벤트 노출 |
| S12 | 오류·경고 메시지 | "권한 없음" vs "없음" 구분, warning에 비허용 리소스 언급 |

시험 데이터(DOC-10 §2.2)의 "비공개 Entity 존재" 케이스를 12개 표면 각각에 대해 실행하는 **S1–S12 × principal 조합 매트릭스**를 T-SEC 계열 시험으로 정의한다.

### 2.3 ACL Fingerprint 정의

```
acl_fingerprint = hash(
  tenant_id, principal_id,
  sorted(roles), sorted(group_ids), sorted(project_memberships),
  security_clearance, agent_profile_id + version,
  session_scope_hash, policy_bundle_version
)
```

- Cache(DOC-05 §8.2)와 tools/list 결정성(DOC-06 §2.2)이 이 값을 사용한다.
- 구성 요소 중 하나라도 변하면 fingerprint가 변해 관련 캐시가 자연 무효화된다. 그룹 탈퇴·권한 회수는 **토큰 수명과 무관하게** 다음 평가부터 반영되어야 하므로, fingerprint 구성 요소는 토큰 claim이 아닌 저장소의 현재 상태에서 읽는다 (평가 결과 자체는 짧은 TTL로 캐시 가능, 기본 60초 제안).

## 3. 요구사항 변경

### 신규: SEC-017 (Must, MVP/M1)

> **중앙 권한 평가점** — 검색·답변·Graph·Resource·Context Pack을 포함한 모든 지식 접근 경로는 단일 Authorization 모듈의 scope 산출(pushdown)과 후검증(canRead/filterVisible)을 사용해야 하며, 개별 컴포넌트가 독자적 ACL 판정 로직을 구현해서는 안 된다. 판정 불능 시 fail-closed여야 한다.
> Component: Security & Governance / 검증: 의존성 분석 + fault injection / Test: T-SEC-017

### 신규: SEC-018 (Must, MVP/M1)

> **Existence-leak 표면 적합성** — 시스템은 비인가 리소스의 존재를 추론 가능한 응답 표면의 정규 목록(S1–S12)을 유지하고, 각 표면에 대한 principal 조합 누출 시험을 CI에서 상시 수행해야 한다. 새 응답 표면 추가 시 목록과 시험을 갱신해야 한다.
> Component: Security & Governance / 검증: 표면 매트릭스 시험 / Test: T-SEC-018

### 개정 (경미)

- SRCH-009/010: "AuthorizationService의 pushdown/후검증을 사용한다"로 구현 주체를 명시 (의미 변화 없음 — Minor).
- DOC-03 §8.2 Fitness Function에 "ACL 판정 로직의 단일 모듈 외 존재 금지 (static dependency scan)" 추가.

## 4. Proposed ADR-018 — 권한 평가의 단일 모듈 집중

| 항목 | 내용 |
|---|---|
| 상태 | **Proposed** |
| 결정 | RBAC/ABAC/ReBAC/Resource ACL/Scope 교집합 평가를 AuthorizationService 하나에 집중하고, retriever·answer·portal·gateway는 pushdown 조건과 후검증 API만 소비한다. |
| 근거 | leak=0은 구현 일관성 문제다. 판정 로직이 N곳에 있으면 시험이 N배가 아니라 판정 차이 조합만큼 늘어난다. 단일 모듈은 fingerprint·캐시 무효화·fail-closed 의미를 한 곳에서 보장한다. |
| 대안 | (a) retriever별 구현 — 성능상 유리할 수 있으나 일관성 리스크가 게이트(leak=0)와 충돌 (b) 외부 정책엔진(OPA 등) 전면 도입 — MVP Portable 원칙과 운영 복잡도 부담, Enterprise(OI-07)에서 재검토 |
| 결과 | 후검증 일괄 평가(batch) 설계가 성능 핵심이 됨 — CR-004의 stage budget에 ACL recheck 50ms 반영. Enterprise에서 policy-as-code 엔진 도입 시 이 모듈이 어댑터 지점이 된다. |
| 재검토 Trigger | Enterprise policy engine 선택(OI-07), Federation의 노드별 평가 통합(P4) |

## 5. 영향

- DOC-08 §4에 §2.1–2.3 추가, DOC-05 §8.1은 참조로 축약.
- DOC-10 §6.1 Security Blocker의 "leak" 판정 기준을 S1–S12 매트릭스로 구체화.
- sqlite_mvp_schema.sql: resource_acl 평가에 필요한 조회 인덱스와 principal_relation 구조 검토 (스키마 변경 여부는 구현 설계에서 확정).
- CR-001의 M1에 SEC-017/018을 포함 (leak 테스트를 첫 마일스톤부터 CI 상주).
