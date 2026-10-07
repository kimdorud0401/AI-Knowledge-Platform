# EDS·웨이퍼 선별·수율 통계의 해석

## 검사 수율은 공정 수율과 다르다

웨이퍼 테스트 또는 EDS는 package 이전에 die별 전기 특성을 측정해 pass/fail 또는 bin 정보를 만든다. 수율이라는 말에는 line yield, parametric/e-test yield, wafer-sort yield, final test yield, package yield 등 서로 다른 분모·판정시점이 있다. 문서에는 무엇을 분모로 했는지, 어떤 die를 측정했는지, 재시험·repair·redundancy 처리와 bin 기준을 먼저 적어야 비교가 가능하다.

Probe card의 needle 또는 MEMS contact는 wafer pad와 접촉하고 tester ATE는 전압·전류·타이밍·논리 패턴을 적용한다. 접촉 저항, overdrive, pad contamination, touchdown mark, 온도 안정화, tester channel correlation은 재현성과 오판에 영향을 준다. 기능시험은 전체 동작을 강하게 평가할 수 있지만 시간과 test access가 제한되고, parametric 구조 시험은 원인 분석에 더 직접적일 수 있으나 회로 기능 전체를 보증하지 않는다.

## 웨이퍼 맵과 fail bin

각 die의 좌표, pass/fail, fail signature, 측정값, tester/prober site, retest 차수를 함께 보존하면 중심·가장자리·field·반복 패턴과의 공간 상관을 볼 수 있다. 웨이퍼 edge 불량은 공정 문제일 수도 있지만 probe contact, notch 방향, edge exclusion, 열분포 또는 map 좌표 변환 문제일 수 있다. bin별로 패턴을 만들고 die 수만 세는 것보다, 시험 프로그램 버전·한계값·측정 조건을 버전 관리해야 한다.

Golden die 또는 known-good-die(KGD)는 특정 downstream 조립에 사용하기에 충분한 선별근거를 가진 die를 뜻한다. 선별의 시험 범위와 커버리지, burn-in·stress 여부가 고객·제품·적층 비용에 따라 다르므로 “KGD”가 모든 latent defect를 제거한다는 뜻은 아니다.

## 수율 모델의 가정

임의 독립 killer defect 밀도 D₀가 균일하다고 가정하면 die area A에서 Y ≈ exp(−D₀A)를 얻는 단순 포아송 근사가 가능하다. 이 모델은 결함 군집, wafer spatial drift, parameter-limited yield, redundancy, repair, multi-patterning, design sensitivity와 검사 미검출을 포함하지 않는다. 군집이 있으면 동일 평균 D₀에서도 die별 불량 분포와 수율이 달라질 수 있다. 수율의 역산 결과만으로 결함 원인을 확정하지 않는다.

관측된 불량률은 물리적 공정의 잠재 불량률과 검사 검출률·판정 기준·sampling·재시험이 합성된 결과다. 결함검사 sensitivity를 바꾸면 “결함 증가”처럼 보일 수 있으므로 검출 recipe의 calibration과 false call rate도 보관해야 한다.

## 전기 테스트와 물리 계측의 연결

Wafer Acceptance Test(WAT)와 PCM은 lot/process monitor에 형성된 트랜지스터·저항·콘덴서 구조의 parametric 특성을 확인한다. EDS는 제품 die를 선별한다. 두 자료의 좌표·lot·공정 route를 연결하면 공정 knob 변화가 전기 파라미터와 die yield에 미치는 영향을 분해할 수 있다. 하지만 제품 회로와 monitor 구조는 면적·레이아웃·응력·국소 loading이 다를 수 있어, WAT가 die의 모든 동작을 대신하지 않는다.

SPC의 관리한계는 공정의 자연 변동을 보고 만들고, 제품의 규격 한계와 혼동하지 않는다. Cpk 같은 지표는 분포 형태와 안정성 가정을 확인한 후 해석해야 한다. 안정하지 않은 drift나 mixture 분포에 평균·표준편차 하나를 적용하면 위험을 숨길 수 있다.

## 참고 자료

- [IEEE IRDS 2024 Yield Enhancement](https://irds.ieee.org/images/files/pdf/2024/2024IRDS_YE.pdf)
- [Advantest, wafer prober systems](https://www.advantest.com/en/products/component-test-system/prober/)
- [IEEE, physics-informed semiconductor parametric yield prediction (2025)](https://ieeexplore.ieee.org/document/10935067/)
- [Samsung Semiconductor, EDS 공정](https://semiconductor.samsung.com/kr/support/tools-resources/fabrication-process/eight-essential-semiconductor-fabrication-processes-part-8-eds-electrical-die-sorting-for-the-perfect-chips/)

초안 기준일: 2026-10-07. 실제 lot 수율, 고객별 limit, test program과 특정 제품의 bin 정의는 공개 자료만으로 추정할 수 없다.
