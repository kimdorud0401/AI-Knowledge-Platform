# FEOL–MOL–BEOL 통합과 소자 구조

## 공정 통합은 인터페이스를 설계하는 일

각 단위공정은 앞 단계의 재료·형상·오염·전기 상태를 받아 다음 단계가 요구하는 표면으로 전달한다. 공정 통합(process integration)은 이 인터페이스를 정의하고, 마스크·열예산·선택비·정렬·세정·계측·신뢰성을 제품의 전기 요구와 함께 최적화한다. 제조 흐름은 제품별로 달라지는 순환 그래프에 가깝다. 특히 산화·박막·리소그래피·식각·세정·열처리의 조합이 층마다 반복되므로, 8대 공정 분류를 웨이퍼가 딱 여덟 번 처리되는 순서로 오해해서는 안 된다.

FEOL은 웰·격리·게이트·채널·소스/드레인 등 소자 구조를 주로 형성한다. MOL은 콘택과 로컬 인터커넥트를 만들고, BEOL은 다층 신호·전력 배선을 형성한다. 이 용어의 경계는 제조사와 소자 구조에 따라 다르며, TSV·후면 전력 전달·3D 적층은 단순 전공정/후공정 경계로 설명하기 어렵다.

## 트랜지스터 형상의 진화와 공정 부담

평면 MOSFET에서 게이트는 채널의 한 면을 제어한다. 채널 길이가 짧아지면 게이트가 소스·드레인 장벽을 충분히 제어하지 못해 단채널 효과·누설·변동성이 커진다. FinFET은 세로형 fin의 여러 면을 게이트가 감싸 전기적 제어력을 높인다. Gate-all-around(GAA) nanosheet/nanowire 구조는 게이트가 채널 전체 둘레를 둘러싼다.

GAA 나노시트 통합은 채널층/희생층 에피택셜 스택, 핀/시트 패터닝, inner spacer 형성, 소스/드레인 에피 성장, dummy gate 제거, 희생 SiGe 선택 제거를 통한 채널 release, high-k 및 work-function metal의 3차원 피복, 금속 충전과 평탄화가 맞물린다. 예를 들어 희생층 선택 식각이 부족하면 채널이 release되지 않고, 과도하면 소스/드레인 에피나 얇은 시트가 손상될 수 있다. inner spacer 치수는 기생 용량과 소스/드레인 간 전기장을 바꾼다. ALD conformality, 증착 전처리·세정, 식각 선택비, 채널 두께 산포가 전기적 변동성에 직접 연결된다.

3D NAND는 트랜지스터를 옆으로 작게 만드는 대신 수직 적층·깊은 채널 홀·계단 구조를 사용한다. 적층 수 증가는 고종횡비 식각·박막 conformality·응력·웨이퍼 휨·공정 균일도 문제를 확대한다. 동일한 ‘미세화’라도 로직 FinFET/GAA와 3D NAND의 병목은 다르다.

## 공정창, 변동성과 통합 목표

특정 공정의 목표값 주변에서 규격을 만족하는 허용 영역이 공정창이다. 평균값만 맞고 공정창이 매우 좁으면 양산 변동성에 취약하다. 민감도 분석은 입력 변수 변화가 CD·저항·누설·수율에 미치는 영향을 파악하며, DOE는 상호작용을 식별하는 데 쓰인다. 장비 간 matching, wafer-to-wafer/within-wafer 분포, lot 간 차이, time drift, 계측 반복성과 재현성도 따로 구분한다.

통합 최적화는 일반적으로 성능·전력·면적(PPA)과 수율·신뢰성·비용·생산성·에너지/물 사용의 다목적 문제다. 예를 들어 높은 어닐 온도는 도펀트 활성화에 유리할 수 있지만 접합 확산과 BEOL 재료 열화를 유발할 수 있다. 낮은 유전율은 RC에 유리할 수 있으나 기계적 약화·수분 흡수·패키지 응력 취약성을 키울 수 있다. 단일 모듈의 최고 수치가 전체 칩의 최적점은 아니다.

## 설계–공정 공동 최적화

공정 한계는 레이아웃 규칙, 표준셀, 전원망, 배선층 지정에 되돌아간다. 셀 높이·접촉 위치·트랙 수, fin/sheet 형상·피치, buried power rail/backside power 구조, 배선 소재와 low-k 스택이 설계와 공정의 경계에서 결정된다. 새 공정은 기존 회로의 마스크만 바꾸는 것이 아니라 설계 규칙, 셀 라이브러리, 추출 모델, 신뢰성 검증을 다시 요구할 수 있다.

공정 변경 전에는 어떤 전기 지표를 개선할지, 어떤 결함과 계측량으로 그 변화를 확인할지, 마스크·소재·장비 변경의 영향 범위가 어디까지인지 정한다. 원인 가설에 반하는 데이터도 함께 기록해 상관관계를 인과관계로 승격시키지 않는다.

## 출처와 더 읽기

- [A Review of the Gate-All-Around Nanosheet FET Process Opportunities (2022)](https://doi.org/10.3390/electronics11213589)
- [imec, Vertically stacked gate-all-around nanowire CMOS demonstration](https://www.imec-int.com/en/articles/imec-demonstrates-world-s-first-vertically-stacked-gate-all-around-si-nanowire-cmos-transistors)
- [IBM Research, GAA nanosheet source/drain damage mitigation (2023)](https://research.ibm.com/publications/epi-sourcedrain-damage-mitigation-with-inner-spacer-and-buffer-optimization-in-stacked-nanosheet-gate-all-around-transistors-for-ssdm-2023)
- [IEEE IRDS 2024 More Moore](https://irds.ieee.org/images/files/pdf/2024/2024IRDS_MM.pdf)
- [삼성전자, 3D NAND 400단 이상 통합의 공정 과제(2026)](https://semiconductor.samsung.com/kr/news-events/tech-blog/fms-2026-3d-nand-innovation-award-v10-bv-nand-pushing-the-boundaries-of-ai-storage-beyond-400-layers/)
