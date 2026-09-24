# 장애 대응: ASM 디스크 미발견·disk group mount 실패

**사례 유형:** ASM 관리자 문서의 발견/실패 동작에서 만든 운영 runbook입니다.

## 진단 순서

1. 두 노드의 array masking/zoning·WWID·LUN 수와 Solaris path 상태를 비교합니다.
2. `mpathadm list lu`, `cfgadm -al`, `fcinfo hba-port`와 OS/FMA·SAN 로그로 경로 장애를 확인합니다.
3. 각 노드 ASM instance에서 `V$ASM_DISK`의 `PATH`, `HEADER_STATUS`, `MODE_STATUS`, `STATE`, `MOUNT_STATUS`와 ASM discovery string을 비교합니다.
4. ASM alert에서 최초 missing disk, disk group mount 시도, I/O 오류, disk repair timer를 찾습니다.
5. 정상 disk가 단순 discovery string 변경으로 숨은 것인지, WWID가 바뀌었거나 LUN이 실제로 단절됐는지 구별합니다.

## 원인별 조치

- **케이블/컨트롤러/path 한 개만 이상**: storage layer를 복구하고 양 노드 path 복구를 확인한 뒤 ASM online/repair 절차를 해당 버전 매뉴얼대로 수행합니다.
- **ASM discovery string/권한 불일치**: 모든 노드의 parameter·OS owner/group·장치 경로를 동일 기준과 비교합니다. 권한 변경은 대상 ASM 후보 LUN만, 승인된 persistent naming 절차로 합니다.
- **장치 영구 손실**: failure group/redundancy/available free capacity와 disk repair time을 확인합니다. 승인된 replacement/drop/rebalance 계획이 필요합니다.
- **다중 failure group 동시 단절 또는 external redundancy**: disk group metadata와 data copy가 사라질 수 있습니다. FORCE mount/drop를 금지하고 Oracle Support 및 storage/백업 복구 경로로 에스컬레이션합니다.

`MOUNT FORCE`는 모든 문제가 해결되는 복구 명령이 아닙니다. ASM 문서상 누락 disk가 offline으로 남고 repair timer 경과 후 자동 drop/rebalance가 일어날 수 있습니다. 실제 redundancy와 복구시간을 판단한 뒤에만 전문가 승인을 받아 검토합니다.

## 복구 확인

OS가 모든 기대 path를 보고, 모든 노드가 예상 ASM MEMBER 디스크를 찾고, disk group이 마운트되고, `OFFLINE_DISKS=0`, rebalance 완료 및 미러 수준 회복, DB service 안정 상태를 확인합니다.

## 출처

- [ASM 디스크 검색·마운트·I/O 실패 대응](https://docs.oracle.com/cd/E11882_01/server.112/e18951/asmdiskgrps.htm)
- [ASM 관리자 안내](https://docs.oracle.com/cd/E11882_01/server.112/e18951/toc.htm)
- [Oracle의 ASM outage impact 표](https://docs.oracle.com/cd/E11882_01/server.112/e10803/outage.htm)

