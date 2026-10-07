# 박막 성장 모드와 ALD·CVD·PVD·에피택시 선택

## 막은 두께만으로 정의되지 않는다

기능성 막은 두께뿐 아니라 조성, 밀도, 결정상, 결함, 계면 화학, 응력, 표면 거칠기, 전기적 유전·전도 특성으로 정의된다. 막 형성 방식은 핵생성, 표면 확산, 반응 속도, 전구체 공급, 탈착과 기판 온도의 균형을 결정한다. 동일 재료 이름이어도 증착법과 후속 열처리에 따라 막의 전기·기계·계면 성능은 다를 수 있다.

## CVD·PVD·ALD의 공급 한계

화학기상증착(CVD)은 기상 전구체가 기판에 도달해 흡착·분해·반응하고 부산물을 배출하는 공정이다. 반응 지배 영역에서는 온도·표면 반응 속도가, 물질전달 지배 영역에서는 wafer 경계층·가스 흐름·전구체 고갈이 막 두께 균일도에 영향을 준다. 플라즈마 강화 CVD는 반응 활성화 온도를 낮출 수 있으나 이온·라디칼 손상, 수소 함량과 막 응력도 고려해야 한다.

PVD의 sputtering/evaporation은 시선 방향 전달 성분이 강해 높은 종횡비 구조 안쪽의 step coverage가 제한될 수 있다. 타깃 조성·이온 충돌·기판 bias·온도·입사각·재스퍼터링이 막 조성과 밀도를 바꾼다. ALD는 전구체 A 흡착과 purge, 반응물 B 반응과 purge를 분리해 표면 반응이 포화되는 범위를 사용한다. 이상적 조건의 성장량은 cycle 수와 성장률의 곱으로 제어되지만 nucleation delay, ligand 잔류, 불완전 purge, 전구체 열분해와 steric crowding 때문에 선형성이 깨질 수 있다.

## 고종횡비 구조의 conformality

평탄 wafer의 균일도와 3D feature 안쪽의 conformality는 다른 특성이다. 높은 sticking coefficient, 공급량 부족, pulse 노출시간 부족, 반응 부산물, 입구 소모는 깊이 방향 두께 기울기를 만든다. 열 ALD는 열적으로 움직이는 중성 전구체의 포화 반응을 사용할 수 있어 깊은 구조에 유리한 경우가 있지만, plasma-enhanced 또는 오존 공정은 재결합·radical 수명으로 깊이 방향 flux가 낮아질 수 있다. 깊이·개구·표면 재료·온도와 cycle time이 함께 설계변수다.

Area-selective ALD는 표면별 핵생성 지연이나 억제층을 이용해 특정 영역에서의 성장을 줄이려는 접근이다. 선택성은 초기 cycle에서는 높더라도 결함 site, 억제제 열화, 긴 cycle과 후속 공정으로 무너질 수 있다. 따라서 선택성은 단일 대표 이미지보다 증착 cycle 수에 따른 성장·비성장 영역의 막 두께 분포로 정량화한다.

## 에피택시와 격자 계면

에피택시는 기판의 결정 배열과 방위를 이어 단결정층을 성장한다. 전구체 분해와 표면 이동이 결정면을 선택하고, 온도·압력·가스 조성·도핑·기판 청정도는 step-flow, island nucleation, 표면 거칠기와 결함을 바꾼다. 격자상수 차이와 열팽창 차이는 변형·misfit dislocation을 만들 수 있다. SiGe, Si:C, 고농도 도핑 에피와 III–V/Si 통합은 strain, 조성 균일도, 도펀트 확산·활성화, 선택 성장 부산물 관리가 핵심이다.

## 측정과 공정 통합

두께·굴절률은 타원계측 또는 반사법, 조성·결합은 XPS, 결정상은 XRD, 국소 계면·결함은 TEM, 불순물 깊이분포는 SIMS, 저항은 4-point probe와 구조별 전기시험으로 확인한다. 각 기법은 평균·국소 범위, 모델 의존성과 표본 파괴성에서 다르다. 막 두께 지도와 전기적 wafer map을 정합해 응력·조성·계면 불량을 구분한다.

## 참고 자료

- [ASM, Atomic Layer Deposition](https://www.asm.com/our-technology-products/ald)
- [Yim 외, ALD conformality review, Applied Physics Reviews (2019)](https://doi.org/10.1063/1.5060927)
- [Puurunen 외, ALD thin films from a chemistry perspective (2023)](https://doi.org/10.1088/2631-7990/acd88e)
- [Suntola, Atomic Layer Epitaxy (1985)](https://doi.org/10.1146/annurev.ms.15.080185.001141)

초안 기준일: 2026-10-07. 공정법별 일반 경향을 재료별 정량 recipe나 conformality 보증값으로 혼동하지 않는다.
