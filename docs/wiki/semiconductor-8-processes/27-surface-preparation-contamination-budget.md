# 표면 준비와 오염 예산: 공정 간 계면을 관리하는 법

## “깨끗함”은 공정 목적에 상대적이다

웨이퍼 표면의 particle, 유기 잔류물, 금속 이온, native oxide, 탄소, 수분, 잔류막은 서로 다른 제거 메커니즘을 요구한다. 어떤 다음 공정은 산화된 표면을 원하고, 어떤 에피·증착·본딩은 특정 산화·흡착층을 최소화한 표면을 요구한다. 따라서 세정의 목표는 추상적 “무오염”이 아니라 다음 모듈이 요구하는 화학종·산화상태·거칠기·입자 수준으로 정의한다.

세정 결과를 나타내는 오염 예산은 원소별 면밀도 또는 부피농도, particle size 구간, 표면 유기물, 잔류 수분, 금속 허용치와 계면 전기 특성을 구분해 기록한다. 같은 금속도 Fe, Cu, Ni, Na처럼 확산·전기적 영향이 다르며, 측정법별 검출한계와 표면/벌크 분해능도 다르다.

## Wet clean과 건조의 trade-off

RCA에서 유래한 SC-1 계열은 산화성 과산화수소와 알칼리 환경을 이용해 유기물·입자 제거에 기여할 수 있고, SC-2 계열은 산화·complexing chemistry로 금속 제거를 돕는다. 그러나 단일 용액이 모든 오염을 동시에 제거하지는 못한다. 반응 중 만들어지는 얇은 산화막은 표면 상태를 바꾸며, 산화물 제거가 목적이면 희석 HF 등이 별도의 단계로 고려된다. HF-last 표면은 대기 노출에 따라 다시 산화·흡착하므로 이송시간과 분위기가 결과를 바꾼다.

Megasonic은 음향 유동과 액체 경계층을 이용해 부착 입자 제거를 도울 수 있으나, 주파수·전력·기포·형상에 따라 패턴 손상과 재부착이 생길 수 있다. Brush, spray, cryogenic aerosol, plasma, UV-ozone, 초임계 CO₂는 재료·형상별 장단점이 달라 한 가지 세정법을 모든 공정 사이에 대입할 수 없다. 건조에서 water mark, capillary force collapse, 유기 잔류물 재흡착을 억제해야 한다.

## 세정과 계면 성능의 연결

Epitaxy 이전의 잔류 native oxide·탄소는 nucleation과 결정 결함을 바꿀 수 있다. Gate stack의 계면 잔류물은 trap과 누설에 영향을 줄 수 있다. Hybrid bonding에서는 particle 하나가 국소 미접합을 넘어 주변 평탄도·정렬 문제를 만들 수 있다. CMP 이후 slurry abrasive와 금속 이온은 다음 lithography 또는 dielectric 공정의 결함 기점이 될 수 있다. 세정 효율은 전후 particle map뿐 아니라 계면 두께·전기특성·접촉각·거칠기와 함께 평가한다.

## 오염 기원 분해

화학물 자체의 금속, 배관·쿼츠·탱크의 leaching, wafer carrier 접촉, 공기 중 particle, 장갑·FOUP, 이전 lot의 cross-contamination, CMP slurry, photoresist/strip residue는 서로 다른 sampling과 제거법을 요구한다. 기준 wafer와 blank, bath age, chemical lot, 이송·대기시간, equipment history를 같이 보존해야 한다. 검출 농도가 낮다는 사실은 sampling·blank·회수율과 검출한계가 충분하다는 조건에서만 의미가 있다.

공정 recipe 자체는 공개 문헌의 “전형값”을 복사하지 않는다. 실제 농도·온도·시간과 폐액·재료 호환성은 제품의 표면 구조와 공급사·팹의 안전 검증에 의해 결정된다.

## 참고 자료

- [Samsung Semiconductor, 세정과 오염 제어](https://semiconductor.samsung.com/kr/support/tools-resources/dictionary/zero-residue-zero-contaminants-semiconductor-cleaning/)
- [Huang 외, 알칼리 세정과 금속 오염 방지](https://doi.org/10.1016/S0167-9317(99)00150-1)
- [Megasonic acoustic cleaning review chapter](https://doi.org/10.1016/B978-0-12-822216-4.00002-1)
- [SEMI M1, silicon wafer specifications](https://store-us.semi.org/products/m00100-semi-m1-specification-for-polished-single-crystal-silicon-wafers)

초안 기준일: 2026-10-07. 이 자료는 화학물질 취급·세정 SOP가 아니며 현장 안전·폐액 규정을 대신하지 않는다.
