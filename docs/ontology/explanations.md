# 개체의 관계 설명 읽기

MCP에서 `graph.get_neighborhood`를 다음 인자로 호출한다.

```json
{
  "entity_id": "ent_example",
  "include_inference": true,
  "max_depth": 2,
  "max_results": 20
}
```

`include_inference`를 생략하면 기존 그래프만 반환한다. 활성화하면 `data.inference`에 기본 정의로 설명한 관계가 추가된다. `package_id`로 열람 가능한 활성 지식팩을 지정하면 해당 팩을 적용한다. 이 선택은 기존 그래프를 변경하지 않는다.

- `items`에서 `direct`는 직접 관계다. 나머지는 역관계, 대칭, 추이 또는 관계 연쇄 규칙으로 도출한 관계다. 각 항목의 `premises`는 순서대로 나열한 전제이며 유효기간은 전제와 자료가 모두 유효한 구간이다.
- `conflict`가 참이면 상충하므로 결론을 보류한다. 빈 결과는 미확인을 뜻한다. `truncated`가 참이면 탐색 또는 표시 한도에 도달했다. 기본 표시는 전제 2단계, 결론 20개까지다.
- 전제의 `evidence_ids`를 응답 최상위 `evidence`의 `evidence_id`와 연결한다. 인용은 중복을 제외하고 최대 20건과 `max_results` 중 작은 수까지, 건당 240자까지 제공한다. `include_evidence: false`이면 근거 ID만 남기고 인용을 생략한다.

외부 모델을 호출하지 않는다. 현재 권한과 근거로 다시 설명할 수 없는 저장 결과는 실행 및 작업 이력에서 제공하지 않는다.
