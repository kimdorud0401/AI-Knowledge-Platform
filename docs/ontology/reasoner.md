# 로컬 RDF 변환과 OWL 2 RL 추론

Python 3.11 또는 3.12와 `venv`를 준비하고 저장소 루트에서 `npm run owl:install`을 실행한다. 설치할 때만 패키지를 다운로드한다. 기본 Node 설치에는 필요 없다. 별도 환경을 쓴다면 `addons/owl/requirements.txt`를 설치한 Python 실행 파일의 절대 경로를 `PAIKP_OWL_PYTHON`에 지정한다.

관리 화면에서 검수자와 관리자는 읽을 수 있는 기본 정의나 활성 팩을 선택해 분석할 수 있다. 서버는 저장된 정의만 로컬 프로세스에 전달한다. 사실을 함께 검사하려면 아래처럼 별도 파일을 지정한다. 변환과 추론은 원본이나 운영 DB를 수정하지 않는다.

## 재현 예시

아래 명령은 새 임시 폴더에서 실행할 예제 데이터를 만든다. 저장소 루트에서 한 블록으로 실행한다.

```sh
work=$(mktemp -d)
cat > "$work/schema.ttl" <<'EOF'
@prefix : <https://example.org/> .
@prefix owl: <http://www.w3.org/2002/07/owl#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
:작가 rdfs:subClassOf :사람 .
:저술 owl:inverseOf :저자 ; rdfs:domain :작가 .
EOF
echo '<https://example.org/하늘> <https://example.org/저술> <https://example.org/책> .' > "$work/facts.nt"

npm run owl -- convert "$work/schema.ttl" "$work/schema.jsonld"
npm run owl -- convert "$work/schema.jsonld" "$work/schema.rdf"
npm run owl -- convert "$work/schema.rdf" "$work/schema.nt"
npm run owl -- convert "$work/schema.nt" "$work/roundtrip.ttl"
npm run --silent owl -- reason "$work/schema.jsonld" "$work/inferred.ttl" --facts "$work/facts.nt"
cat "$work/inferred.ttl"
```

- `convert`는 확장자로 JSON-LD(`.jsonld`, `.json-ld`), Turtle(`.ttl`), N-Triples(`.nt`), RDF/XML(`.rdf`, `.xml`, `.owl`)을 구별한다. 단일 기본 그래프만 받는다. 출력물을 다시 읽어 원본 그래프와 동형인지 검사한다. 접두어, 주석, 순서, 빈 노드 식별자는 달라질 수 있다. 숫자 표기를 보존하기 위해 Turtle의 부분집합인 N-Triples 구문을 쓸 수 있다. 제품으로 다시 가져올 때는 원본 [내보내기](export.md) 파일을 보관해 사용한다.
- `reason`은 정의와 선택한 사실의 합집합에 OWL RL 규칙을 적용한다. 출력에는 새 삼중항만 기록한다. 예제에서는 책의 저자가 하늘이고 하늘은 작가이자 사람임을 도출한다. 표준 어휘가 주어인 공리, 동등성 등의 자명한 자기 관계, RDF로 표현할 수 없는 리터럴 주어와 엔진 진단은 제외한다. 빈 노드 식별자는 파일 간 연결에 사용할 수 없다.
- 터미널의 JSON에서 `asserted`는 입력 합집합의 삼중항 수, `inferred`는 기록한 삼중항 수다. `warnings`에 엔진이 감지한 모순과 지원 범위 경고를 최대 20건 표시한다. 생략된 경고가 있으면 `truncated`가 참이다. 모순이 있어도 추론은 완료될 수 있으므로 경고를 먼저 확인한다.
- 서버용 `analyze`는 표준 입력으로 받은 JSON-LD에서 `paikp:name`이 있는 두 용어 사이의 새 스키마 관계를 최대 200건 반환한다. `Entity`로 향하는 관계보다 구체적인 결과를 먼저 표시한다. 결과나 경고가 더 있으면 `truncated`가 참이다.

## 적용 범위와 오류

OWL 2 RL 규칙의 구현 범위에서 열린 세계 가정으로 검사한다. 정보 누락만으로 거짓이나 모순이라고 판단할 수 없다. 최소·정확한 개수 제한, 1을 넘는 최대 개수 제한, 상위 클래스에 직접 쓰인 `owl:someValuesFrom` 등 일부 미지원 공리를 경고한다. 전체 OWL DL 공리나 RL 프로파일 적합성을 판정하지 않는다. SHACL 검증, 제품의 근거·권한·기간·승인 검사를 별도로 수행해야 한다.

각 입력은 2 MiB 이하의 로컬 일반 파일, 추론 입력 합계는 중복 제거 후 10,000개 삼중항 이하로 제한한다. 실행 제한은 30초, 출력 제한은 8 MiB이며 Linux에서는 가상 메모리를 512 MiB로 제한한다. 한도를 넘으면 입력을 줄인다. 나누어 추론하면 파일 사이의 관계는 도출되지 않을 수 있다.

오류는 표준 오류로 출력하고 0이 아닌 상태로 종료한다. 분석기가 입력 검사를 통과하지 못한 정의를 거절하면 종료 코드 65를 반환한다. 이 경우 API는 HTTP 422를 반환하고, 추론기가 없거나 실행에 실패하면 HTTP 503을 반환한다. 이미 존재하는 경로에는 새 파일명을 지정한다. 외부 JSON-LD 문맥과 `@import`, 파일 IRI, XML DTD와 외부 엔티티, `owl:imports`는 거절한다. 문맥과 필요한 정의를 직접 포함하고 절대 IRI를 사용한다. 이름 있는 그래프는 별도로 분리한다. RDF/XML의 XML 이름으로 표현할 수 없는 술어 등으로 변환에 실패하면 N-Triples를 사용한다.

개발 환경에서 `npm ci`와 선택 도구 설치 후 `addons/owl/.venv/bin/python -I addons/owl/test_ontology.py -v`로 번들 팩 왕복 변환과 추론, 오류 처리를 확인한다.
