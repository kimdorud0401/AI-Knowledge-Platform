# 반도체 계측의 관측성·SPC·가상 계측

## 계측은 공정을 보는 창이다

제조 공정의 실제 내부 상태는 직접 관측할 수 없는 경우가 많다. 계측기는 막 두께, 조성, 패턴 CD, 표면 particle, 결함, 저항과 전기적 특성 중 일부만 제한된 정확도와 공간 표본으로 관측한다. 공정관리에서 관리하는 관측값을 latent material state와 같다고 취급하면 안 된다. 계측의 해석 모델, calibration, repeatability, reproducibility, sampling, detection limit와 measurement uncertainty를 공정 변수처럼 문서화한다.

Scatterometry는 광학 신호를 구조 모델에 맞춰 CD·높이·sidewall을 추론한다. ellipsometry는 편광 변화를 광학 상수와 막 두께 모델로 변환한다. CD-SEM은 이미지 edge를 검출하고, XRR은 막의 전자밀도·두께 profile을 분석한다. SIMS는 이온 sputter와 2차 이온 검출을 통해 원소 깊이분포를 얻는다. 각 방식은 비파괴성, 속도, 공간 해상도, 표본 크기와 모델 의존성이 달라 서로 대체 관계가 아니다.

## SPC와 공정 capability

관리도는 공정이 시간에 따라 통계적으로 안정한지 확인하고, 규격한계는 고객·설계가 허용하는 품질 경계를 뜻한다. 관리한계와 규격한계를 동일한 선으로 사용하지 않는다. Xbar-R, I-MR, EWMA/CUSUM은 데이터 빈도, 자기상관, subgroup 설계와 작은 drift의 중요도에 따라 선택한다. Cpk는 규격 중심과 안정된 분포 가정하의 공정 산포를 요약한다. 혼합 분포, 비정규 꼬리, lot 간 shift 또는 불안정 drift에 단일 Cpk를 적용하면 불량 꼬리를 가릴 수 있다.

공정 레시피 변수와 측정 결과의 상관은 원인 증거가 아니다. 실험계획법은 상호작용, block, wafer 위치, 장비 chamber와 원자재 lot를 통제해 인과 가설을 검증한다. 수백 개의 recipe feature를 회귀에 투입하면 다중공선성과 데이터 누수가 생길 수 있으므로 대상 측정의 생성 시점, 제품 구조, 운전변경과 검사 버전을 분리한다.

## 가상 계측과 drift

Virtual metrology(VM)는 장비 센서 trace, recipe, chamber 상태와 이전 wafer 데이터를 이용해 직접 계측이 없거나 늦은 wafer의 품질값을 예측하는 접근이다. VM은 측정을 대체하는 것이 아니라 측정 샘플링 사이의 상태를 추정해 이상 탐지를 앞당길 수 있다. 모델 입력의 시점과 추정 대상이 명확해야 한다. 목표값의 사후 정보나 같은 wafer에서만 얻는 센서를 입력에 넣으면 현장 추론 시 재현되지 않는 leakage가 생긴다.

장비 PM, 부품 교체, recipe 변경, wafer/product mix, 계측기 calibration, chamber seasoning은 data distribution을 바꾼다. 모델 monitoring은 prediction residual, calibration drift, coverage, abstention rate, metrology 재측정 결과를 추적해야 한다. 예측 오차가 커지면 모델 출력을 관리 조치에 사용하지 않고 직접 측정과 원인분석으로 돌아가는 fallback이 필요하다.

## 결함·수율과 인과 근거

결함 지도와 전기 wafer map을 비교할 때 wafer notch 기준, die pitch, field 반복, scan coordinate 변환을 맞춰야 한다. 공간 군집은 공정 원인의 단서일 뿐, tool/chamber/reticle/probe 중 어느 경로인지 확정하지 않는다. 판정은 독립 계측, route history, FA 단면과 통제된 DOE로 강화한다. 낮은 검사 감도는 관측된 결함 밀도를 낮춰 보이게 만들고, false call 제거는 지도 모양을 바꾸므로 검사 recipe 버전도 provenance에 포함한다.

## 참고 자료

- [IEEE IRDS 2024 Metrology](https://irds.ieee.org/images/files/pdf/2024/2024IRDS_MET.pdf)
- [IEEE IRDS 2024 Yield Enhancement](https://irds.ieee.org/images/files/pdf/2024/2024IRDS_YE.pdf)
- [Virtual metrology 접근 리뷰](https://doi.org/10.1016/j.eswa.2010.08.040)
- [NIST, semiconductor measurement research](https://www.nist.gov/programs-projects/semiconductor-metrology)

초안 기준일: 2026-10-07. 자동 예측은 fab 품질 시스템의 승인된 계측·SPC·변경관리 절차를 대신하지 않는다.
