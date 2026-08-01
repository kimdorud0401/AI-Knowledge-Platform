# 갭 분석 2 — 평가 체계와 Connector 계약

- 대상: DOC-10 (시험·품질), DOC-01 §8 (KPI), Connector 관련 절 (DOC-03 §3, DOC-06 §7.2.10, DOC-07 §6, DOC-08 §6.4, DOC-09 §6.3)
- 상태: Proposed
- 신규 요구사항 6건 제안 (spec v1.1 카탈로그에 반영: 총 176 → 182건)

## Part A — 평가 체계

### A.1 발견된 갭

**A-G1. North-star KPI의 측정 방법이 정의되지 않았다.**
DOC-01 §8.1은 Verified Knowledge Task Success ≥ 70%, Time to Evidence 60% 감소 같은 KPI를 선언하지만, 어느 문서도 이 지표들의 **산식과 계측 원천**을 정의하지 않는다. 예: "Task Success"의 분모(시도의 정의), 분자(성공 판정 — citation 클릭? 명시 피드백? 재질의 부재?)가 없다. Pilot Go/No-Go(DOC-11 §10)가 UAT와 "가치 기준"을 요구하므로, 측정 불가능한 KPI는 게이트 분쟁의 원인이 된다.

**A-G2. Online 품질 평가가 수동 피드백에만 의존한다.**
Offline Golden 회귀(NFR-023)는 견고하지만, 운영 중 품질은 사용자 피드백(EXP-010, Growth)과 대시보드 간접 지표(no-answer율 등)뿐이다. 피드백은 심하게 편향된 표본이다(불만족 사용자 위주). **운영 답변의 무작위 표본을 지속 평가**하는 장치(사람 검토 큐 또는 보정된 Judge, 권한·개인정보 통제 하에)가 없으면 품질 저하를 Golden set이 커버하지 않는 질의 유형에서 늦게 발견한다.

**A-G3. 검색 구성 변경의 실험 체계가 없다.**
DOC-09 §4.1이 Search 설정 변경 방법으로 "versioned profile + A/B/evaluation"을 언급하지만 A/B 실험을 요구사항·설계로 정의한 곳이 없다. Retriever 가중치·rerank·chunk 정책 튜닝(DOC-05 §9)은 offline 지표와 online 행동이 괴리되는 대표 영역이므로, 실험 단위(tenant 내 트래픽 분할), 최소 실험 기간, 가드레일 지표(ACL·latency는 실험 대상 제외)가 필요하다.

**A-G4. LLM Judge 보정의 주기가 없다.**
DOC-10 §4.3이 "사람 샘플과 일치도를 calibration한다"는 원칙을 세웠지만 1회성인지 지속인지 불명확하다. Judge 모델·rubric·평가 대상 분포가 바뀔 때마다 재보정하지 않으면 게이트 수치의 의미가 조용히 표류한다(metric drift).

### A.2 평가 아키텍처 보강 (설계 스케치)

```
                    ┌─ Offline: Golden/Red-team 회귀 (기존, NFR-023)
Evaluation Harness ─┼─ Online:  운영 표본 큐 → 익명화 → Judge/사람 검토 → 주간 품질 리포트 (신규 ADM-014)
                    ├─ Experiment: 구성 A/B → 가드레일 감시 → 승격/롤백 (신규 ADM-015...아래 ADM-016)
                    └─ Calibration: Judge ↔ 사람 일치도 주기 측정 → rubric/모델 갱신 (신규 ADM-017→ADM-016)
계측 원천: Trace(질의→citation 클릭→재질의→피드백) + KPI 산식 정의서 (신규 NFR-032)
```

- Online 표본 평가와 실험은 **동일한 Judge·rubric 버전**을 쓰고 결과에 모든 구성 버전을 기록한다 (DOC-10 §1.1 원칙 재사용).
- 표본 추출은 tenant·질의 유형 층화 추출로 하고, Restricted 등급 콘텐츠가 포함된 답변은 표본에서 제외하거나 해당 권한을 가진 검토자에게만 배정한다 (NFR-025 정합).

### A.3 신규 요구사항 (평가)

| ID | 제목 | Pri/Phase | 요지 |
|---|---|---|---|
| NFR-032 | KPI 측정 정의 | Should / MVP(M3) | North-star·핵심 KPI는 산식, 분모·분자 이벤트, 계측 원천(Trace/Feedback)을 정의한 측정 명세를 갖고 대시보드로 산출되어야 한다 |
| ADM-014 | Online 표본 품질 평가 | Should / Growth | 운영 질의·답변의 층화 무작위 표본을 개인정보·권한 통제 하에 지속 평가하고 offline 지표와의 괴리를 보고해야 한다 |
| ADM-015 | 검색 구성 실험 | Should / Growth | 검색·답변 구성 변경을 tenant 내 트래픽 분할 실험으로 검증할 수 있어야 하며, ACL·latency 가드레일 위반 시 자동 중단해야 한다 |
| ADM-016 | Judge 보정 주기 | Should / Growth | LLM Judge는 rubric·모델 버전별로 사람 평가와의 일치도를 주기적으로 재측정하고, 일치도 미달 시 해당 Judge를 게이트 판정에서 제외해야 한다 |

## Part B — Connector 계약

### B.1 발견된 갭

**B-G1. Source 권한의 수집·매핑 요구사항이 없다. (가장 중요)**
플랫폼의 ACL 체계(SEC-002, Resource ACL)는 정밀하지만, **그 ACL이 어디서 오는가**에 대한 요구사항이 없다. 실제 기업 Source(SharePoint, Confluence, Git, DMS)는 자체 권한 모델을 갖고 있고, Pilot 준비(DOC-10 §8.1)가 "ACL mapping 검증"을 언급할 뿐이다. 다음이 미정의다:

- Connector가 Source 권한(사용자·그룹·항목 단위)을 콘텐츠와 함께 수집하는가
- Source 계정 ↔ IdP principal 매핑 규칙 (미매핑 계정의 기본 처리 = deny)
- **권한 변경의 전파** — 문서 삭제 전파(ING-012)의 권한 판, 즉 Source에서 권한이 회수되면 플랫폼 검색에서도 회수되어야 하는 지연 목표
- 매핑 불능·권한 drift의 탐지와 경보

이 갭은 ACL leak=0 게이트(DOC-10 §6.1)와 직결된다: Source 권한이 잘못 매핑되면 플랫폼 ACL이 완벽해도 leak이다.

**B-G2. Connector SPI가 단일 계약으로 정의되지 않았다.**
Connector의 조각들이 5개 문서에 분산되어 있다 — adapter 목록(DOC-03), 관리 API(DOC-06), workflow step(DOC-07), 보안 규칙(DOC-08 §6.4), 비용 통제(DOC-09). 그러나 Connector 개발자가 구현해야 할 **SPI(capability 선언, cursor 의미, delta 프로토콜, 오류 분류, 재시도 계약)** 명세가 없다. Enterprise Epic ENT-05가 "connector catalog"를 목표로 하므로, SPI 없이는 커넥터마다 계약이 재발명된다.

**B-G3. 적합성 검증 수단이 없다.**
CI 환경에 "connector emulator"(DOC-10 §2.1)가 등장하지만, 신규 Connector가 계약(멱등성, cursor 재개, 권한 수집, 부분 실패)을 지키는지 검증하는 적합성 키트 요구사항이 없다.

### B.2 Connector SPI 개요 (설계 스케치)

```
ConnectorDescriptor {
  connector_type, version,
  capabilities: { read, delta_sync, webhook, action, permission_sync, identity_resolution },
  cursor_semantics: "opaque, 단조 진행, 재개 시 중복 허용(at-least-once) — 소비측 멱등 처리 전제",
  rate_profile: { requests_per_window, concurrency },
  credential_requirements: [ {scope, rotation_supported} ],   // reference-only (DOC-09 §4.2)
  error_taxonomy: AUTH_EXPIRED | RATE_LIMITED | NOT_FOUND | CONFLICT | TRANSIENT | PERMANENT
}
읽기 계약:  list_changes(cursor) → {items[], next_cursor, permissions?[]}
권한 계약:  list_permissions(scope) → {principal_mappings[], item_acls[]}   // capability 선언 시
Action 계약: execute(action, args, idempotency_key) → {remote_id, status} + read_back(remote_id)
```

- 오류 분류는 Gateway 오류 코드(DOC-06 §8.4)로의 표준 매핑을 포함한다 (CONNECTOR_FAILURE 하위 분류).
- `permission_sync` capability가 없는 Source는 Collection 단위 수동 ACL 지정만 허용하고, 그 사실을 Collection 메타데이터에 표시한다 (감사 가능).

### B.3 신규 요구사항 (Connector)

| ID | 제목 | Pri/Phase | 요지 |
|---|---|---|---|
| ING-014 | Source 권한 동기화 | Must / Growth | Connector는 Source 권한을 수집하여 매핑 규칙으로 플랫폼 principal·ACL에 반영해야 하며, 미매핑 계정은 deny로 처리하고 권한 변경을 정의된 지연 내 전파하며 매핑 불능·drift를 탐지·경보해야 한다 |
| ING-015 | Connector SPI 적합성 | Should / Growth | Connector는 capability 선언, cursor, 멱등성, 오류 분류를 포함한 표준 SPI를 구현하고, 재개·중복·부분 실패·권한 수집 시나리오의 적합성 키트를 통과해야 한다 |

## Part C — 반영

- 신규 6건(NFR-032, ADM-014/015/016, ING-014/015)을 spec/v1.1 카탈로그에 추가 — 총 **182건** (Must 131 / Should 49 / Could 2).
- ING-014는 ACL leak 게이트와의 관계를 고려해 Growth 진입 전(Connector framework Epic GRO-06)의 선행 요구사항으로 배치. Enterprise connector catalog(ENT-05)는 ING-015 SPI를 전제로 한다.
- DOC-05 §9, DOC-10 §4에 A.2 평가 아키텍처를, DOC-06/08에 B.2 SPI 개요를 v1.1 재발행 시 편입 권고.
