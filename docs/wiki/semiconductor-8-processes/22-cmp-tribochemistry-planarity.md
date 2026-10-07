# CMP의 접촉역학·슬러리 화학·패턴 의존 평탄화

## CMP를 구성하는 계면

화학기계적 평탄화(CMP)는 wafer와 연마패드 사이에 slurry를 공급하고 상대운동을 주어 표면의 재료를 제거한다. 반응막 형성, abrasive 접촉, 패드 돌기, slurry 수송, 반응 부산물 제거가 하나의 접촉 계면에서 진행된다. 제거율만 높이는 최적화는 dishing, erosion, scratch, corrosion, particle residue와 막 박리를 키울 수 있다.

Preston 관계 MRR = KPV는 제거율이 압력 P와 상대속도 V에 비례한다는 경험적 출발점이다. K는 재료와 slurry·pad 조건을 흡수한 계수다. 이 관계는 패드의 변형·공극·glazing, 실제 접촉면적, 입자 크기·형상·응집, 반응 화학, 유체역학, wafer 내 압력 분포를 명시적으로 표현하지 않는다. 공정이 복잡해질수록 K를 일정한 재료상수처럼 해석해서는 안 된다.

## 화학과 기계작용의 결합

Oxide CMP에서는 slurry pH, 산화제와 abrasive가 표면의 hydration 또는 화학 반응성 변화를 유도하고 pad/abrasive 접촉이 반응층을 제거한다. Cu CMP에서는 산화, complexation, passivation과 기계적 제거의 경쟁이 중요하다. 산화제를 늘리면 제거율을 높일 수 있지만, passivation이 불충분하거나 slurry 선택성이 나쁘면 부식·pit·잔류물 위험이 커진다. Barrier, Cu, low-k의 제거율 차이는 dishing·erosion 및 endpoint 선택성으로 이어진다.

## 패턴 밀도와 형상 오차

Dishing은 패턴 trench 내부의 금속이 주변 절연막보다 더 내려간 형상, erosion은 금속선 밀집 영역 또는 국소 구역에서 주변 막까지 함께 낮아지는 패턴 의존 제거 손실이다. 둘 다 wafer 전체의 평균 두께와 동일하지 않다. feature width, pitch, local pattern density, 금속막 overburden, pad 탄성, slurry 반응성과 over-polish가 공간분포를 바꾼다. 다음 노광의 focus·depth margin, via 접속, 배선 단면 저항에 오차가 누적될 수 있다.

## 계측·종료점·후세정

In situ motor torque, optical endpoint, friction signal은 제거 전이점을 추정할 수 있지만 국소 잔막·pattern density 편차를 직접 모두 측정하지 않는다. 두께 mapping, profilometry, AFM, 광학검사, SEM/TEM 단면과 Kelvin/via-chain 전기 시험을 조합해 overburden·step height·scratch·잔류 slurry·저항 변화를 구분한다. 결과는 패드 conditioning 상태와 slurry lot, tool chamber, wafer 위치에 함께 표시한다.

Post-CMP 세정은 abrasive와 금속/산화물 잔류물 제거, 표면 산화 상태와 부식 방지를 동시에 다룬다. 강한 세정은 low-k와 금속막을 손상할 수 있어, 입자 제거율을 화학 손상·재부착·표면 거칠기와 함께 검증한다. slurry에서 유래한 금속 contamination과 세정에서 유래한 particle은 다른 root cause로 관리한다.

## 통합 진단 흐름

1. 이상 wafer map을 제거량·패턴 밀도·pad radius·head zone과 맞춘다.
2. blanket 제거율과 제품 패턴 step-height를 분리해 loading 의존성을 확인한다.
3. 슬러리 화학·입자 크기 분포·패드 conditioning·온도와 압력의 lot 편차를 비교한다.
4. 단면 구조, 표면 residue, 전기 저항의 독립 관측으로 가설을 반증한다.
5. endpoint·over-polish나 세정 변경은 후속 lithography·etch·배선 시험까지 묶어 검증한다.

## 참고 자료

- [Cook, Chemical Mechanical Planarization: Slurry Chemistry, Materials, and Mechanisms](https://doi.org/10.1021/cr900170z)
- [CMP 계면 화학·기계 현상 리뷰 (2020)](https://doi.org/10.1557/s43578-020-00060-x)
- [Oxide CMP slurry 연구](https://doi.org/10.1149/1.1370969)

초안 기준일: 2026-10-07. 제거율 모델은 특정 slurry·pad의 recipe나 양산 제거량 보증이 아니다.
