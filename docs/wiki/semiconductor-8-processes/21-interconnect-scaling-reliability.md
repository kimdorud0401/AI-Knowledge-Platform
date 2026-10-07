# BEOL 배선 스케일링과 전기·신뢰성 상충관계

## 배선이 논리 성능을 제한하는 이유

트랜지스터가 작아져도 회로 지연이 같은 비율로 줄지는 않는다. 배선의 저항 R과 기생 정전용량 C가 분포 RC network를 만들고, 인접 배선의 coupling, via 저항, 반복적인 buffer, 전력망 IR drop과 전류밀도가 회로의 지연·전력·면적을 제한한다. 단순 R=ρL/A는 직사각형 균일 도체의 출발점이다. 나노 스케일의 유효 저항률은 단면 축소, 표면 및 입계 산란, liner/barrier 점유, 배리어 계면과 결정립 미세화에 의존한다.

긴 전역 배선과 짧은 국소 배선은 요구가 다르다. 낮은 저항을 위해 도체 폭·높이를 늘리면 면적과 인접선 capacitance가 늘 수 있고, 저유전율 절연막은 capacitance를 낮추면서 기계적 강도·공정 손상·흡습·신뢰성 한계를 갖는다. 층별로 pitch와 도체 재료를 달리하는 hierarchical wiring, repeater, backside power delivery와 3D partition은 재료의 저항 증가를 회로·레이아웃 구조로 분산하는 방법이다.

## 다마신과 계면

전통적 Cu 배선에서는 절연막 패턴에 trench/via를 형성한 뒤 barrier/liner와 seed를 만들고 전해도금으로 채우며, 과잉 금속을 CMP로 제거하는 damascene 흐름이 널리 쓰인다. Barrier는 Cu의 절연막 확산을 억제해야 하지만 유효 도체 단면을 줄인다. 선폭이 작아질수록 barrier의 고정 두께가 차지하는 비율이 커져 저항과 filling trade-off가 커진다. 접촉저항, nucleation, seam/void, 결정립 크기와 계면 접착은 선폭 하나만으로 결정되지 않는다.

Cu가 모든 국소 연결에 최적인 것은 아니다. IRDS는 배선 수준, 길이·피치, EM 신뢰성, filling과 저항을 함께 보고 대체 금속을 평가한다. Co·Ru 등은 특정 좁은 feature나 via의 통합 이점을 가질 수 있으나 bulk resistivity, 계면·증착·식각, barrier 호환성과 신뢰성을 함께 비교해야 한다. “어느 금속이 더 좋다”는 질문은 치수·배선 계층·기능·통합공정이 정해져야 답할 수 있다.

## 신뢰성 메커니즘

Electromigration은 전자와 금속 원자 간 운동량 전달로 원자 flux가 생기는 현상이다. 온도·전류밀도·결정립·계면·금속/배리어 경계 조건에 따라 void와 hillock, open/short 위험으로 이어진다. Black 식은 평균 수명 경향을 경험적으로 연결하는 모델이지만 재료·구조·가속시험 조건 외삽에 쓰려면 메커니즘과 geometry를 검증해야 한다. 온도 사이클과 전류 동시 인가가 서로 다른 열화 경로를 만들 수 있다.

Time-dependent dielectric breakdown(TDDB)은 전계·결함 생성·전하 수송이 절연막의 국소 파괴로 누적되는 신뢰성 문제다. Stress migration, via open, self-heating, IR drop, 열기계 피로도 경로 길이와 시스템 운용 조건에 민감하다. 동일 제품의 수명 분석에는 duty cycle, 전압·온도 분포, 배선 층별 current density와 failure criterion이 필요하다.

## 분석과 설계 변수

Kelvin 구조와 via chain은 contact/via 저항과 오픈을, comb/serpentine 구조는 누설·단락·절연 신뢰성을, line structures는 금속 저항을 관찰한다. TEM·EDX·SIMS는 interface와 원소 이동을 보고, 전기적 가속시험은 수명 분포를 본다. Failure analysis는 전기 증상, 열 이력, 위치와 계면 분석의 일치를 요구한다. backside power 같은 구조적 변화도 전면 배선의 수를 줄일 수 있지만 wafer thinning, bond, 열경로, 전력망·신호망 분리가 추가 통합 과제를 만든다.

## 참고 자료

- [IEEE IRDS 2024 More Moore](https://irds.ieee.org/images/files/pdf/2024/2024IRDS_MM.pdf)
- [Cu interconnect CMP 고전 연구](https://doi.org/10.1016/0254-0584(95)01516-7)
- [imec, backside power delivery 개요](https://www.imec-int.com/en/articles/how-power-chips-backside)
- [Samsung Semiconductor, 금속 배선 공정](https://semiconductor.samsung.com/kr/support/tools-resources/fabrication-process/eight-essential-semiconductor-fabrication-processes-part-7-metal-interconnects-electrical-highways/)

초안 기준일: 2026-10-07. 산업 로드맵은 전망 자료이며 공급사별 실제 양산 node·수율을 대변하지 않는다.
