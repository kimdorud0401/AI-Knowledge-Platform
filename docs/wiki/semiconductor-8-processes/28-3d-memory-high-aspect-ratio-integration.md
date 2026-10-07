# 3D 메모리의 고종횡비 구조: NAND 채널 홀과 DRAM capacitor

## 수직 구조가 만드는 공통 난제

3D NAND는 메모리 셀을 수직으로 적층하고, 긴 channel hole·gate stack·staircase contact를 만든다. DRAM은 작은 면적에서 충분한 정전용량을 확보하기 위해 고종횡비 저장 커패시터와 고유전율 절연막에 의존한다. 구조와 전기 원리는 서로 다르지만, 공정 관점에서는 깊은 feature 내 재료 공급, 식각 형상, 막 conformality, 응력, 잔류물 제거와 깊이별 계측이라는 공통 제약이 있다.

## 3D NAND: 반복층·채널 홀·staircase

수백 층급 3D NAND 구조에서는 반복 증착된 절연체·희생층 또는 게이트 재료 적층의 누적 두께와 응력 관리가 중요하다. 채널 홀은 깊어질수록 가스 전달과 부산물 배출이 제한되고, 식각 bowing/taper/waist, 비틀림, wafer 위치별 깊이 균일도 차가 커질 수 있다. 채널막, 전하저장막, blocking dielectric의 연속성은 hole top·middle·bottom에서 달라질 수 있으므로 상단 단면만으로 구조 완성을 추론하지 않는다.

Staircase는 각 word line level에 landing할 contact 구조를 형성한다. 층 수, 계단 폭, etch sequence, overlay, 깊이별 landing margin, contact 저항과 open/short가 서로 연동한다. 고종횡비 식각의 endpoint와 layer-to-layer 변동은 최종 셀 성능·repair·수율에 전달된다.

## DRAM: 커패시터 표면적과 막 품질

DRAM 저장 커패시터는 형상으로 표면적을 확보하고, 절연막의 유전율과 두께를 이용해 셀 capacitance와 leakage의 균형을 맞춘다. 높은 aspect ratio에서 ALD의 self-limiting chemistry는 전극·유전체를 conformally 형성하는 데 유리할 수 있으나, 전구체 흡착의 포화시간·nucleation delay·부산물 제거와 top/bottom 조성 균일도가 성능을 좌우한다. 유전체를 얇게 할수록 누설·신뢰성·계면 결함의 민감도가 증가한다.

전극 재료와 유전체 계면의 work function, oxygen vacancy, dipole, crystallization, thermal budget는 capacitance–leakage trade-off를 바꾼다. 단순 평행판 C=εA/t는 유효면적과 가장자리 전계·3D fringing을 충분히 설명하지 못하는 근사다. 셀 간 분포와 retention·refresh, disturb, 전압 의존 누설을 실사용 조건으로 평가한다.

## 깊이별 공정창과 진단

깊은 구조는 wafer 평균 두께나 blanket film 데이터만으로 바닥부의 품질을 추론하기 어렵다. 고종횡비 구조의 공정 검증에는 단면 SEM/TEM, X-ray/광학 기반 구조 분석, film composition·전기적 chain, top/middle/bottom 위치 표본을 포함한다. 각 기법의 표본추출 편향과 destructive analysis의 수를 기록한다. 동일한 pattern의 edge와 center, dense/isolated 구조를 구별해야 loading을 해석할 수 있다.

공정 원인 분석에서는 deposition conformality, etch profile, clean residue, CMP topography, lithography overlay의 연쇄를 본다. 개별 step이 nominal spec에 들어도 누적 편차로 staircase landing이나 channel hole bottom 연결이 실패할 수 있기 때문이다.

## 참고 자료

- [Samsung Semiconductor, V10 3D NAND 공개 기술 설명 (FMS 2026)](https://semiconductor.samsung.com/kr/news-events/tech-blog/fms-2026-3d-nand-innovation-award-v10-bv-nand-pushing-the-boundaries-of-ai-storage-beyond-400-layers/)
- [ALD conformality review](https://doi.org/10.1063/1.5060927)
- [IEEE IRDS 2024 More Moore](https://irds.ieee.org/images/files/pdf/2024/2024IRDS_MM.pdf)
- [IEEE IRDS 2024 Metrology](https://irds.ieee.org/images/files/pdf/2024/2024IRDS_MET.pdf)

초안 기준일: 2026-10-07. 업체 공개 NAND layer count는 업체 발표의 구조 명칭이며, 경쟁사와 공정 세대 간 직접 비교 가능한 동일 지표가 아니다.
