# RAC/GI 일일 점검과 운영 명령

## 상태 확인 (우선 읽기 전용)

Grid 사용자 환경에서:

```sh
crsctl check cluster -all
crsctl status resource -t
olsnodes -n
crsctl query css votedisk
ocrcheck
srvctl status asm -detail
srvctl status database -d <db_unique_name>
srvctl status service -d <db_unique_name>
```

ASM SQL에서:

```sql
SELECT name, state, type, total_mb, free_mb, required_mirror_free_mb,
       usable_file_mb, offline_disks
FROM v$asm_diskgroup_stat ORDER BY name;

SELECT group_number, disk_number, name, path, header_status,
       mode_status, state, total_mb, free_mb
FROM v$asm_disk ORDER BY group_number, disk_number;
```

## 매일/주간 운영

- 서비스 엔드포인트, SCAN/VIP/listener, 서비스 배치·재시도, 최근 relocation/재시작을 확인합니다.
- ASM `OFFLINE_DISKS`, `REQUIRED_MIRROR_FREE_MB`, `USABLE_FILE_MB`, `V$ASM_OPERATION`을 경보 기준과 추세로 비교합니다.
- DB alert/ADR, CRS alert, Solaris FMA·SMF, SAN 경로 이벤트를 공통 시간 기준으로 모읍니다.
- FRA/아카이브 로그 증가, 백업 완료·실패, OCR 백업 최신성, 스토리지 지연을 점검합니다.
- 변경 전후의 CVU/클러스터 상태와 패치 inventory를 보존합니다.

## 명령 안전

`crsctl stop cluster`, `srvctl stop database`, resource relocate, ASM disk mount/drop은 읽기 전용 명령이 아닙니다. 영향 범위와 지원 절차를 확인한 후 허가된 유지보수 시간에 수행합니다. 개별 리소스 상태가 `INTERMEDIATE`라면 상태·alert/agent log를 먼저 읽고 임의로 반복 재시작하지 않습니다.

## 출처

- [Oracle RAC 11g 관리·운영](https://docs.oracle.com/cd/E11882_01/rac.112/e41960/)
- [Clusterware 상태와 진단](https://docs.oracle.com/cd/E11882_01/rac.112/e41959/toc.htm)
- [ASM 용량·디스크 그룹 운영](https://docs.oracle.com/cd/E11882_01/server.112/e18951/asmdiskgrps.htm)

