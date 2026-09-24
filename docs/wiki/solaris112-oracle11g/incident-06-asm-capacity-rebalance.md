# 장애 대응: ASM 공간 부족·rebalance 지연·reduced redundancy

## 증상

DB 파일 생성/확장이 실패하거나, disk group `FREE_MB`가 남아 보이는데 usable 공간이 부족합니다. 디스크가 OFFLINE/DROPPED된 뒤 rebalance가 길어져 파일 redundancy가 낮아질 수도 있습니다.

## 원인 확인

```sql
SELECT name, type, total_mb, free_mb, required_mirror_free_mb,
       usable_file_mb, offline_disks
FROM v$asm_diskgroup;

SELECT * FROM v$asm_operation;

SELECT name, redundancy_lowered FROM v$asm_file
WHERE redundancy_lowered = 'Y';
```

`FREE_MB`는 미러 복구에 필요한 여유나 디스크 불균형을 설명하지 못합니다. `USABLE_FILE_MB`, `REQUIRED_MIRROR_FREE_MB`, disk별 사용량, failure group, rebalance ETA와 DB workload를 함께 봅니다.

## 복구 계획

1. 남은 online failure group과 현재 복원 가능 수준을 계산하고 데이터 보호 위험을 알립니다.
2. 추가 SAN 용량을 지원된 방식으로 모든 노드에 제시하고 WWID/크기/ASM header를 검증합니다.
3. 서비스 영향과 작업시간을 승인받아 disk 추가/교체 및 ASM rebalance를 수행합니다.
4. `ASM_POWER_LIMIT`/명령 POWER를 높이는 경우 DB latency와 I/O queue를 함께 보고 단계적으로 조정합니다.
5. rebalance 완료, disk group usable space, `REDUNDANCY_LOWERED`, DB 파일 확장, 경보 해제를 확인합니다.

필수 여유 없이 임의로 디스크를 drop하거나 disk group 재생성하지 않습니다. 모든 파일을 보호할 용량이 없으면 손실 위험을 명시하고 데이터베이스/스토리지 용량 증설 또는 backup/Data Guard 복구 선택지를 운영 책임자와 결정합니다.

## 출처

- [Oracle ASM 용량과 REQUIRED_MIRROR_FREE_MB](https://docs.oracle.com/cd/E11882_01/server.112/e18951/asmdiskgrps.htm)
- [Oracle ASM outage와 disk failure 영향](https://docs.oracle.com/cd/E11882_01/server.112/e10803/outage.htm)

