# EDS·웨이퍼 테스트와 수율 학습

## EDS, wafer sort, package test의 범위

EDS(Electrical Die Sorting)는 국내 제조 현장에서 웨이퍼 위 개별 다이의 전기 특성을 측정해 선별하는 작업을 가리키는 이름이다. 영어권의 wafer probe, wafer sort, die sort와 상당 부분 겹치지만 조직마다 검사 범위와 용어 정의가 완전히 같지는 않다. 웨이퍼 테스트는 다이를 절단·조립하기 전에 수행되고, 패키지 테스트는 조립 이후 완성된 단자를 통해 측정한다. 둘 사이에는 알려진 양품 다이(known good die, KGD) 선정과 패키지 수율의 연결이 있다.

## 측정 체인과 테스트 범위

테스터(ATE)가 전압·전류·디지털 패턴·타이밍·주파수·메모리 알고리즘을 적용하고, 프로버가 웨이퍼를 정렬·온도 제어·이동하며, 프로브카드가 미세한 접점으로 다이 패드와 접촉한다. 접촉 저항·평탄도·패드 오염·프로브 마모는 DUT 결함처럼 보이는 시험 불량을 만들 수 있다. 병렬 멀티사이트 테스트는 처리량을 높이나 사이트 간 보정·열·접촉 편차가 새로운 오차 요인이 된다.

제품별 테스트 프로그램은 DC 파라미터, 논리 기능, 타이밍/속도, 메모리 read/write, 아날로그/RF, 전력·누설 등을 포함할 수 있다. 메모리 제품은 예비 행·열과 fuse 정보로 수선(repair) 가능한 실패를 복구할 수 있다. 모든 EDS 흐름에 wafer burn-in, 상온/고온/저온 검사, repair, 잉크 마킹이 동일하게 필수인 것은 아니다. 제품 요구와 신뢰성 계획, 팹 운영 모델에 따라 삽입점·온도·패턴·재검사가 다르다.

## Bin과 웨이퍼맵이 주는 정보

테스트는 통과/실패 한 비트보다 원인별 bin, 파라미터 값, 다이 좌표, 프로버 사이트, 온도, lot·wafer·장비·프로그램 버전을 함께 남긴다. 웨이퍼맵은 edge ring, center, scratch, reticle 반복, 방위성, 국소 클러스터 같은 공간 패턴을 드러낼 수 있다. 이런 패턴은 장비/공정 가설을 만드는 근거지만 그 자체가 원인을 증명하지 않는다. 예를 들어 edge ring은 열 균일도뿐 아니라 edge bead/세정/프로빙 조건에서 나올 수 있으므로 독립적인 inline 계측과 공정 이력을 대조한다.

수율은 분모를 분명히 해야 한다. 웨이퍼의 설계상 gross die 수, 유효 die 면적·scribe lane, wafer sort 통과 다이, 패키지 최종 테스트 통과 다이는 서로 다른 수량이다. “수율”이라 적을 때 측정 단계·테스트 커버리지·repair/재검사 포함 여부·bin 기준을 명시한다. 제품과 측정 조건 없이 수율 숫자 하나를 공정 기술 수준으로 해석하지 않는다.

## 테스트 비용과 결함 커버리지

고집적 제품은 테스트 벡터 수, 메모리 테스트 시간, 고속 인터페이스 채널 수, 멀티사이트 제한 때문에 테스트 비용이 커질 수 있다. Design-for-test(DFT), scan, built-in self-test(BIST), 메모리 repair, 압축 패턴은 관측성·진단성을 돕지만 설계 면적·전력·테스트 시간을 추가한다. 테스트 시간을 줄이면서 결함을 놓칠 위험과 불량 다이를 패키징해 더 큰 후속 비용을 쓸 위험을 같이 최적화한다.

패키지의 인터커넥트·전력·열 조건에서만 나타나는 문제는 wafer sort로 모두 잡히지 않는다. 반대로 제품이 시험을 통과해도 잠재 신뢰성 문제를 완전히 배제할 수 없다. Burn-in/가속 스트레스는 약한 결함을 드러내는 수단이나, 대상·커버리지와 비용을 정해 사용하는 선별 방식이다.

## 공정 개선으로 닫히는 데이터 루프

EDS는 불량 다이를 제외해 조립 자원을 아끼는 동시에 FEOL·배선·설계팀으로 전기적 결과를 되돌린다. wafer map과 inline defect를 연결하고, 이전 공정의 chamber·recipe·reticle·계측 자료와 비교하면 특정 공정군에 대한 수율 학습이 빨라질 수 있다. 데이터 결합에서는 동일 wafer/lot/die 좌표와 제품 revision이 맞는지 확인하고, 측정 기준·bin mapping 변경을 버전 관리해야 한다.

## 출처와 더 읽기

- [삼성전자 반도체, EDS 공정](https://semiconductor.samsung.com/kr/support/tools-resources/fabrication-process/eight-essential-semiconductor-fabrication-processes-part-8-eds-electrical-die-sorting-for-the-perfect-chips/)
- [Advantest, Prober](https://www.advantest.com/en/products/component-test-system/prober/)
- [Advantest, Semiconductor test systems](https://www.advantest.com/en/products/semiconductor-test-system/)
- [IEEE Heterogeneous Integration Roadmap, Test Technology](https://resourcecenter.eps.ieee.org/roadmap/heterogenous-integration/heterogenous-integration-roadmap)
- [IEEE IRDS 2024 Yield Enhancement](https://irds.ieee.org/images/files/pdf/2024/2024IRDS_YE.pdf)
- [IEEE, Rotation-Invariant Wafer Map Pattern Classification (2020)](https://ieeexplore.ieee.org/document/9200334/)
