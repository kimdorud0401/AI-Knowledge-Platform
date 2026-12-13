# 온톨로지 JSON-LD 내보내기

관리자와 큐레이터는 `GET /api/v1/ontology/export`로 저장된 기본 정의를 받는다. `?package_id=…`를 붙이면 읽을 수 있는 활성 팩을 기본 정의에 적용한 결과를 받는다. 응답은 `application/ld+json`이며 JSON-LD 1.1 문맥을 내장해 오프라인에서 읽을 수 있다. 개별 사실, 근거, 작성자, 도구 설정은 내보내지 않는다. 정의 이름과 라벨은 그대로 전달하므로 공유 전에 내용을 확인한다.

## 식별과 방향

- `owl:Ontology`의 `owl:versionInfo`는 저장본의 적용 버전이다. 테넌트와 팩 조합의 SHA-256으로 URN 범위를 분리한다. 종류와 이름이 같으면 버전을 바꿔도 IRI를 유지한다. 관계 이름만 대문자로 통일해 참조한다.
- `paikp:name`은 원래 이름, `rdfs:label`은 표시명이다. 클래스는 `owl:Class`, 값 속성은 `owl:DatatypeProperty`, 관계는 `owl:ObjectProperty`이다. 관계는 정의역에서 치역으로 향하며 복수 후보는 `owl:unionOf`로 묶는다. OWL 정의역과 치역은 타입을 추론할 수 있어 플랫폼의 입력 검사와 의미가 다르다.
- `rdfs:subClassOf`와 `owl:disjointWith`로 상속과 배타성을 표현한다. 부모가 없는 종류의 공통 상위는 Entity다. 별도 SKOS 용어집은 각 클래스의 대표명과 대안명, 명시된 직접 부모만 담는다. `rdfs:seeAlso`로 클래스를 연결하며 동치성을 추정하지 않는다.
- `paikp:inverseLabel`은 역방향 표시명이다. 명시한 역관계만 `owl:inverseOf`로 연결한다. 대칭·전이 선언과 순서 있는 두 단계 조합은 각각 OWL 속성 유형과 `owl:propertyChainAxiom` 목록으로 나타낸다. 외부 추론기는 결과를 다시 전제로 사용하거나 권한, 근거, 유효기간, 탐색 한도를 적용하지 않을 수 있다.

## SHACL 검사와 변환 손실

별도 데이터 그래프에 같은 IRI와 타입을 사용하고, 하위 종류를 검사할 때는 내보낸 클래스 계층도 데이터 그래프에 포함한다. `sh:PropertyShape`는 출발 클래스(미지정 시 Entity)를 대상으로 한다. 대상 타입은 `sh:class` 또는 `sh:or`로 검사하며 최소·최대 개수는 허용 타입 전체에 걸쳐 서로 다른 도착 노드를 센다. 데이터가 일부만 있으면 최소 개수 위반이 발생할 수 있다.

- 문자열, 정수, 숫자, 불리언은 각각 XSD string, integer, double, boolean으로 기록한다. SHACL 자료형 검사만으로 자바스크립트의 안전 정수 범위나 유한성까지 확인할 수 없다.
- 클래스·속성·독립 개체 제약의 필수 값은 `sh:minCount` 1로 표현한다. 문자열 목록은 반복 문자열로 펼쳐 순서와 중복이 사라진다. 빈 목록과 null을 누락과 구분할 수 없어 목록 또는 nullable 속성에는 필수 개수 검사를 생략한다.
- 독립 관계 제약은 관계가 있는 노드에만 적용한다. 각 제약의 출발 타입은 `sh:targetSubjectsOf`, 도착 타입은 `sh:targetObjectsOf`로 지정한 별도 `sh:NodeShape`에서 검사한다. 한쪽에 여러 타입이 허용되면 그중 하나만 만족해도 되지만 같은 관계에 지정한 제약은 모두 만족해야 한다. 예를 들어 관계의 치역이 Person이고 독립 제약이 Employee로 제한하면 Employee가 아닌 Person은 검사를 통과하지 못한다.
- JSON Schema 원문, 그 밖의 독립 제약, 관계 자체에 붙는 값, 순환·자기 참조·상충 검사는 생략한다. 파일의 `owl:Ontology`에도 `rdfs:comment`로 적용 범위와 손실을 기록한다.
