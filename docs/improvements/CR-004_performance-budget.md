# CR-004 — 검색 P95 2초의 단계별 Latency Budget과 검증 설계

- 대상 문서: DOC-02 (NFR-001), DOC-05 §2 (Query Pipeline), DOC-09 §5.2, DOC-12 §4 (OI-05)
- 변경 유형: NFR 상세화 + 신규 요구사항 1건 + Proposed ADR
- 상태: Proposed
- 해소: NFR-001 달성 가능성 (검토보고서 §5.3), OI-05 (vector adapter), RSK-012

## 1. 문제

NFR-001은 "100만 Fragment 기준 P95 검색 2초, 답변 첫 Token 5초"를 목표로 하지만:

- 2초가 10단계 Query Pipeline(DOC-05 §2)의 **어느 구간에 어떻게 배분되는지** 정의가 없다. 전체가 미달했을 때 어느 단계가 원인인지 판정할 계약이 없다는 뜻이다.
- Query 이해(SRCH-008 intent/entity)와 Rerank(SRCH-007)에 LLM을 쓰면 이 두 단계만으로 2초를 소진할 수 있다. **hot path에서 LLM 사용 여부**가 성능 설계의 최대 결정인데 미명시 상태다.
- Vector 검색은 adapter 미결정(OI-05)이며, sqlite-vec은 사전 필터(tenant/ACL/collection)와 결합 시 brute-force로 퇴화하는 조건이 있어 100만 규모에서 측정 없이는 예산 배정이 불가능하다.

## 2. 제안 설계

### 2.1 Stage Latency Budget (P95, 100만 Fragment, 동시 50 세션)

| Pipeline 단계 (DOC-05 §2) | Budget | 설계 제약 |
|---|---|---|
| 1 Authenticate/Scope | 40ms | AuthorizationService 평가 캐시(TTL 60s, CR-003) 적중 시 5ms |
| 2 Normalize + 3 Intent/Entity | 160ms | **hot path에서 LLM 금지** — 규칙·사전(alias)·경량 분류기만 사용. LLM 기반 정밀 해석은 답변 단계(비동기) 또는 진단 모드로 한정 |
| 4 Query Plan | 20ms | 정적 plan template + intent별 가중치 조회 |
| 5 Retrieve (병렬) | 700ms | Keyword/Vector/Graph/Metadata 병렬의 max. 개별 retriever timeout 600ms, 미응답 retriever는 부분 결과로 진행(DOC-03 §7.2 정책 준용) |
| 6 Fusion + Rerank | 500ms | RRF ≤ 20ms. Cross-encoder rerank는 top-50 한정·CPU 예산 측정 후 활성화. 미달 시 rerank 생략 경로가 기본 |
| 7 ACL Recheck | 80ms | filterVisible 배치 평가 (CR-003), 후보 ≤ 200건 |
| 8 Evidence Pack | 200ms | 중복 제거·diversity 선택. 원문 로드는 quote 범위만 |
| 9 이후 (Answer 생성) | — | 검색 SLO(2s) 밖. TTFT 5s는 별도 SLI로 기존 유지 |
| 여유(오버헤드·직렬화) | 300ms | |
| **합계** | **2,000ms** | |

- 각 단계는 Trace span으로 계측되며(NFR-011), stage budget 초과는 SLO 위반 이전의 **선행 경보**로 사용한다 (DOC-09 §5.3 Alert에 추가).
- 동시성 조건: 부하 50 동시 세션에서의 P95다. 단일 질의 최적이 아니라 SQLite WAL 단일 writer 규율(DOC-09 §2.4)과 worker 격리(NFR-021)가 전제.

### 2.2 P0 성능 Spike 설계 (FND-04 확장)

| 항목 | 내용 |
|---|---|
| Corpus | 합성 생성기: 문서 5만 건 → Fragment 100만, 실측 분포(문단 길이, 언어 비율)를 Pilot 샘플에서 추출해 재현 |
| 측정 | 단계별 P50/P95/P99를 부하 10/25/50 동시 세션에서 측정. ACL fingerprint 다양성(권한 조합 20종 이상) 포함 — 캐시 적중 왜곡 방지 |
| Vector 비교 | (a) sqlite-vec (b) embedded HNSW 라이브러리 (c) brute-force+SIMD 대조군. **필터 결합**(tenant+collection+status) 조건 필수 |
| 판정 | §2.1 예산 충족 여부 → ADR-016 확정. Retrieve 단계 미달 시: embedding 차원 축소, 후보 수 조정, adapter 교체 순으로 재측정 |
| 산출물 | 재현 가능한 벤치마크 harness (CI에서 축소 규모로 회귀 실행 — NFR-023의 성능판) |

### 2.3 성능 회귀 방지

- 벤치마크 harness의 축소판(Fragment 10만)을 nightly CI에 편입하고, stage budget 대비 ±20% 회귀 시 실패로 처리한다.
- Model·index·analyzer 버전 변경 시 품질 회귀(NFR-023)와 함께 성능 회귀도 게이트로 묶는다.

## 3. 요구사항 변경

### 신규: NFR-031 (Must, MVP/M1)

> **검색 단계별 성능 예산** — 검색 Pipeline의 각 단계는 합계가 NFR-001을 충족하는 명시적 P95 예산을 갖고 Trace로 계측되어야 하며, 예산 초과는 단계 단위로 진단·경보 가능해야 한다. 질의 이해와 재정렬의 hot path에는 원격 LLM 호출을 포함하지 않아야 한다.
> Component: Search & Answer + Platform / 검증: 부하시험 + Trace 검사 / Test: T-NFR-031

### 개정: NFR-001 (경미)

측정 조건을 명시: "P95 검색 2초"에 **동시 50 세션 부하, ACL 적용, 캐시 비적중 질의 기준**임을 추가. (현행 문구는 측정 조건이 없어 검증 방법이 모호 — Minor 변경.)

## 4. Proposed ADR-016 — MVP Vector Adapter 선택 기준

| 항목 | 내용 |
|---|---|
| 상태 | **Proposed** (P0 Spike 결과로 Accept) |
| 결정(안) | 기본 후보는 sqlite-vec(단일 파일·트랜잭션 일관성·Portable 부합). 단, §2.1 Retrieve 예산을 필터 결합 조건에서 충족하지 못하면 embedded ANN 라이브러리를 VectorIndex adapter 뒤에 배치하고 SQLite는 메타데이터·후검증만 담당한다. |
| 근거 | Adapter 계약(DOC-03 §8.1)이 이미 있으므로 선택을 데이터로 판정할 수 있다. 결정 기준을 먼저 고정하는 것이 이 ADR의 목적: ① 필터 결합 P95 ② 재색인 시간(모델 교체 시) ③ 폐쇄망 번들 가능 라이선스 ④ 저장량. |
| 대안 | 외부 vector service 조기 도입 — Portable 원칙 위반, Enterprise 전환 Trigger(DOC-03 §7.3)로 유보 |
| 재검토 Trigger | Fragment 규모가 MVP 목표(100만)를 넘는 고객 요구, 필터 조건 다양화로 인한 성능 퇴화 |

## 5. 영향

- DOC-05 §2 표에 Budget 열 추가, "Intent/Entity 단계 LLM 금지" 제약 명시.
- DOC-09 §5.2 SLI 표에 stage budget 파생 지표 추가, §5.3 Alert에 stage 초과 경보 추가.
- DOC-11 FND-04에 §2.2 Spike 정의 편입. OI-05를 "ADR-016 Proposed, P0 Spike로 확정"으로 갱신.
- CR-002와 결합: 벤치마크 corpus·harness를 한국어 검색 벤치마크와 공유한다 (이중 측정 방지).
