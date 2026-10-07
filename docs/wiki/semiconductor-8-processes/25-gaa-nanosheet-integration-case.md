# GAA 나노시트 트랜지스터의 공정 통합 사례

## 구조가 공정 순서를 바꾸는 이유

Gate-all-around(GAA) nanosheet는 여러 수평 실리콘 sheet channel을 적층하고 gate가 채널 둘레를 감싸도록 만든 구조다. 멀티게이트 FinFET보다 gate electrostatics를 강화할 수 있으나, 그 장점은 sheet 두께·폭·간격, inner spacer, release 균일도, gate fill과 contact resistance를 실제로 제어할 때만 얻는다. 소자 이름이나 gate가 감싼다는 표현만으로 성능 우위를 단정하지 않는다.

## 대표적인 제조 모듈 관계

공개 연구 흐름을 개념적으로 정리하면 Si/SiGe 계열 적층 epitaxy, fin 또는 mesa patterning, source/drain 영역 정의와 내부 spacer 형성, source/drain 선택 에피 성장, sacrificial SiGe 선택 제거로 channel sheet release, high-k/metal gate의 conformal 형성, contact/MOL 연결로 이어진다. 제품별 gate-first/gate-last 세부 순서, 재료와 치수는 다를 수 있으며 공개 데이터로 실제 양산 recipe를 역산할 수 없다.

SiGe 희생층은 채널 sheet를 해제하는 선택적 제거 대상이므로 Si 대비 식각 선택비뿐 아니라 lateral undercut 균일도, 잔류 Ge, sheet 손상, 표면 roughness를 관리해야 한다. 과도한 release는 sheet breakage·변형을, 부족한 release는 gate가 채널 둘레를 완전히 감싸지 못하는 구조를 만든다. spacer가 충분히 견고하지 않으면 source/drain epitaxy와 release 과정이 서로 침범한다.

## 변동성과 전기적 영향

Sheet 두께가 얇아지면 전기적 제어는 유리해질 수 있지만 원자층 수준 두께·조성 variation, surface roughness, interface trap, line-edge 변화의 비중이 커진다. sheet width·간격은 유효 폭, gate capacitance, drive current와 leakage에 연결되고, sheet 간 비대칭은 transistor-to-transistor mismatch를 키울 수 있다. source/drain epi의 결함과 strain relaxation은 접촉 저항·직렬 저항을 바꾸며, inner spacer의 길이·형상은 parasitic capacitance와 gate–drain field를 조절한다.

Replacement metal gate의 high-k 계면, work-function metal 두께와 conformal fill은 sheet 사이의 좁은 공간에서 조성·두께·void 관리가 어렵다. blanket film의 평균 두께만으로 좁은 내부 cavity의 연속성이나 work-function 균일도를 증명할 수 없으므로 3D 단면, 재료 분석과 전기적 monitor를 병행한다.

## 공정창·계측 계획

- epitaxy: sheet/희생층 두께, 조성, strain, defect와 wafer 내 균일도
- pattern/recess: line-edge roughness, fin 폭, taper, 패턴 밀도·위치 효과
- selective etch/release: 선택비, lateral etch front, 잔류물, sheet 기계 안정성
- source/drain: epitaxial defect, dopant activation, contact resistance와 series resistance
- gate stack: 내부 conformality, dielectric thickness, work-function metal continuity, void
- 전기 특성: Vt 분포, subthreshold slope, DIBL, leakage, drive current, variability

단면 TEM은 국소 구조를 잘 보지만 수율 통계에는 제한이 있다. 전기 특성은 통합 결과를 보지만 어느 submodule이 원인인지 혼자 구분하지 못한다. 웨이퍼 위치·mask pattern·공정 history와 물리 분석을 연결하고, 계측 샘플 선택 편향을 기록해야 한다.

## 참고 자료

- [GAA nanosheet MOSFET 리뷰 (Electronics, 2022)](https://doi.org/10.3390/electronics11213589)
- [imec, 수직 적층 GAA Si nanowire 소자 시연](https://www.imec-int.com/en/articles/imec-demonstrates-world-s-first-vertically-stacked-gate-all-around-si-nanowire-cmos-transistors)
- [IBM Research, stacked nanosheet GAA의 inner-spacer / epi 통합](https://research.ibm.com/publications/epi-sourcedrain-damage-mitigation-with-inner-spacer-and-buffer-optimization-in-stacked-nanosheet-gate-all-around-transistors-for-ssdm-2023)
- [IEEE IRDS 2024 More Moore](https://irds.ieee.org/images/files/pdf/2024/2024IRDS_MM.pdf)

초안 기준일: 2026-10-07. 위 순서는 공개된 구조 개념을 설명하는 예이며 특정 업체의 생산 flow를 주장하지 않는다.
