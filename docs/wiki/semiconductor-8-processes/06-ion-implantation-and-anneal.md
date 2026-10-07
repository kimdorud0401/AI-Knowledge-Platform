# 이온주입과 활성화 열처리

## 이온주입은 농도 프로파일과 결정 손상을 동시에 만든다

이온주입은 도펀트 이온을 생성·질량 선택·가속해 웨이퍼에 충돌시키고, 마스크/산화막을 통해 목표 영역과 깊이에 주입하는 공정이다. 붕소는 p형, 인·비소 등은 n형 도핑에 흔히 쓰이지만 원소의 전기적 역할은 반도체 재료와 격자 내 자리·활성화 상태에 좌우된다. 주입량(dose, 면적당 이온 수)은 총 도펀트 양을, 에너지는 평균 침투 깊이를 크게 좌우한다. 빔 전류와 시간·웨이퍼 스캔은 처리량과 공간 균일도에 영향을 준다.

결정이 무질서하고 저농도인 근사에서 깊이 프로파일은 projected range `R_p`와 종방향 straggle `ΔR_p`를 가진 분포로 근사할 수 있다. 실제 프로파일은 이온/기판 질량과 에너지, 표면막, 결정 방향, 입사각, 농도·충돌 연쇄, 웨이퍼 온도에 따라 비대칭·긴 꼬리·비정질층을 나타낼 수 있다. 결정의 열린 결정축을 따라 이온이 깊게 진행하는 channeling은 원치 않는 깊은 꼬리를 만들 수 있으며, 기울기·회전·screening layer·pre-amorphization implant 등으로 제어한다.

## 손상·활성화·열예산의 절충

충돌 cascade는 격자 원자를 변위시키고 vacancy·interstitial·결함 집합체 또는 비정질 영역을 만들 수 있다. 주입 직후 모든 도펀트가 전기적으로 활성인 것은 아니다. 어닐링은 격자 회복과 치환 자리 활성화를 돕지만 도펀트 확산·응집·비활성화, 접합 심화, 계면 재분포와 재료 상변화를 동반할 수 있다.

저에너지 붕소 주입은 얕은 접합을 만들 수 있지만 결정 채널링과 열처리 중 transient enhanced diffusion(TED)에 민감하다. TED는 주입으로 과잉 격자간 원자 등이 생겨 초기 열처리 동안 도펀트 확산이 평형 예측보다 빠르게 나타나는 현상이다. NIST 연구는 SIMS와 TEM 분석을 이용해 저에너지 붕소 프로파일과 손상 회복을 연구했으며, 주입·열처리를 분리된 독립 공정으로 보지 말아야 함을 보여준다.

퍼니스 어닐은 긴 열이력과 높은 균일도를 줄 수 있고, RTA·spike·flash·레이저 어닐은 짧은 고온 이력으로 활성화와 확산 억제를 함께 노린다. 어느 방식이 우월한지는 접합 깊이·활성화율·결함·웨이퍼 대면적 온도 분포·금속/절연막 열 제한으로 정한다. 서로 다른 제품의 세부 온도·시간 레시피는 공개 자료만으로 일반화할 수 없다.

## 3차원 구조와 방향성 주입

평면 구조에서 fin·nanosheet·트렌치로 옮겨가면 각도별 차폐, fin 옆면 도핑, shadowing, 국소 장전, 표면 손상과 어닐 확산이 복잡해진다. 회전·다중 각도 주입, 고각 주입, plasma doping/저에너지 주입 등 옵션은 구조별로 다른 균일도·손상·도즈 제어를 제공한다. GAA와 3D NAND에서는 열 민감 재료 및 형상 제약 때문에 in-situ 도핑 에피택시와 선택적 공정 등 대안이 함께 고려될 수 있다.

## 측정 및 실패 분석

- **SIMS**는 원소 농도의 깊이 프로파일에 강하지만 전기적 활성 농도를 직접 뜻하지 않는다.
- **시트 저항/4점 프로브**는 통합된 전도 응답을 보지만 프로파일과 활성화 원인을 한 번에 분해하지 못한다.
- **SRP·ECV·Hall 등**은 재료·깊이·측정 영역에 따라 활성 캐리어 정보를 보완한다.
- **TEM·RBS/채널링·X선**은 손상·결정성 분석에 쓰이나 표본 범위·파괴성·해석 가정을 가진다.
- **접합 누설·항복·문턱전압**은 공정의 최종 전기 영향을 제품 구조에서 검증한다.

주입 불량은 dose/에너지 편차, 빔 얼라인먼트, wafer charging, 마스크 차폐, channeling, 빔 오염으로 분류하되, 측정기·샘플링 편향과 열처리 후 프로파일을 교차 검증한다.

## 출처와 더 읽기

- [NIST, Transient Enhanced Diffusion in Low Energy Boron-implanted Silicon](https://nvlpubs.nist.gov/nistpubs/Legacy/IR/nistir5995.pdf)
- [S. Coffa et al., Improved physical models for advanced silicon device processing (2017)](https://doi.org/10.1016/j.mssp.2016.11.007)
- [삼성전자 반도체, 증착·이온주입 공정](https://semiconductor.samsung.com/kr/support/tools-resources/fabrication-process/eight-essential-semiconductor-fabrication-processes-part-6-deposition-and-ion-implantation-for-the-electrical-properties/)
- [NIST Semiconductor Measurement Technology series](https://nvlpubs.nist.gov/nistpubs/Legacy/SP/nbsspecialpublication400-79.pdf)
