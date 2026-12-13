# 반도체 제조 8대 공정 지식팩

## 포함 내용

- `document-pack.json`: 통합 색인과 핵심 공정 문서 15편.
- `advanced-document-pack.json`: 공정물리·결함·계측·통합 주제를 나눈 심화 문서 14편.
- `ontology-pack.json`: 반도체 제조 컬렉션용 클래스·속성·관계·검증 규칙.
- `../../docs/wiki/semiconductor-8-processes/`: 관리 가능한 원본 Markdown과 로컬 상호 링크.

전체 29편은 웨이퍼·결정 결함, 열산화·열예산, 리소그래피와 EUV, 플라즈마 식각, 박막 성장, 도핑·어닐, 배선 신뢰성, CMP, EDS·수율 통계, 첨단 패키징, GAA, 계측·SPC, 세정·오염, 3D 메모리와 용어를 포함한다. 업계의 8대 공정 명칭은 설명 분류로 다루며, 실제 제조 흐름을 고정된 8단계로 간주하지 않는다.

## 서비스 반영

`col_semiconductor_processes` 컬렉션과 `반도체 제조 8대 공정` 카테고리에 두 문서팩을 적재했다. 기초 문서팩과 심화 문서팩은 모두 완료됐고, 총 29개 Wiki 페이지는 원문 근거가 연결된 초안 상태다. Wiki는 자동 게시되지 않으며, 출처·내용·보안 분류를 검수한 뒤 게시 승인 절차를 거친다.

배포용 온톨로지 0.2.0의 팩 ID는 환경별로 생성한다. 기존 서비스에 적용된 0.1.0의 검수 결정은 별도로 유지한다.

## 질문과 검증 예

아래 수치는 검증용 가상 예시다. 문서에서 특정 제품의 계측값이나 결함을 추출해 승인하지 않는다.

- [계측](../../docs/wiki/semiconductor-8-processes/12-metrology-yield.md)에서 CD-SEM으로 얻은 선폭은 얼마인가? `MetrologyResult`에 `measurand=critical_dimension`, `measurement_value=12.5`, `measurement_unit=nm`를 기록한다. 수치와 단위는 함께 입력한다. 측정량을 명시하면 선폭에 전류 단위 nA를 쓸 수 없다. 불확도는 같은 단위로 0 이상이다.
- [웨이퍼 선별](../../docs/wiki/semiconductor-8-processes/23-wafer-sort-test-yield-statistics.md)에서 fail bin만으로 결함을 확인할 수 있는가? `DETECTS_DEFECT`는 검출 능력, `PRODUCES_TEST_RESULT`는 특정 시험 결과를 연결한다. 개별 결함을 확인한 근거가 있을 때만 결과에서 `OBSERVED_DEFECT`로 연결한다. `yield_fraction`은 0에서 1까지로 95%라면 0.95를 쓴다.
- [공정 통합](../../docs/wiki/semiconductor-8-processes/11-process-integration.md)에서 다음 작업은 무엇인가? `stage_order`는 교육용 분류 번호다. 실제 작업마다 별도의 `RouteOperation`을 만들고 출처가 명시한 순서만 `NEXT_OPERATION`으로 연결한다.

## 연구 기준

기준일은 2026-10-07이다. 삼성전자 공개 공정 설명은 8대 공정의 통용 분류와 용어를 확인하는 자료로 사용하고, 원리·공정창·측정·통합 쟁점은 고전 논문, 동료심사 연구와 IEEE IRDS/IEEE HIR/SEMI/NIST 문서를 중심으로 재서술했다. 업체의 최신 양산 발표는 발표 주체와 적용 범위를 해당 Wiki에 표시했다. 특정 제조사의 영업비밀 recipe나 미공개 수율은 추정하지 않았다.