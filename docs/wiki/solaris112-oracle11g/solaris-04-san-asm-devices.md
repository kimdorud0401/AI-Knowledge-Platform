# Solaris SAN 다중 경로와 ASM 장치 준비

## LUN 인수

스토리지팀에서 LUN WWID, 용량, sector size, target port, zoning/LUN masking, 소유 노드, array snapshot/복제 정책을 받습니다. RAC의 모든 노드에서 **같은 공유 LUN**이 동일한 WWID와 호환 가능한 Solaris multipath 경로로 보여야 합니다. 장치명 `cXtYdZ`의 열거 순서만 믿어 ASM 식별자로 쓰지 말고, OS·스토리지 벤더가 지원하는 지속적 장치명과 ASM discovery string을 조합합니다.

## 읽기 전용 확인

```sh
cfgadm -al
fcinfo hba-port
luxadm probe
mpathadm list lu
format
```

`format`은 목록/상태 확인 용도이며 ASM 후보 LUN에 label·partition·format 변경을 하지 않습니다. Solaris 설치/드라이버 구성에 따라 사용 가능한 유틸리티가 다를 수 있으므로 해당 서버의 man page와 storage vendor guide를 확인합니다.

ASM 인스턴스에서:

```sql
SELECT path, header_status, mode_status, state, total_mb
FROM v$asm_disk ORDER BY path;
```

ASM 디스크 권한/소유권은 모든 노드에서 동일해야 합니다. Solaris의 persistent naming, device node 갱신, root/grid 그룹 설계는 플랫폼 Grid Infrastructure 안내와 array/HBA 지원 절차에 맞춰 구성합니다. Linux ASMLib/udev 전용 절차를 복사하지 않습니다.

## MPxIO 변경 주의

Solaris `stmsboot`는 FC/SAS 다중 경로를 바꾸며 device name, `/etc/vfstab`, dump 구성이 달라지고 재부팅이 필요합니다. 부트 LUN과 Oracle 공유 LUN의 경로를 기록하고, 전체 노드/경로/부팅 가능성을 검증한 유지보수 계획 없이 `stmsboot -e/-d/-u`를 실행하지 않습니다. 변경 후 모든 노드에서 LUN 수·WWID·경로가 같고 ASM이 예상 디스크를 발견하는지 확인합니다.

## 중지 조건

- 노드 간 WWID 또는 LUN 수가 다름
- 같은 LUN이 중복 경로로 보이나 multipath가 통합되지 않음
- Oracle 프로세스와 장치 접근 권한이 다름
- 기존 ASM header가 있는데 신규 LUN으로 잘못 인식됨
- storage zoning, failover, path policy를 확인하지 못함

이 경우 `CREATE DISKGROUP`, `ADD DISK`, `DROP DISK`, 디스크 초기화 명령을 하지 말고 SAN 인벤토리와 `V$ASM_DISK`를 대조합니다.

## 출처

- [Solaris 11.2 SAN과 I/O Multipathing](https://docs.oracle.com/cd/E36784_01/html/E36836/index.html)
- [Oracle Solaris용 Grid Infrastructure 설치 안내](https://docs.oracle.com/cd/E11882_01/install.112/e47805.pdf)
- [ASM 디스크 탐색 원리](https://docs.oracle.com/cd/E11882_01/server.112/e18951/asm.htm)

