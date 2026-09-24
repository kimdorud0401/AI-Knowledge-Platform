# ASM 디스크 추가·제거·리밸런스

## 작업 전 체크

1. 변경 승인과 스토리지 티켓을 확인하고 WWID, 크기, path, 예상 disk group을 두 명이 대조합니다.
2. 모든 RAC node에서 신규 LUN 가시성·WWID·경로 수·권한·ASM discovery 결과가 동일한지 확인합니다.
3. ASM의 header status와 group name을 확인해 기존 MEMBER 디스크/다른 그룹 디스크가 아님을 확인합니다.
4. rebalance 여유 공간과 I/O 영향, 현재 `V$ASM_OPERATION`, DB workload, 복구 가능한 백업을 기록합니다.

## 추가 및 상태 확인

ASM 11g 문법에 맞는 사전 승인 SQL로 디스크를 추가하고 이름/failure group을 명시한 경우 구성표를 업데이트합니다. ASM alert와 다음 뷰를 폴링합니다.

```sql
SELECT * FROM v$asm_operation;
SELECT name, state, type, free_mb, required_mirror_free_mb, usable_file_mb,
       offline_disks FROM v$asm_diskgroup;
```

리밸런스 `POWER` 증가는 I/O와 CPU 영향을 키울 수 있습니다. 예측 완료 시간·업무 지연을 관찰하면서 승인된 범위 안에서 조정합니다.

## 제거/교체

장애 LUN이 일시적 경로 손실인지 영구 장치 장애인지 먼저 판정합니다. 복구 가능한 경로 장애면 장치를 복구해 `ONLINE`하고 ASM의 repair timer/상태를 확인합니다. 교체가 확정된 경우에만 계획된 `DROP DISK` 및 새 LUN 추가 절차를 해당 릴리스 매뉴얼로 수행합니다. drop 완료와 rebalance 완료 전 후속 LUN 작업을 겹치지 않습니다.

## 중지 조건

`FREE_MB`가 있어도 `USABLE_FILE_MB`가 부족하거나 `REQUIRED_MIRROR_FREE_MB`보다 usable 여유가 작으면 중지합니다. 기존 ASM 헤더·경로 불일치·여러 failure group 동시 장애가 있으면 강제 mount/drop 금지입니다.

## 출처

- [ASM 디스크 관리 및 리밸런스](https://docs.oracle.com/cd/E11882_01/server.112/e18951/asmdiskgrps.htm)
- [ASM disk discovery](https://docs.oracle.com/cd/E11882_01/server.112/e18951/asm.htm)

