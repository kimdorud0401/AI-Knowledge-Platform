# 플라즈마 식각의 반응·이온 수송·고종횡비 한계

## 선택적 재료 제거의 물리

건식 플라즈마 식각기는 전자, 양이온, 중성 라디칼, 반응 부산물, 광자를 포함하는 비평형 기체를 만든다. RF 전기장은 전자를 가열하고 sheath 전위가 이온의 입사 에너지·방향을 정한다. 표면에서는 흡착, 화학 반응, 결합 절단, 물리적 sputtering, passivation 막 형성, 부산물 탈착이 동시에 경쟁한다. 실제 제거율과 측벽 형상은 가스 조성 하나가 아니라 플라즈마 밀도, 압력, bias 파형, 온도, 표면 상태와 로딩의 함수다.

RIE 계열의 방향성은 sheath에서 가속된 이온이 대체로 wafer 법선 방향으로 입사해 수평면의 반응막을 제거하고, 중성종의 화학 반응은 옆면과 바닥 모두에서 진행하는 결합작용으로 생긴다. 이온이 지나치게 강하면 마스크 손상, 재증착, lattice damage, 충전 손상과 선택비 악화가 생긴다. 지나치게 약하면 바닥 반응물 제거가 부족하거나 수직 프로파일이 무너질 수 있다.

## 미세 형상 의존 공정

Aspect-ratio-dependent etching(ARDE)은 개구부가 좁고 깊어질수록 반응종 전달과 부산물 배출이 어려워 바닥 식각이 둔화되는 경향을 뜻한다. microloading은 같은 wafer에서도 식각 면적 밀도 차이에 따라 종 고갈·부산물 농도·플라즈마 국소 조건이 달라지는 현상이다. aspect ratio, pattern density, feature pitch와 재료 적층은 서로 영향을 주므로 blanket wafer의 평균 식각률만으로 제품 구조를 예측할 수 없다.

측벽 passivation, polymer 형성, 입사 이온 각 분포와 표면 전하가 보우잉, 테이퍼, notch, footing, microtrenching을 만든다. 절연막 구조는 전하 축적이 중성화되지 않아 근접 형상에 전기장을 왜곡할 수 있고, conductor–dielectric 계면 근처 notch는 plasma-induced charging 또는 재료·접지 경로와 연결해 조사한다. 마스크 erosion과 selectivity는 최종 CD·높이·거칠기의 누적 오차를 바꾼다.

## ALE와 자기제한 제거의 의미

원자층 식각(ALE)의 대표 접근은 표면을 개질하는 단계와 개질층을 제거하는 단계를 분리해 매 cycle에서 제거량이 자기제한 포화에 접근하도록 하는 것이다. 열적 ALE와 plasma-assisted ALE는 활성화 방식, 이온 에너지, 선택비와 손상 경향이 다르다. 이 명칭은 모든 재료·조건에서 정확히 한 atomic plane만 제거한다는 보증이 아니다. cycle마다 제거량의 재현성, 표면 조성, 손상층, 처리량을 실험으로 확인해야 한다.

## 종료점·계측·제어

endpoint는 반사간섭, 발광분광, 질량분석, 전기 신호나 시간 기반 모델로 추정한다. 종말점 신호가 제품의 모든 위치·패턴에서 잔막 제거를 보증하지 않으므로 over-etch, 선택비, 막 두께 분포와 후속 손상을 함께 관리한다. 단면 SEM/TEM은 측벽각·잔막·재증착을 확인하고, CD-SEM·scatterometry는 표본 구조의 CD·높이 추정에 쓰인다. XPS·SIMS 등 조성 분석은 플라즈마 변질층을 추적한다.

수율 분석은 공정 챔버·wafer 위치·패턴 밀도·식각 전 CD·마스크 두께와 defect map을 연결한다. 단일 이상 현상을 곧바로 가스 문제로 단정하기보다 계측 오차, mask, 표면 오염, incoming film과 공정 recipe 상호작용을 대안 원인으로 둔다.

## 참고 자료

- [Oehrlein 외, Overview of atomic layer etching in the semiconductor industry](https://doi.org/10.1116/1.4913379)
- [Arts 외, Foundations of atomic-level plasma processing in nanoelectronics (2022)](https://doi.org/10.1088/1361-6595/ac95bc)
- [Samsung Semiconductor, 식각 공정](https://semiconductor.samsung.com/kr/support/tools-resources/fabrication-process/eight-essential-semiconductor-fabrication-processes-part-5-etching-a-circuit-pattern/)

초안 기준일: 2026-10-07. 공개된 반응 원리는 개별 장비의 독점 chamber 조건이나 안전운전 조건을 대체하지 않는다.
