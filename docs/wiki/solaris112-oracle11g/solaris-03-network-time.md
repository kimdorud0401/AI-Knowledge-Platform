# Solaris 11.2 네트워크·이름 해석·시간 동기화

## RAC 네트워크 설계

운영 설계에서 public client network, private interconnect, VIP/SCAN, DNS/GNS(사용 시), 관리 네트워크를 분리해 기록합니다. 각 노드의 public/private interface와 서브넷·MTU·라우팅·중복 경로가 일치하는지 확인합니다. 이름 해석은 정방향/역방향, SCAN이 반환하는 주소, VIP 이동 뒤 클라이언트 재연결까지 검사합니다. Oracle 설치 체크리스트와 현재 GI의 네트워크 요구를 우선합니다.

## 진단 명령

```sh
ipadm show-addr
dladm show-phys
dladm show-link
netstat -rn
getent hosts <node-or-scan-name>
ping <peer-private-address>
```

Oracle 소유자 환경에서:

```sh
$GRID_HOME/bin/oifcfg getif
$GRID_HOME/bin/cluvfy comp nodecon -n <node1>,<node2> -verbose
$GRID_HOME/bin/olsnodes -n
```

플랫폼/패치에 따라 CVU 옵션은 `cluvfy -help`와 설치 매뉴얼로 확인합니다. 인터페이스 분류를 `oifcfg setif`로 수정하기 전에 NIC 매핑을 채집하고 클러스터에 미치는 영향을 검토합니다.

## 장애 순서

1. 동일 시각의 양쪽 노드에서 `ipadm`, `dladm`, route, interface error/drop counter를 수집합니다.
2. DNS/hosts 해석 결과와 노드 간 왕복 연결, MTU, switch/VLAN, IPMP 상태를 비교합니다.
3. SCAN listener/VIP 상태와 실제 리스너 주소를 RAC 명령으로 확인합니다.
4. 인터커넥트가 끊겼다면 Oracle CSS 로그와 Solaris 네트워크/장치 로그를 같은 시간축으로 맞춥니다.

네트워크 인터페이스를 무작정 내리거나 모든 경로를 동시에 시험하지 않습니다. RAC private interconnect 한 경로의 순간 단절은 CSSD heartbeat 지연과 노드 제거로 이어질 수 있습니다.

## 시간

Solaris 시간, NTP 동기화, `/etc/TIMEZONE`, Oracle 세션 시간대, trace timestamp를 비교합니다. 로그의 시간대 표기를 통일한 뒤 사건 시간선을 작성합니다. Oracle Release Notes는 11.2.0.4 설치 때 TZ 환경변수 변경으로 CRS·DB trace 시간이 Solaris `date`와 어긋나는 문제(Bug 29292821) 및 runInstaller 실행 셸의 `TZ=localtime` 우회 방법을 기록합니다. 운영 전에는 정확한 OS/Oracle 패치에서 재현·검증하고, 전역 시간대를 무심코 바꾸지 않습니다.

## 출처

- [Solaris 11.2 네트워크 구성 장애 해결](https://docs.oracle.com/cd/E36784_01/pdf/E36815.pdf)
- [Oracle RAC 설치 사전 체크리스트](https://docs.oracle.com/cd/E11882_01/install.112/e48195/chklist.htm)
- [Oracle 11.2.0.4 Solaris 릴리스 노트](https://docs.oracle.com/cd/E11882_01/relnotes.112/e23559/ssdbn.htm)

