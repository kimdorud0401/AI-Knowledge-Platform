# ASM 구조·중복도·용량 계획

## ASM 기본 계층

ASM instance는 database instance와 구분되는 Grid Infrastructure 자원이며, disk group 단위로 DB 파일을 관리합니다. ASM discovery string은 인스턴스가 접근 가능한 OS 장치 이름 집합을 지정합니다. 클러스터의 모든 ASM instance가 같은 LUN을 찾을 수 있도록 Solaris 장치 경로·권한·storage zoning을 동일하게 검증합니다.

## 중복도

- `EXTERNAL`: ASM 미러를 만들지 않습니다. 데이터 보호는 스토리지 계층이 전적으로 제공해야 하며, 디스크 I/O 실패 시 disk group이 내려갈 수 있습니다.
- `NORMAL`: 기본 2-way 미러링, 적절한 failure group 간 한 failure group 장애를 보호하는 구성이 일반적입니다.
- `HIGH`: 기본 3-way 미러링이며 서로 다른 failure group 두 곳까지 장애를 견딜 수 있도록 설계합니다.

failure group은 같은 전원/컨트롤러/트레이 등 함께 고장 날 수 있는 장치 묶음을 반영해야 합니다. 단순히 디스크마다 이름을 달리하는 것만으로 물리적 독립성이 생기지 않습니다.

## 용량

`FREE_MB`는 미러링·재복구 여유를 직접 설명하지 않으므로 `USABLE_FILE_MB`, `REQUIRED_MIRROR_FREE_MB`, `OFFLINE_DISKS`, `V$ASM_OPERATION`과 함께 봅니다. Oracle 가이드는 NORMAL에서는 가장 큰 failure group, HIGH에서는 두 개의 큰 failure group의 용량에 해당하는 복구 여유를 계획하라고 설명합니다. 실제 disk group usable 용량은 ASM 계산과 파일 template, AU, 미러링/제약을 포함해 확인합니다.

## 출처

- [ASM disk group·중복·용량 관리](https://docs.oracle.com/cd/E11882_01/server.112/e18951/asmdiskgrps.htm)
- [ASM 관리자 안내와 전체 목차](https://docs.oracle.com/cd/E11882_01/server.112/e18951/toc.htm)
- [ASM 설치·운영 기초](https://docs.oracle.com/cd/E11882_01/server.112/e10897/asm.htm)

