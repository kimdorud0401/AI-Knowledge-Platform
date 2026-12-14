# 개체의 관계 설명 읽기

[MCP 연결](../AGENT_INTEGRATION.md#화면에서-외부-agent-연결하기)에서 필요한 자료의 읽기를 허용한다. Pi의 직접 검색 예시는 `knowledge.search`에 적용된다. 관계 설명을 요청할 때는 실제 도구 목록에서 `graph.get_neighborhood`를 확인하고 `ent_example`을 열람 가능한 개체 ID로 교체한다.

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
- 같은 결론은 한 번만 표시한다. 직접 증명을 우선해 대표 경로를 정하고, 다른 경로가 있으면 `alternative_proofs`에 최대 3개를 담는다. 각 경로의 규칙(`rule`), 전제(`premises`), 근거(`evidence_ids`), 유효기간(`valid_from`, `valid_to`)은 독립적으로 확인할 수 있다.
- `max_depth`는 각 경로의 전제 개수를 제한한다. 예를 들어 직접 연결과 두 단계의 추이 경로가 있는 결론에서 `max_depth`를 1로 지정하면 직접 연결만 표시하고 `truncated`를 참으로 반환한다. 생략한 경로만 뒷받침하는 근거는 인용하지 않는다.
- `conflict`가 참이면 상충하므로 결론을 보류한다. 빈 결과는 미확인을 뜻한다. `truncated`가 참이면 탐색 또는 표시 한도에 도달했다. 기본 표시는 전제 2단계, 결론 20개까지다.
- 전제의 `evidence_ids`를 응답 최상위 `evidence`의 `evidence_id`와 연결한다. 인용은 표시한 모든 경로에서 중복을 제외하고 최대 20건과 `max_results` 중 작은 수까지, 건당 240자까지 제공한다. `include_evidence: false`이면 근거 ID만 남기고 인용을 생략한다.

외부 모델을 호출하지 않는다. 실행 및 작업 이력을 조회할 때 현재 권한과 근거로 모든 경로를 다시 확인한다. 대체 경로만 철회되어도 이전 설명을 숨긴다. 새로 조회하면 유효한 경로로 뒷받침되는 결론은 계속 표시한다.
