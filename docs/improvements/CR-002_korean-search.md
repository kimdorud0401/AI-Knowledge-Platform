# CR-002 — 한국어 검색 설계 구체화와 Tokenizer Adapter 요구사항

- 대상 문서: DOC-05 §3.1 (Keyword Index), DOC-02 §4.4 (SRCH-016), DOC-12 §4 (OI-03)
- 변경 유형: 설계 상세화 + 신규 요구사항 1건 + 요구사항 개정 1건 + Proposed ADR
- 상태: Proposed
- 해소: OI-03 (한국어 tokenizer 선택), RSK-001 (검색 정확도), Recall@20 ≥ 0.90 게이트

## 1. 문제

DOC-05 §3.1은 "한국어 형태소 분석기 적용 가능성을 Adapter로 두고 MVP는 Unicode/character-friendly tokenizer와 n-gram 보조를 평가한다"로 끝난다. 그러나:

- SRCH-016(한·영·혼합 질의)은 **MVP Must**이고 Recall@20 ≥ 0.90은 Release Gate다. "평가한다"는 설계가 아니라 미결정의 연기다.
- SQLite FTS5의 `unicode61` tokenizer는 공백 기준 분리라 한국어의 조사·어미 변화("보존기간은" vs "보존 기간")와 복합명사 분해("개인정보보호규정" → 개인정보/보호/규정)를 처리하지 못한다. 이 상태로는 lookup 계열 Recall이 게이트에 크게 미달할 가능성이 높다.
- 혼합 표기(한글 용어 + 영문 약어 + 규정 번호 "Rev.5")가 기업 문서의 지배적 패턴인데 단일 tokenizer로는 세 유형을 동시에 만족할 수 없다.

## 2. 제안 설계

### 2.1 이중 인덱스 + 필드 분리 전략

하나의 tokenizer를 고르는 문제가 아니라 **질의 유형별 최적 경로를 병렬로 두고 RRF로 융합**하는 문제로 재정의한다. 기존 Hybrid Fusion 구조(DOC-05 §4.1)를 그대로 재사용하므로 신규 아키텍처 요소가 없다.

| 인덱스 | Tokenizer | 담당 질의 유형 |
|---|---|---|
| `fragment_fts_morph` | 형태소 분석기 (Adapter, 기본 후보: Kiwi 또는 mecab-ko 계열) | 일반 한국어 prose, 복합명사, 조사 변형 |
| `fragment_fts_ngram` | 문자 2–3gram (FTS5 trigram 또는 custom) | 형태소 분석 실패 보완, 오탈자, 미등록어(신조어·제품명) |
| `identifier_index` | 정규화 exact-match 필드 (rule ID, 프로젝트 코드, 약어, 별칭) | "Rev.5", "PRJ-2026-001", 영문 약어 — Vector보다 높은 precision 경로(기존 §3.1 원칙 유지) |

- 형태소 인덱스가 1순위 후보 생성원이고, n-gram은 형태소 결과가 빈약할 때(후보 수 임계 미달) 가중치를 높이는 fallback으로 동작한다.
- Entity alias 테이블(KNO-004)을 질의 정규화 단계에서 참조하여 한↔영 용어 교차("개인정보" ↔ "PII")를 질의 확장으로 처리한다. 이는 Vector 검색의 다국어 부담도 낮춘다.

### 2.2 Tokenizer Adapter 계약

```
interface TextAnalyzer {
  analyzerId(): string            // 예: "kiwi-0.x", "ngram-23"
  version(): string               // 인덱스 record에 저장 — 재색인 판정 기준
  capabilities(): {lang: string[], offsets: boolean, compound_decomposition: boolean}
  analyze(text, locale): Token[]  // token, byte offset, position
}
```

- Vector 인덱스가 `model_id + dimensions`를 record에 저장하듯(DOC-05 §3.2), FTS 인덱스도 `analyzer_id + version`을 저장한다. 분석기 교체 시 병렬 재구축 후 alias switch — Vector rebuild와 동일 절차를 재사용한다.
- 폐쇄망 제약(BR-007): 분석기는 오프라인 번들에 포함 가능한 라이선스여야 한다 (선택 기준에 라이선스 항목 포함).

### 2.3 P0 벤치마크 설계 (FND-04/05에 편입)

| 항목 | 내용 |
|---|---|
| Corpus | Pilot 후보 도메인 문서 최소 200개 (또는 유사 공개 한국어 규정·기술문서 대체) |
| Query set | Golden query 분류(DOC-10 §4.1) 중 lookup 20 / how-to 20 / 혼합표기·약어 20 / 오탈자 10 |
| 비교 대상 | unicode61 단독(대조군) / trigram 단독 / 형태소 단독 / **형태소+trigram RRF(제안)** |
| 판정 | 언어·유형별 Recall@20, MRR. 제안 조합이 대조군 대비 유의 개선 + 게이트 도달 가능성 확인 |
| 산출물 | ADR-017 확정, analyzer 선택, 재색인 비용 측정 |

## 3. 요구사항 변경

### 신규: SRCH-023 (Must, MVP/M2)

> **Text Analyzer Adapter** — 시스템은 Keyword 인덱스의 언어 분석기를 Adapter로 교체·병행 구성할 수 있어야 하며, 인덱스 Record에 분석기 ID와 버전을 기록하고 분석기 변경 시 병렬 재색인과 전환을 지원해야 한다.
> Component: Search & Answer / 검증: 분석기 교체·재색인 시험 / Test: T-SRCH-023

### 개정: SRCH-016

현행 "한국어와 영어 질의 및 혼합 용어를 우선 지원해야 한다"에 수용 기준을 추가:

> …지원해야 하며, **Golden query의 언어·표기 유형별(한국어/영어/혼합·약어) Recall 게이트를 각각 충족해야 한다.** 전체 평균으로 특정 언어의 미달을 가릴 수 없다.

(DOC-10 §4.2의 "중요 Query class별 최소 성능" 원칙을 언어 축에 명시적으로 적용하는 것.)

## 4. Proposed ADR-017 — 한국어 검색은 형태소+문자 n-gram 이중 인덱스

| 항목 | 내용 |
|---|---|
| 상태 | **Proposed** (P0 벤치마크 결과로 Accept) |
| 결정 | 단일 tokenizer 선택 대신 형태소 인덱스와 문자 n-gram 인덱스를 병행하고 기존 RRF Fusion에 두 경로를 참여시킨다. 식별자·약어는 별도 exact-match 필드를 사용한다. |
| 근거 | 기업 문서의 혼합 표기 특성상 단일 분석기의 실패 유형이 서로 다름. Fusion 인프라가 이미 존재하므로 추가 아키텍처 비용이 낮음. 분석기 미등록어 리스크를 n-gram이 구조적으로 보완. |
| 대안 | (a) unicode61 단독 — Recall 미달 위험 (b) 형태소 단독 — 미등록어·오탈자 취약, 사전 유지 부담 (c) 외부 검색엔진 조기 도입 — Portable 원칙(ADR-002) 위반 |
| 결과 | 인덱스 저장량 약 1.5–2배, 색인 시간 증가. Trigger: 저장량이 전환 임계(DOC-03 §7.3 FTS 규모) 도달 시 전용 검색엔진 전환은 기존 경로 유지 |
| 재검토 Trigger | P0 벤치마크에서 단일 경로가 게이트를 충족하면 단순화. Target 전환 시 검색엔진 내장 분석기로 대체 |

## 5. 영향

- DOC-05 §3.1을 §2.1–2.2 내용으로 대체 (평가 예정 → 확정 설계 + 벤치마크 조건부).
- DOC-11 FND-04 Spike 정의에 §2.3 벤치마크를 명시.
- sqlite_mvp_schema.sql: `fragment_fts`를 morph/ngram 2개 virtual table로 분리, analyzer 메타 컬럼 추가.
- OI-03을 "ADR-017 Proposed, P0 벤치마크로 확정"으로 갱신.
