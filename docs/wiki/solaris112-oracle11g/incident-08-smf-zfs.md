# 장애 대응: Solaris 서비스 maintenance 또는 ZFS root/storage 경고

## SMF 서비스 문제

`svcs -xv`, `svcs -l <FMRI>`, `svcs -L <FMRI>`로 원인·의존성·로그를 확인합니다. service method 실패인지 dependency offline, 권한/파일시스템 부족, 설정 parse 실패인지 구분합니다. 설정을 복구하고 해당 서비스만 재검증 후 clear/start 합니다. SMF repository backup을 임의로 덮어쓰지 않습니다.

## ZFS 상태

```sh
zpool status -v
zpool list
zfs list
fmadm faulty
fmdump -eV
```

장치 오류·checksum/READ/WRITE/CKSUM·pool DEGRADED 여부와 물리 disk WWID/controller/path를 대조합니다. Solaris 11.2 지침은 `zpool status -l`을 통해 실패 장치 위치를 확인하도록 안내합니다.

## 복구 원칙

ZFS root pool은 ASM disk group과 다른 계층입니다. ASM LUN을 `zpool replace`, `zpool clear`, `format` 대상으로 삼지 않습니다. pool scrub/resilver나 disk replace는 백업·경로·물리 장치 식별을 확인한 뒤 Solaris ZFS recovery 절차로 승인 실행합니다. root BE 부팅 실패는 이전 boot environment 또는 Solaris recovery media로 부팅하는 공식 절차를 따릅니다.

## 완료 조건

SMF 서비스가 정상, pool ONLINE, resilver/scrub 완료, FMA fault 해소, ZFS 공간 정상, Oracle ASM/RAC 상태 정상, OS·ASM 계층이 서로 다른 디스크를 사용함이 확인되어야 합니다.

## 출처

- [Solaris 11.2 SMF 장애 해결](https://docs.oracle.com/cd/E36784_01/html/E36820/index.html)
- [Solaris 11.2 ZFS pool 진단·복구](https://docs.oracle.com/cd/E36784_01/html/E36835/index.html)
- [Solaris 11.2 복구 부팅 안내](https://docs.oracle.com/cd/E36784_01/html/E39134/glmwr.html)

