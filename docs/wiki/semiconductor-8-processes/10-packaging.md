# 패키징·이종집적·신뢰성

## 패키지의 역할이 전기·열·기계 시스템으로 확장됐다

패키지는 베어 다이를 외부 전원·신호·열 경로와 연결하고 습기·화학물질·충격·응력으로부터 보호한다. 성숙한 패키지의 와이어 본딩·리드프레임은 비용과 조립성이 강점일 수 있다. 플립칩은 다이의 범프를 기판/인터포저에 직접 접속해 고밀도 I/O와 짧은 경로를 제공할 수 있다. 실제 선택은 전류·신호 속도·I/O 수·열·크기·수율·검사성·기판 비용을 함께 비교한다.

전형적인 후공정 흐름에는 웨이퍼 박형화, 다이싱, 픽업, 다이 접착, 와이어 본딩 또는 범프 접합, underfill·몰딩·봉지, 기판/볼/리드 구성, 마킹·싱귤레이션, 패키지 전기 검사와 신뢰성 검증이 포함될 수 있다. 모든 제품이 같은 단계를 거치지 않는다. 팬아웃 웨이퍼/패널 레벨 패키징은 재배선층(RDL)과 몰드 위에 다이를 재구성해 더 많은 I/O를 제공할 수 있으나 die shift·몰드 워페이지·RDL 응력에 민감하다.

## 2.5D·3D 및 HBM

2.5D 이종집적은 여러 다이를 실리콘/유기 인터포저 또는 브리지로 평면 연결한다. 3D 집적은 die-to-die 또는 wafer-to-wafer 적층으로 수직 연결을 만들며 TSV(thru-silicon via), microbump, 하이브리드 본딩 등이 연결 방식에 쓰인다. 목적은 메모리–로직 거리·대역폭·전력·폼팩터를 개선하거나 서로 다른 공정 노드에서 만든 chiplet을 한 시스템으로 묶는 것이다. 장점은 수율·열·검사·재료·조립 비용과 연결된다.

HBM은 DRAM 다이 적층과 고대역폭 수직 연결, 베이스 다이/인터포저/가속기 연결을 결합하는 제품 계열이다. 스택이 높아질수록 적층 다이의 휨, 본딩 계면 void, 열 제거, 수율 누적, known-good-die 선택, 검사 접근성이 더 중요해진다. 전체 스택의 동작과 신뢰성은 단일 다이의 테스트로 모두 확인할 수 없다.

하이브리드 본딩은 일반적으로 평탄한 유전체–유전체 결합과 Cu–Cu 직접 접속을 조합해 범프 피치를 줄이는 방향이다. 표면 평탄도, 산화물/금속 오염·산화 상태, 본딩 전 세정·활성화, 접촉 정렬, 어닐/queue time, void·워페이지가 핵심이다. 2024 ECTC die-to-wafer 연구는 플라즈마 전처리로 표면 에너지·유기물 재부착을 제어하고, 다이 배치 정렬과 queue time을 통합 최적화해야 한다고 기술한다. 이는 특정 공정 개발 연구이지 모든 제품에서 대량 양산의 성능을 보장하는 결과가 아니다.

## 열·기계·전기 신뢰성

패키지는 칩의 열을 기판·히트스프레더·냉각 구조로 전달한다. 간단한 열저항 관점 `R_th = ΔT/P`는 열경로 비교에 쓰이지만, 실제 다이온도는 재료의 열전도도·계면 열저항·다이 배치·전력 밀도·냉각 조건의 3차원 해석이 필요하다. HBM/고성능 칩의 스택·인터포저·몰드 구성은 신호 지연뿐 아니라 열 제거와 전력 분배를 제한한다.

실리콘·구리·유기 기판·몰드·솔더의 열팽창계수(CTE) 차이는 열사이클에서 응력을 만든다. 본딩/언더필 계면 박리, 솔더 피로, 다이 균열, wire bond lift, warpage, 수분 유입·delamination, 열화에 따른 접촉 저항 변화를 신뢰성 시험으로 본다. JEDEC/JEITA 등 제품 표준과 수용 기준은 제품군·고객·적용 버전에 따라 확인한다. 시험 통과는 특정 사용 조건에 대한 근거이지 무한 수명의 증명이 아니다.

## 패키지 테스트와 Known-Good-Die

패키지 테스트는 조립 후 실제 단자·전력·열 조건으로 기능·속도·전력 특성을 확인한다. EDS/wafer sort는 다이 절단 전의 개별 선별이고 패키지 검사는 조립 결함·본딩 단락·기판 경로·열 조건을 포함한다. 고가의 다이 또는 3D 스택에서 known-good-die 판정과 중간 테스트 삽입은 좋은 die를 낭비하거나 불량 die로 전체 스택을 폐기하는 리스크를 조정한다.

## 출처와 더 읽기

- [IEEE EPS, Heterogeneous Integration Roadmap](https://eps.ieee.org/technology/heterogeneous-integration-roadmap.html)
- [IEEE IRDS 2024 More Moore](https://irds.ieee.org/images/files/pdf/2024/2024IRDS_MM.pdf)
- [IEEE ECTC 2024, Enabling Die-to-Wafer Hybrid Bonding](https://ieeexplore.ieee.org/document/10565165/)
- [IEEE TCPMT, State of the Art of Cu–Cu Hybrid Bonding (2024)](https://ieeexplore.ieee.org/document/10443658/)
- [삼성전자 반도체, 패키징 공정](https://semiconductor.samsung.com/kr/support/tools-resources/fabrication-process/eight-essential-semiconductor-fabrication-processes-part-9-packaging-to-protect-the-chips-from-external-elements/)
- [imec, Backside power delivery building blocks](https://www.imec-int.com/en/articles/imec-demonstrates-critical-building-blocks-backside-power-delivery-network)
