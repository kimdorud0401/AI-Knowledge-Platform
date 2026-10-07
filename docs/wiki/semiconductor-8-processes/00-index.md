# 반도체 제조 8대 공정: 통합 색인

## 문서의 관점과 범위

이 Wiki는 실리콘 CMOS 집적회로의 제조를 중심으로 8대 공정이라는 교육용 분류를 깊게 풀어 쓴다. 전력반도체, 화합물반도체, MEMS, 이미지센서는 재료와 단위공정이 다르므로 필요할 때 예외를 구분한다. 이 분류는 공정의 물리적 상호작용을 이해하기 위한 지도이며, 실제 팹의 고정된 여덟 단계 작업표나 보편적인 제조 레시피를 뜻하지 않는다.

한국어 교육 자료에서 흔히 쓰는 묶음은 다음과 같다.

| 순서 | 대표 공정군 | 이 묶음에서 다루는 질문 |
|---:|---|---|
| 1 | 웨이퍼 제조 | 단결정 기판의 순도·결정결함·형상·표면을 어떻게 제어하는가? |
| 2 | 산화 | 실리콘을 소비하면서 SiO₂ 계면과 절연막을 어떻게 성장시키는가? |
| 3 | 포토리소그래피 | 설계 패턴을 레지스트에 어떤 광학·화학 과정으로 기록하는가? |
| 4 | 식각 | 마스크 아래 재료를 선택적으로, 필요한 방향과 형상으로 제거하는가? |
| 5 | 증착·이온주입 | 박막을 형성하고 도펀트를 넣어 구조·전기 특성을 만드는가? |
| 6 | 금속 배선 | 트랜지스터와 소자를 저항·정전용량·신뢰성 제약 안에서 연결하는가? |
| 7 | EDS / 웨이퍼 선별 | 다이별 전기 특성을 측정해 수율과 불량 원인을 어떻게 찾는가? |
| 8 | 패키징 | 다이를 전기·열·기계적으로 시스템과 연결하고 보호하는가? |

공정 5는 교재에 따라 박막과 도핑을 하나의 큰 범주로 묶는다. 공정 엔지니어링에서는 증착, 에피택시, 이온주입, 확산·열처리를 각기 별도 모듈로 관리한다. 산화는 넓게 보면 반응에 의한 박막 성장에 포함될 수도 있으며, CMP와 세정은 표의 독립 번호에 없더라도 수많은 공정 사이에 반복 투입된다. EDS는 전공정 후반의 웨이퍼 테스트를 가리키는 한국식 용어로, 후공정의 패키지 테스트와 구분한다. 산업별 분류·공정 조직은 서로 다르다.

## 핵심 원리: 제조는 순서표보다 반복되는 피드백 시스템이다

집적회로는 마스크 한 장으로 한 번에 그려지지 않는다. 웨이퍼 위에 절연체·반도체·도체·장벽막을 만들고, 포토 패턴과 식각으로 형상을 옮기고, 도핑과 열처리로 전기적 접합을 형성하는 사이클이 여러 층과 수백 개의 개별 작업으로 반복된다. FEOL(front end of line)은 주로 트랜지스터 구조, MOL(middle of line)은 소자 접촉과 로컬 배선, BEOL(back end of line)은 다층 금속 배선을 지칭한다. 이 구획은 공정업체·제품에 따라 경계가 달라질 수 있다.

각 단계는 앞 단계가 만든 표면 형상·잔류물·응력·온도 이력에 의존한다. 예를 들어 리소그래피의 focus·overlay 오차는 이전 막의 두께와 평탄도에도 영향을 받고, 식각 프로파일은 레지스트의 거칠기·마스크 선택비·플라즈마 조건에 민감하다. 박막의 조성·응력·계면 상태는 후속 식각·열처리·전기 신뢰성으로 전달된다. 따라서 공정 최적화는 단일 단계의 최고 성능보다 공정창(window), 변동성, 결함 밀도, 장비 간 매칭, 수율 및 비용의 공동 최적화다.

## 학습·진단에 쓰는 공통 질문

각 Wiki는 공정의 입력 상태, 표면/벌크 물리, 장비와 단위 공정, 핵심 조절 변수, 측정 가능량, 대표 결함, 후속 공정 영향, 기술 진화 순서로 정리한다. 원인과 상관관계를 구분한다. 예를 들어 웨이퍼맵의 가장자리 불량은 특정 장비나 공정을 곧바로 증명하지 않고, 웨이퍼 위치·레티클·프로버 접촉·열 분포·세정 잔류물 등 대안 가설과 독립 계측을 함께 요구한다.

가장 유용한 품질 흐름은 `설계 요구 → 공정 목표·허용 범위 → 인라인 계측 → 전기 시험 → 실패 분석 → 원인 가설 → 통제된 변경 → 재검증`이다. 시험 데이터와 원문 근거를 다른 팩트처럼 취급하지 않으며, 특정 회사의 공개 로드맵은 업계 전체의 양산 상태로 일반화하지 않는다.

## 이 Wiki의 페이지

- [웨이퍼 기판과 결정 성장](./01-wafer-substrate.md)
- [열산화와 확산·열이력](./02-oxidation-and-thermal.md)
- [포토리소그래피와 패턴 형성](./03-photolithography.md)
- [식각과 고종횡비 패턴 전사](./04-etch.md)
- [박막 증착과 에피택시](./05-deposition-and-epitaxy.md)
- [이온주입과 활성화 열처리](./06-ion-implantation-and-anneal.md)
- [금속 배선·컨택·다마신](./07-interconnect.md)
- [CMP와 평탄화](./08-cmp.md)
- [EDS·웨이퍼 테스트와 수율 학습](./09-eds-and-wafer-test.md)
- [패키징·이종집적·신뢰성](./10-packaging.md)
- [FEOL–MOL–BEOL 통합과 소자 구조](./11-process-integration.md)
- [계측·공정제어·수율 분석](./12-metrology-yield.md)
- [세정·오염 제어](./13-cleaning-contamination.md)
- [핵심 용어와 식](./14-glossary.md)

### 심화 문서

- [웨이퍼 결정 성장과 결함 공학](./15-wafer-crystal-defect-engineering.md)
- [열산화 계면 물리와 공정 열예산](./16-oxidation-interface-thermal-budget.md)
- [리소그래피 영상 형성·레지스트·EUV 확률 결함](./17-lithography-image-resist-euv.md)
- [플라즈마 식각의 반응·이온 수송·고종횡비 한계](./18-plasma-etch-mechanism-har.md)
- [박막 성장 모드와 ALD·CVD·PVD·에피택시 선택](./19-thin-film-growth-ald-cvd-epi.md)
- [이온주입의 충돌 물리·결함·전기적 활성화](./20-ion-stopping-damage-anneal.md)
- [BEOL 배선 스케일링과 전기·신뢰성 상충관계](./21-interconnect-scaling-reliability.md)
- [CMP의 접촉역학·슬러리 화학·패턴 의존 평탄화](./22-cmp-tribochemistry-planarity.md)
- [EDS·웨이퍼 선별·수율 통계의 해석](./23-wafer-sort-test-yield-statistics.md)
- [첨단 패키징·하이브리드 본딩·열기계 신뢰성](./24-advanced-packaging-hybrid-bonding.md)
- [GAA 나노시트 트랜지스터의 공정 통합 사례](./25-gaa-nanosheet-integration-case.md)
- [반도체 계측의 관측성·SPC·가상 계측](./26-metrology-spc-virtual-metrology.md)
- [표면 준비와 오염 예산](./27-surface-preparation-contamination-budget.md)
- [3D 메모리의 고종횡비 구조](./28-3d-memory-high-aspect-ratio-integration.md)

## 출처와 갱신 원칙

기술 설명은 공개된 반도체 장비·제조업체 자료, IEEE IRDS/IEEE Heterogeneous Integration Roadmap, SEMI 규격 소개, NIST 자료, 동료심사 논문과 고전 연구를 근거로 재서술했다. 업체 자료의 공정 설명은 유용하지만 제품·양산 성능 주장은 해당 업체의 발표로 표시한다. 제공되지 않은 공정 레시피나 고객별 장비 조건은 만들어내지 않는다. 로드맵과 양산 도입 정보는 바뀔 수 있으므로 출처 발행일과 확인일을 같이 읽는다.

## 주요 출처

- [삼성전자 반도체, 8대 공정 한눈에 보기](https://semiconductor.samsung.com/kr/support/tools-resources/fabrication-process/semiconductor-encyclopedia-the-eight-essential-semiconductor-fabrication-processes-at-a-glance/)
- [삼성전자 반도체, 반도체 제조 개요](https://semiconductor.samsung.com/news-events/tech-blog/a-short-introduction-to-semiconductor-fabrication/)
- [IEEE IRDS 2024: Yield Enhancement](https://irds.ieee.org/images/files/pdf/2024/2024IRDS_YE.pdf)
- [IEEE IRDS 2024: Metrology](https://irds.ieee.org/images/files/pdf/2024/2024IRDS_MET.pdf)
- [IEEE EPS: Heterogeneous Integration Roadmap](https://eps.ieee.org/technology/heterogeneous-integration-roadmap.html)

초안 작성 기준일: 2026-10-07. 이 자료는 박사과정 수준의 공정·소자 물리 연구를 위한 문헌 기반 기술 정리이며, 특정 제품의 제조 레시피·공정 인증 또는 안전 작업 지시서가 아니다.
