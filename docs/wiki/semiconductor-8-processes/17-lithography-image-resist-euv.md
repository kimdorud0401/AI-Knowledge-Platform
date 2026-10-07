# 리소그래피 영상 형성·레지스트·EUV 확률 결함

## 패턴을 만드는 다중 물리 시스템

리소그래피는 마스크 정보를 웨이퍼의 레지스트에 전달하는 노광만을 뜻하지 않는다. 표면 준비, 하부막과 반사 제어, 레지스트 도포·베이크, 광학 영상 형성, 노광 후 반응, 현상·린스·건조, 하드마스크 전사와 식각 후 CD 보정까지가 하나의 패턴 형성 흐름이다. 공정 결과는 선폭(CD), overlay, line-edge roughness(LER), line-width roughness(LWR), 초점·노광 공정창, 브리지·미싱·붕괴 결함으로 평가한다.

## 해상도와 공정창

Rayleigh 관계의 대표 형태는 CD ≈ k₁λ/NA, 초점심도 DOF ≈ k₂λ/NA²다. 파장 λ를 줄이거나 개구수 NA를 높이면 해상도 잠재력은 커지지만 초점심도와 마스크·레지스트·웨이퍼 topography 허용도가 줄어든다. k₁과 k₂는 광학만의 상수가 아니라 마스크, 조명, OPC, resist, 패턴 종류와 공정 보정이 합쳐진 축약값이다. 식을 노드명, 설계 선폭 또는 양산 CD의 직접 계산식으로 쓰면 안 된다.

부분 코히어런트 조명, 편광, mask 3D 효과, flare, aberration, 산란과 resist의 광화학은 실제 이미지와 aerial image를 다르게 한다. OPC와 source-mask optimization은 의도한 에지 위치가 공정 후 형상으로 인쇄되도록 마스크 데이터를 역으로 변형한다. 단일 CD 대신 focus–exposure matrix, MEEF(mask error enhancement factor), process-window와 pattern-dependent bias를 분석한다.

## 레지스트 화학과 현상

화학증폭형 레지스트(CAR)는 광산발생제가 노광으로 산을 만들고, post-exposure bake(PEB) 동안 deprotection 반응이 확산·증폭되어 용해도 대비를 만든다. 산 확산 길이가 길어지면 감도는 얻을 수 있지만 영상 경계가 흐려질 수 있으며, 노광·PEB·현상 상호작용은 LER, bridge, scum, footing과 collapse로 나타난다. 비화학증폭 또는 금속산화물 레지스트(MOR)는 다른 광흡수·반응·식각내성을 제공하지만 오염 허용성, 결함, outgassing과 공정 통합이 별도 문제다.

현상은 레지스트의 반응만이 아니라 분자량 분포, 보호기 균일성, 용매 침투, 계면 젖음, 용해 억제·촉진과 rinse 건조가 결합한 경계 형성 과정이다. 패턴 축소 시 capillary force가 작은 패턴을 무너뜨릴 수 있어 resist 높이·기계적 물성·line aspect ratio를 같이 다룬다.

## EUV의 광자 통계와 확률 결함

EUV는 13.5 nm 광을 반사형 다층막 거울과 진공 광학 경로로 사용한다. 광자 에너지가 커도 웨이퍼에 도달하는 광자 수, 흡수, 2차전자 생성, 레지스트 구성 성분의 확률적 분포는 유한하다. photon shot noise와 화학적·재료적 불균일이 결합해, 평균 dose와 평균 CD가 정상처럼 보여도 특정 위치에서 미싱 홀, 브리지, line break가 드물게 나타날 수 있다. 이를 stochastic failure라고 부른다. 확률 결함은 광학 해상도 한계와 구분해야 한다.

dose를 높이면 통계 변동을 낮출 가능성이 있으나 throughput과 광자/레지스트 상호작용, 재료 민감도와 공정창 사이에 교환관계가 생긴다. 레지스트 박막화는 패턴 붕괴와 식각 전사를 돕지만 광흡수, 확률 결함, 하부막과의 접착·에칭 내성 문제를 키울 수 있다. 따라서 EUV 최적화는 감도, 해상도, 거칠기, 결함과 생산성을 함께 비교하는 RLS trade-off다.

## 계측과 원인 분해

CD-SEM은 패턴 치수를 직접 샘플링하지만 charging, edge-detection과 측정 recipe의 편향이 있다. scatterometry는 집단 구조를 빠르게 추론하지만 모델 가정과 parameter correlation에 좌우된다. overlay metrology는 표식의 상대 위치를 측정하며 실제 제품 패턴의 변형을 그대로 대변하지 않을 수 있다. 결함검사는 미싱/브리지 같은 희귀 사건에서 inspection sensitivity와 classification false positive를 함께 기록해야 한다.

결함 위치를 설계 패턴·마스크 좌표·노광 field·웨이퍼 좌표와 맞추고, 같은 위치를 식각 후 검사해 레지스트 인쇄 결함과 전사 결함을 나눈다. 양산 공개자료는 해당 기업·시점의 발표로 한정하고, 전체 산업의 성숙도를 단정하지 않는다.

## 참고 자료

- [ASML, Rayleigh criterion](https://www.asml.com/en/technology/lithography-principles/rayleigh-criterion)
- [Kazazis 외, Extreme ultraviolet lithography, Nature Reviews Methods Primers (2024)](https://www.nature.com/articles/s43586-024-00361-z)
- [IEEE IRDS 2024 Lithography](https://irds.ieee.org/images/files/pdf/2024/2024IRDS_LITHO.pdf)
- [ASML, EUV lithography systems](https://www.asml.com/en/products/euv-lithography-systems)

초안 기준일: 2026-10-07. 공개 성능 예시는 공급사·논문이 밝힌 조건에 귀속하며, 공정창 수치나 수율을 임의 일반화하지 않는다.
