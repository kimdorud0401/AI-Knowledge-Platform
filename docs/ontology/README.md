# 온톨로지 작업 안내

[전체 문서](../README.md) · [편집기](../ONTOLOGY_EDITOR.md) · [검색 동작](../ONTOLOGY_AND_SEARCH.md)

## 운영 순서

1. [JSON-LD 내보내기](export.md)에서 교환 목적에 맞는 프로필을 고른다. 원래 편집 정의가 필요하면 `portable`을 사용한다.
2. [가져오기](import.md)에서 검토 후 반영한다. 파일 변환과 OWL 2 RL 추론은 [로컬 도구 안내](reasoner.md)를 따른다.
3. [관계 설명](explanations.md)에서 증명 경로와 전제 근거를 대조한다. 서로 다른 계정에서 숨겨진 자료가 노출되지 않는지 확인한다.

## 단계별 설계와 검증 범위

- [1차 · 입력 검증과 클래스 계층](../ONTOLOGY_SEMANTIC_INTEGRITY_SPEC.md)
- [2차 · 의미 일관성 진단](phase-2.md)
- [3차 · 근거가 있는 관계 추론](phase-3.md)
- [4차 · 분야별 개념과 실제 적용 범위](phase-4.md)
- [5차 · 표준 형식으로 온톨로지 정의 내보내기](phase-5.md)
- [6차 · MCP와 지식 그래프의 근거 설명](phase-6.md)
- [7차 · 의존성 보안 경고 해소](phase-7.md)
- [8차 · 하나의 결론에 대한 여러 증명](phase-8.md)
- [9차 · 온톨로지 정의의 양방향 교환](phase-9.md)
- [10차 · 외부 OWL 추론과 표준 RDF 왕복 변환](phase-10.md)
- [11차 · 관계 기반 검색 지연 완화](phase-11.md)

## 과거 검토

[개선 계획](../ONTOLOGY_IMPROVEMENT_PLAN.md) · [10월 평가](../ONTOLOGY_RECHECK_2026_10_10.md) · [일관성 계획](../ONTOLOGY_CONSISTENCY_PLAN.md) · [11월 일관성 검토](../ONTOLOGY_CONSISTENCY_REVIEW_2026_11_04.md) · [운영 검토](../ONTOLOGY_PRODUCTION_REVIEW_2026_11_04.md)
