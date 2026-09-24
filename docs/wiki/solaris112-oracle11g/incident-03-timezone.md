# 알려진 문제: 11.2.0.4 설치 후 CRS와 Solaris 로그 시각 불일치

**사례 유형:** Oracle Solaris Release Notes의 Bug 29292821 설명에 근거합니다.

## 증상

CRS·데이터베이스 trace/log의 시간과 Solaris `date` 결과가 달라 사건 순서와 원인 분석이 혼란스러워질 수 있습니다. Oracle 문서는 11.2.0.4 설치 시 TZ 환경변수 변경으로 이 현상이 생기는 사례와 runInstaller를 실행하는 터미널에서 `TZ=localtime`을 설정하는 workaround를 기록합니다.

## 진단

`date`, `date -u`, `/etc/TIMEZONE`, 실행 셸의 `TZ`, NTP 동기 상태, CRS alert/DB alert timestamp와 timezone offset을 같은 시각에 캡처합니다. 노드별 설정 차이와 기존 로그의 UTC/local 표시를 비교합니다.

## 조치

설치 또는 재설치 작업의 경우 정확한 플랫폼 Release Notes의 지침대로 **runInstaller 프로세스 환경만** 보정하고 작업 종료 뒤 값이 유지되지 않는지 확인합니다.

```sh
TZ=localtime; export TZ
./runInstaller
```

운영 중인 전체 OS의 시간대나 시각을 임의 변경하지 않습니다. OS 시간 보정은 RAC cluster time service, NTP, 업무 배치, 로그 감사에 영향이 있으므로 변경 승인을 받고 Oracle의 해당 버전 시간 관리 지침을 따릅니다.

## 검증

각 노드의 시각/NTP 상태가 합의한 기준과 일치하고 신규 설치 trace와 Solaris 시간 차가 설명 가능한 수준인지 확인합니다. 기존 log는 원본 보존하고 시간대 변환을 별도 기록합니다.

## 출처

- [Oracle Database 11.2.0.4 Solaris Release Notes §7.2.7](https://docs.oracle.com/cd/E11882_01/relnotes.112/e23559/ssdbn.htm)

