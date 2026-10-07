# 이온주입의 충돌 물리·결함·전기적 활성화

## 에너지와 dose가 정하는 분포

이온주입은 가속된 도펀트를 표면 아래로 넣는 물리적 도핑 수단이다. dose는 단위 면적당 이온 수, 에너지는 침투 깊이 규모를 주로 조절하지만, 최종 전기적 접합은 종, 에너지, dose, 입사각·회전, 표면막, channeling, 손상, 어닐의 함수다. 균일한 amorphous target의 단순 근사에서는 깊이 분포를 평균 투영거리 Rp와 straggle ΔRp를 갖는 Gaussian 형태로 쓸 수 있다. 이 근사는 결정 채널링, 고농도 상호작용, 표면 근접 및 다중에너지 주입을 그대로 재현하지 않는다.

이온은 전자와의 비탄성 충돌로 전자를 여기·이온화하고, 원자핵과 충돌해 격자 원자를 밀어내는 nuclear stopping을 일으킨다. 에너지 침적에 따라 vacancy–interstitial 쌍, 비정질화 영역, extended defect가 생긴다. 종과 에너지에 따라 electronic stopping과 nuclear stopping의 상대 기여가 달라지므로 dose만으로 손상 수준을 예측하지 않는다.

## Channeling과 얕은 접합

단결정 실리콘의 열린 축·면 방향을 따라 입사하면 산란이 줄고 이온이 예상보다 깊게 진행하는 channeling tail이 생긴다. tilt·twist, wafer 방위, screen oxide, pre-amorphization implant, 결정 damage 상태로 이를 억제하거나 조절할 수 있다. 그러나 기울기와 선회 각은 shadowing, 3D 구조의 각도 의존성, 접합 위치 균일도와 충돌할 수 있다. 3D fin 또는 GAA 구조에서는 평판 wafer의 투영거리 모델로 모든 표면 방향의 농도 profile을 대표하지 못한다.

초저에너지·초박막 접합에서는 투영거리뿐 아니라 표면 근접에서의 defect sink, 산화막·계면, dose 농도에 따른 응집, 후속 transient enhanced diffusion이 지배적일 수 있다. 이 때문에 SIMS의 화학 농도 프로파일과 spreading resistance·Hall·전기적 junction profile은 서로 다른 물리량으로 비교해야 한다.

## 어닐과 활성화

주입 후 열처리는 도펀트를 substitutional lattice site로 이동시켜 전기적 활성도를 높이고 격자 손상을 회복한다. Rapid thermal annealing, spike/flash, laser anneal 등은 열확산 길이와 처리량, peak 온도, wafer 온도 균일도 사이의 절충이 다르다. 단순 확산 길이 √(2Dt)는 참고 관계일 뿐이다. 주입 유래 점결함이 확산계수를 바꾸는 TED, 도펀트–결함 복합체, 용해도 한계와 clustering 때문에 실제 활성화는 농도·결함·시간에 비선형일 수 있다.

결함의 회복과 도펀트 확산을 동시에 최소화할 수는 없다. 열이력을 낮추면 비활성 불순물이나 잔류 손상이 남고, 높이거나 길게 처리하면 접합이 퍼지거나 얕은 구조의 형상이 변할 수 있다. 순수한 최고온도 대신 ramp rate, dwell, 냉각과 전후 공정을 포함한 thermal budget으로 비교한다.

## 분석 도구와 연결

SIMS는 깊이별 원소 농도에 민감하지만 매트릭스 효과, sputter mixing과 검출한계를 보정한다. RBS/channeling은 결정 손상, XRD·TEM은 구조 결함, Hall·4-point와 전기적 test structure는 활성 도핑·저항을 평가한다. 공정 시뮬레이션은 충돌 cascade와 점결함 반응을 분리 모델링하지만, 계수·경계조건·재료 calibration이 달라지면 예측이 달라진다.

## 참고 자료

- [NIST IR 5995, Ion Implantation and Annealing in Silicon](https://nvlpubs.nist.gov/nistpubs/Legacy/IR/nistir5995.pdf)
- [Improved physical models for advanced silicon device processing (2017)](https://doi.org/10.1016/j.mssp.2016.11.007)
- [Holland 외, 저에너지 주입의 결함과 확산](https://doi.org/10.1016/S0921-5093(98)00735-7)
- [Samsung Semiconductor, 증착과 이온주입](https://semiconductor.samsung.com/kr/support/tools-resources/fabrication-process/eight-essential-semiconductor-fabrication-processes-part-6-deposition-and-ion-implantation-for-the-electrical-properties/)

초안 기준일: 2026-10-07. 특정 주입 에너지·dose와 장비 각도는 제품별 안전·공정 인증 recipe가 아니며, 여기서 제시하지 않는다.
