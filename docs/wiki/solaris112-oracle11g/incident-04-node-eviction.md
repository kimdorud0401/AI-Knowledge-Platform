# 장애 대응: RAC 노드가 CSS에 의해 제거됨

**사례 유형:** 증상 기반 운영 대응 시나리오입니다. 특정 고객 장애사례라고 주장하지 않습니다.

## 우선 판단

노드 제거는 원인이라기보다 클러스터 구성원이 heartbeat/공유 voting 상태를 잃어 split-brain을 피하려 한 결과일 수 있습니다. 동시에 두 노드를 재부팅하거나 `crsctl stop crs`를 모든 노드에서 실행하지 않습니다. 살아 있는 노드와 서비스 수, 데이터 안전, storage path를 먼저 확인합니다.

## 증거 수집

- 사건 전후 양 노드의 CRS/CSSD alert·trace와 OS messages, FMA, SMF, panic/core를 보존
- `crsctl check cluster -all`, `crsctl status resource -t`, `crsctl query css votedisk`, `olsnodes -n`
- Solaris private/public link 상태, error/drop, MTU, IPMP, route, switch/Fabric 이벤트
- ASM disk/path 상태와 OCR/voting이 놓인 disk group 또는 공유 FS 접근성
- CPU starvation, memory pressure, scheduler pause, SAN queue/latency, 최근 네트워크·펌웨어·패치 변경

## 가능한 원인과 다음 조치

1. **private interconnect 지연/단절**: 양쪽 네트워크 로그, 인터페이스 및 스위치를 비교하고 경로/MTU/속도·오류를 복구합니다.
2. **voting disk 경로 손실/지연**: voting 파일 위치와 ASM/SAN 경로 및 storage fabric을 대조합니다. 투표 디스크 파일을 임의 삭제하거나 복사하지 않습니다.
3. **노드 과부하/멈춤**: CHM/OS metric과 panic/CPU/hardware evidence를 보존해 해당 시점의 resource stall을 확인합니다.
4. **설정·버전 불일치**: 직전 변경, active/patch version, network interface classification, OCR/voting location을 비교합니다.

## 복구·완료 조건

원인이 제거된 후 Oracle 11.2 Clusterware의 supported start procedure로 제외된 노드를 한 번에 한 대씩 복귀시킵니다. 모든 노드에서 CSS/CRS 상태, ASM 그룹 mount/redundancy, DB instance, 서비스 위치, 앱 접속을 확인합니다. 장애 전후 OCR 백업과 alert/CHM 자료, 원인/보완·재발방지 조치를 incident 기록에 남깁니다.

## 출처

- [Oracle Clusterware 장애 해결: alert/log와 node eviction](https://docs.oracle.com/cd/E11882_01/rac.112/e41959/troubleshoot.htm)
- [Oracle Clusterware voting/OCR 관리](https://docs.oracle.com/cd/E11882_01/rac.112/e41959/votocr.htm)
- [Solaris 네트워크 장애 해결](https://docs.oracle.com/cd/E36784_01/pdf/E36815.pdf)

