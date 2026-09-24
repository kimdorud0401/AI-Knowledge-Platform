# ASM 인스턴스·disk group 장애 복구

## 증상 분류

- ASM instance 자체가 내려갔는지, 특정 disk group만 내려갔는지, DB instance까지 중지됐는지 나눕니다.
- 장애 전후 CRS resource 상태와 ASM/DB alert, Solaris I/O·FMA, HBA·array path 로그를 보존합니다.
- `V$ASM_DISKGROUP`, `V$ASM_DISK`의 state, `MOUNT_STATUS`, `MODE_STATUS`, `HEADER_STATUS`, `PATH`, `OFFLINE_DISKS`를 확인합니다.
- 여러 failure group에서 disk가 사라졌는지, 정상 redundancy가 남았는지 확인합니다.

## 제한된 복구 판단

스토리지 경로가 잠시 끊겼지만 LUN과 기존 disk header가 정상이고, 그룹 metadata가 접근 가능하다는 것을 확인한 다음 해당 Solaris multipath/스토리지 장애를 먼저 고칩니다. Oracle ASM alert log와 `V$ASM_OPERATION`을 보고 기존 디스크를 재발견/온라인할 수 있는지 판단합니다.

Oracle의 `MOUNT FORCE`는 missing disk가 있는 일부 미러링 disk group을 강제로 마운트할 수 있지만, 누락 disk는 offline으로 남고 repair time이 지나면 자동 drop 및 재균형이 이어질 수 있습니다. 이 옵션은 진단·스토리지 복구를 대신하지 않습니다. 그룹 중복도/누락 failure group/복구 경로를 확인하지 못했으면 사용하지 않습니다.

외부 중복도는 ASM 미러 복사본이 없습니다. 해당 LUN 오류가 ASM에 보이면 disk group dismount와 DB 영향이 발생할 수 있어 storage array 복구·백업·Data Guard 등 전체 복구계획을 따릅니다.

## 검증

Disk group이 모든 적절한 노드에서 mount, ASM disk가 예상 `MEMBER`/`ONLINE`, rebalance가 완료, redundancy가 기준 수준으로 복원, DB 파일 read/write, RAC 서비스가 정상인 것을 확인합니다. 일시적 온라인과 데이터 보호 복원 완료를 혼동하지 않습니다.

## 출처

- [ASM mount·disk failure·redundancy 복구](https://docs.oracle.com/cd/E11882_01/server.112/e18951/asmdiskgrps.htm)
- [Oracle ASM 장애 유형과 복구 영향](https://docs.oracle.com/cd/E11882_01/server.112/e10803/outage.htm)
- [ASM MOUNT FORCE 구문과 효과](https://docs.oracle.com/cd/E11882_01/server.112/e41084/statements_1007.htm)

