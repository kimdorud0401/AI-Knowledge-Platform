# Solaris 11.2 일상 운영·패치·부팅 환경

## 일일 점검

```sh
date -u
uname -a
cat /etc/release
svcs -xv
fmadm faulty
zpool status -x
zpool list
df -h
prstat 1 5
```

서비스가 `maintenance` 또는 `degraded`이면 `svcs -xv <FMRI>`와 해당 SMF 로그를 읽고 의존 서비스·최근 변경·파일 권한·저장 공간을 확인합니다. 원인을 해결한 다음에만 서비스별 `svcadm clear <FMRI>` 또는 승인된 재시작을 고려합니다. 전체 서비스에 `clear`/restart를 일괄 적용하지 않습니다.

## IPS 패치 운영

변경 전 `pkg publisher`, `pkg list entire`, `pkg history`, `pkg verify`를 기록하고 저장소·인증서·설치 이미지 버전을 확인합니다. 패키지 업데이트로 시스템 image/BE가 바뀔 수 있으므로 유지보수 공지, 부팅 환경, 콘솔 복구, 공간을 먼저 확인합니다. 시험 환경에서 설치와 재부팅·애플리케이션 검증 후 운영에 반영합니다. 사용 가능한 저장소·지원 계약 없이 임의로 `pkg update`를 실행하지 않습니다.

```sh
beadm list
beadm create prechange_YYYYMMDD
pkg list -Hv entire
pkg publisher
pkg history
```

BE 이름과 명령 옵션은 실제 `beadm(1M)`/해당 릴리스 매뉴얼에서 확인합니다. OS 업데이트 후 부팅에 실패하면 콘솔에서 이전 BE를 선택하여 부팅하고, 원인 수리·로그 보존 후 다시 전환합니다. BE는 데이터베이스 백업을 대체하지 않습니다.

## 저장 공간·하드웨어 경보

Solaris root pool과 Oracle ASM disk group은 서로 다른 계층입니다. `zpool status -v`, `zpool list`, `zfs list`, `fmadm faulty`, `fmdump -eV`로 OS 디스크·FMA 이벤트를 보고, ASM은 별도 `V$ASM_DISKGROUP`/`V$ASM_DISK`로 점검합니다. `/var`, `/var/adm`, ADR trace, core, 패키지 캐시가 꽉 찼는지 확인합니다. ASM LUN을 Solaris ZFS pool에 추가하거나 포맷하지 않습니다.

## 부팅·SMF 복구

`svcs -xv`의 FMRI와 원인 로그를 저장하고 의존성부터 복구합니다. SMF 저장소가 손상되었거나 부팅이 막히면 승인된 콘솔/복구 환경에서 백업 repository 또는 BE 복구 절차를 따릅니다. SMF 저장소를 임의 삭제·초기화하면 시스템 설정이 손실될 수 있습니다.

## 출처

- [Solaris 11.2 SMF 서비스 관리와 복구](https://docs.oracle.com/cd/E36784_01/html/E36820/index.html)
- [Solaris 11.2 ZFS 관리·장애 복구](https://docs.oracle.com/cd/E36784_01/html/E36835/index.html)
- [Solaris 10에서 11.2로 전환: 패키지, BE, 복구 개요](https://docs.oracle.com/cd/E36784_01/html/E39134/)

