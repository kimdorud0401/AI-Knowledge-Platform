# RAC/GI 사전 설계와 클러스터 검증

## 설계 산출물

노드 이름/번호, public/private IP, VIP/SCAN 이름과 DNS 응답, subnet/MTU, storage WWID, voting/OCR 위치, failure group, Grid/DB owner와 group, Grid Home/Oracle Home 경로, DB unique name/instance, listener와 서비스 정책을 기록합니다. Oracle 설치 전 요구 메모리·디스크·패키지·프로젝트/리소스 한도는 정확한 OS·아키텍처·Oracle patch level의 설치 문서에서 확인합니다.

## 노드 일치 확인

- OS release/SRU, 커널 아키텍처, locale/timezone, 필요한 package 수준이 일치합니다.
- 사용자 UID/GID, 그룹 구성, Oracle inventory 경로, home 소유권, SSH 사용자 간 신뢰가 일치합니다.
- 각 노드가 이름/IP/VIP/SCAN을 동일하게 해석하고 private interconnect를 상호 연결합니다.
- 모든 노드가 모든 공유 LUN을 동일한 WWID와 path policy로 봅니다.
- DNS TTL/SCAN 구성, NTP, 방화벽·포트 규칙은 보안/네트워크 담당과 검증합니다.

## 사전 검증

Oracle 11g 문서가 요구하는 CVU 검사를 실제 전체 노드에 수행하고, 중요 오류는 설치 전에 고칩니다. 설치 화면에서 ignore 처리한 검사는 근거·위험·보완 일정으로 등록합니다.

```sh
$GRID_HOME/bin/cluvfy stage -pre crsinst -n <node1>,<node2> -verbose
$GRID_HOME/bin/cluvfy comp nodecon -n <node1>,<node2> -verbose
```

실제 문법·선택 옵션은 해당 릴리스의 `cluvfy -help`와 플랫폼 설치 안내에 따릅니다. 이 예시는 실행 명령의 골격이지 플랫폼 인증 보증이 아닙니다.

## 설치 중단 기준

SCAN 해석이 불안정함, private 네트워크/MTU 불일치, 공유 디스크 가시성·권한 불일치, CVU의 치명적 실패, 인증서/patch level 미확인, 백업/콘솔 접근 부재가 있으면 Grid 설치를 시작하지 않습니다.

## 출처

- [Oracle RAC 11g 설치 체크리스트](https://docs.oracle.com/cd/E11882_01/install.112/e48195/chklist.htm)
- [Solaris용 Grid Infrastructure 설치 안내](https://docs.oracle.com/cd/E11882_01/install.112/e47805.pdf)
- [RAC/GI 설치 문제 해결 부록](https://docs.oracle.com/cd/E11882_01/install.112/e48195/trouble.htm)

