# 첨단 패키징·하이브리드 본딩·열기계 신뢰성

## 패키지는 전기적 설계의 연장

패키징은 die 보호에 그치지 않고 chip–package–board 사이의 전력·신호·열 경로를 만든다. Wire bond, flip chip, fan-out, 2.5D interposer, silicon bridge, TSV 3D stacking, chiplet과 system-in-package는 I/O 수, 배선 길이, 열밀도, 조립비, known-good-die 요구가 다르다. 아키텍처 선택은 die 분할, memory proximity, bandwidth, power integrity, test access, 수율 조합과 열설계를 함께 평가한다.

RDL과 microbump/interconnect pitch를 줄이면 연결 밀도는 커지지만 정렬 허용도, bump reliability, substrate routing, die warpage와 검사 접근이 제한된다. TSV는 실리콘을 관통하는 전기 경로를 제공하는 대신 via 형성·절연·barrier/seed·금속 충전·wafer thinning·열응력의 복합 공정을 요구한다. via의 전기기생, keep-out zone, stress-induced device shift도 함께 계산해야 한다.

## 하이브리드 본딩 원리

Cu–Cu hybrid bonding은 구리 접합과 절연체–절연체 직접 결합을 가까운 피치로 함께 형성한다. 이 구조는 solder bump 높이와 pitch의 일부 한계를 피할 가능성이 있지만, 표면 평탄도, particle control, Cu recess/protrusion, 산화 상태, 표면 활성화, 정렬, 열압착·어닐과 접합 void 관리가 핵심이다. 두 표면에 입자·유기물 또는 국소 topography가 있으면 해당 지점뿐 아니라 인접 bond pad의 접촉 결함으로 이어질 수 있다.

접합은 Cu 확산·접촉과 유전체 결합이라는 서로 다른 반응이 결합한다. 따라서 표면 분석, pre-bond inspection, alignment metrology, acoustic/IR 검사, 단면 TEM 및 die-to-die electrical chain을 함께 써야 한다. 평균 shear strength가 높아도 드문 미접합·void 분포가 적층 제품 수율을 지배할 수 있다. 수십만 접점 구조에서는 개별 접점의 작은 실패확률이 제품 수율과 강하게 연결된다.

## 열·기계 신뢰성

실리콘, 구리, 유기 기판, underfill, molding compound는 열팽창계수와 탄성률이 다르다. 온도사이클에서 계면 응력, warpage, delamination, crack, solder fatigue가 누적되며, 고전력 제품에서는 hotspot과 열저항·열경계저항이 성능과 수명을 함께 결정한다. Rth=ΔT/P는 비교용 축약값이고, 실제 3D 구조에서는 비정상 열전달, 방향성 열경로, interface resistance와 transient load가 필요하다.

열화 분석은 package warpage와 die 위치, 열사이클 프로파일, 전력 분포, underfill/adhesive 경화, 재료 lot, 수분 민감도, bond void와 전기적 intermittent fault를 연결한다. C-SAM, X-ray CT, 열화상, TDR, 전기 daisy chain은 서로 다른 불량을 관찰한다. 비파괴 검사 하나의 무검출은 미세 계면 결함 부재를 증명하지 않는다.

## 시스템 통합과 생산성

Chiplet은 서로 다른 공정 세대·기능 블록을 조합해 수율·비용을 최적화할 수 있지만, die 간 protocol, known-good-die coverage, package test, thermal coupling, power delivery, security와 failure attribution이 필요하다. 큰 reticle die를 작은 chiplet으로 나누면 제조 수율 이점이 있을 수 있으나 interposer/RDL·조립 복잡도와 packaging defect가 추가된다. 경제성 비교는 wafer cost만이 아니라 tested-good-system 수율, 장비 처리량과 rework 가능성을 포함해야 한다.

## 참고 자료

- [IEEE Heterogeneous Integration Roadmap](https://eps.ieee.org/technology/heterogeneous-integration-roadmap.html)
- [Cu–Cu Hybrid Bonding 최신 리뷰, IEEE TCPMT (2024)](https://doi.org/10.1109/TCPMT.2024.3367985)
- [IEEE ECTC 2024, Hybrid Bonding 관련 논문](https://ieeexplore.ieee.org/document/10565165/)
- [Samsung Semiconductor, 패키징 공정](https://semiconductor.samsung.com/kr/support/tools-resources/fabrication-process/eight-essential-semiconductor-fabrication-processes-part-9-packaging-to-protect-the-chips-from-external-elements/)

초안 기준일: 2026-10-07. 개별 제품의 bond pitch·throughput·양산 수율은 연구 시편이나 회사 발표의 수치를 산업 전체에 일반화하지 않는다.
