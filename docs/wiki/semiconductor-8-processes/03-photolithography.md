# 포토리소그래피와 패턴 형성

## 설계 데이터에서 레지스트 패턴까지

포토리소그래피는 마스크/레티클과 광학계를 통해 설계 패턴을 감광막(photoresist, PR)에 영상화하는 공정군이다. 일반적인 모듈은 웨이퍼 표면 준비와 탈수, 접착 촉진, PR 도포, 사전 베이크, 정렬·초점, 노광, 노광 후 베이크(PEB), 현상, 린스·건조, 패턴 계측·검사 순으로 구성될 수 있다. 실제 순서·재료는 양성/음성 레지스트, DUV/EUV, 단층/다층 레지스트와 하드마스크 구조에 따라 달라진다.

광학 노광만으로 식각이나 도핑을 완료하는 것은 아니다. PR의 용해도 변화를 현상으로 패턴화하고, 그 형상을 하드마스크·하부막으로 전사한 뒤 PR을 제거한다. 리소그래피의 성공은 레지스트가 기판에 잘 붙는지, 현상 후 잔류/브리지/붕괴가 없는지, 식각 후에도 원하는 CD(critical dimension)와 측벽이 남는지까지 포함한다.

## 해상도와 초점 심도

원형 개구 근사에서 투영 리소그래피의 최소 CD는 흔히 Rayleigh 형태로 요약된다.

`CD ≈ k₁ λ / NA`,    `DOF ≈ k₂ λ / NA²`

`λ`는 노광 파장, `NA`는 개구수, `k₁`·`k₂`는 조명 조건, 마스크, 레지스트, 공정 보정과 허용 기준을 묶은 요소다. 이 식은 방향성을 제공하지만 실제 패턴 충실도나 수율을 단일 숫자로 예측하지 않는다. NA를 높이면 더 작은 피처를 분해할 수 있으나 초점 심도가 감소해 웨이퍼 비평탄도, 막 두께, 척 상태, 높이 변동에 대한 허용도가 좁아질 수 있다. OPC, 위상 시프트 마스크, 편광·조명 형상 최적화, 계산 리소그래피, 다중 패터닝은 광학계의 단순 해상도 한계를 보완한다.

193 nm ArF 액침 노광은 굴절률 높은 액체를 렌즈와 웨이퍼 사이에 넣어 NA를 높인다. EUV는 13.5 nm 광을 사용하되 대부분의 재료가 흡수하므로 투과 렌즈 대신 다층 반사경, 반사 마스크, 진공 광로를 사용한다. EUV는 광원 출력·광학 오염·마스크 결함·레지스트의 광자 통계가 함께 수율과 생산성을 제한한다. High-NA EUV는 NA를 0.33에서 0.55로 높여 해상도를 개선하지만 더 얕은 초점 심도, 마스크/필드 설계, 공정 비용과 생태계 준비가 동반 과제다.

## 레지스트의 화학과 확률적 결함

화학증폭형 레지스트(CAR)는 광산 발생제(PAG)가 노광에 반응해 산을 만들고, PEB 동안 산 촉매 반응으로 고분자의 보호기를 바꾸어 현상액에서의 용해도를 변화시킨다. 산 확산은 감도와 선폭거칠기(LER/LWR)를 함께 바꾸므로, 분자 크기·PAG 분포·보호기 반응·막 두께·베이크 온도·시간의 공동 최적화가 필요하다. 비-CAR 및 금속 산화물 레지스트 등 대안은 EUV 흡수·식각 내성·해상도에 다른 장단점을 가진다.

EUV 노광에서 흡수 광자와 레지스트 분자의 수가 유한하고 화학 반응도 확률적이므로, 동일한 명목 레시피에서도 브리지, 누락된 접촉구, 핀치, 선 끝 후퇴 같은 국소 결함이 생길 수 있다. 평균 CD가 규격 안이어도 드문 치명 결함의 웨이퍼당 발생률이 높은 제품 수율에 문제를 만들 수 있다. 감도·해상도·거칠기·결함 밀도 간의 trade-off를 다루며 단순히 dose를 낮추거나 높이는 것이 항상 개선은 아니다.

## 정렬·오버레이와 공정 통제

Overlay는 서로 다른 마스크 층 사이의 위치 차이다. 웨이퍼·레티클 정렬, 확대/회전, 렌즈 왜곡, 척 변형, 열 이력, 막 응력, 웨이퍼 edge profile과 장비 오차가 기여한다. 한 패턴의 CD/overlay를 독립적으로 최적화하기보다 이전층의 측정과 다음 식각 후 전기적 결과를 연결해야 한다.

주요 계측은 광학 overlay 타깃, CD-SEM, 산란계/회절 기반 CD·프로파일 계측, 레지스트 결함 검사다. CD-SEM은 국소 해상도가 높지만 표본화율·충전·전자빔 손상·측정 편향을 고려해야 한다. 광학 계측은 빠르지만 타깃의 대리성이 실제 소자 패턴과 다를 수 있다. 인라인 표본 계측과 공정 장비 센서·가상계측을 결합하는 이유다.

## 미세화와 설계–제조 공동 최적화

EUV는 DUV 다중패터닝에서 필요했던 일부 공정 분할을 줄일 가능성이 있지만, 모든 층을 EUV로 바꾸는 것이 경제적이거나 수율상 최적은 아니다. DUV 다중패터닝, EUV single patterning, High-NA 선택 적용은 층별 피치·설계 복잡도·필드 크기·overlay·레지스트 결함·노광 비용을 비교해 선택한다. 2026년 9월 ASML/Intel 발표는 Intel이 일부 레이어에서 High-NA를 제품 제조에 사용하고 있다고 보고하지만, 이는 업체별 특정 제품·레이어에 관한 발표이지 업계 전반의 도입 완료를 뜻하지 않는다.

## 출처와 더 읽기

- [ASML, Rayleigh criterion](https://www.asml.com/en/technology/lithography-principles/rayleigh-criterion)
- [ASML, EUV lithography systems](https://www.asml.com/en/products/euv-lithography-systems)
- [ASML, EUV lenses and mirrors](https://www.asml.com/en/technology/lithography-principles/lenses-and-mirrors)
- [Nature Reviews Methods Primers, Extreme ultraviolet lithography (2024)](https://www.nature.com/articles/s43586-024-00361-z)
- [IEEE IRDS 2024 Lithography](https://irds.ieee.org/images/files/pdf/2024/2024IRDS_LITHO.pdf)
- [삼성전자 반도체, 포토리소그래피](https://semiconductor.samsung.com/kr/support/tools-resources/fabrication-process/eight-essential-semiconductor-fabrication-processes-part-4-photolithography-laying-the-blueprint/)
- [ASML, Intel High-NA EUV collaboration update (2026-09-08)](https://www.asml.com/en/news/press-releases/2026/intel-foundry-and-asml-collaborate-to-accelerate-industry-readiness-for-high-na-euv)
