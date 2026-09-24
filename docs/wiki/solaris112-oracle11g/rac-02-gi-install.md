# Oracle Grid Infrastructure 11gR2 설치 절차

## 설치 순서

1. MOS Certifications·플랫폼 GI 안내·Release Notes·패치 README에서 Solaris 릴리스/SRU/아키텍처와 GI 11.2 패치 호환을 확인합니다.
2. 노드·주소·DNS/SCAN·private interconnect·NTP·공유 스토리지·필수 패키지·OS 사용자/그룹·용량을 검증하고 CVU precheck를 저장합니다.
3. grid 전용 Grid Home을 준비합니다. DB Home과 공유/중첩하지 않습니다. 응답 파일, inventory, 설치 매체 해시, 로그 위치를 기록합니다.
4. OUI 또는 승인된 silent/response-file 경로로 Grid Infrastructure for a Cluster를 설치하고, Cluster Name, 노드, 인터페이스 역할, SCAN, OCR/voting 저장 위치와 ASM 구성을 지정합니다.
5. OUI가 요청한 순서와 권한으로 root 스크립트를 각 노드에서 실행합니다. 각 결과를 저장하고 실패가 있으면 재실행 전에 로그를 검토합니다.
6. 구성 도구 완료 후 `crsctl check cluster -all`, `crsctl status resource -t`, `olsnodes -n`, `cluvfy stage -post crsinst -n <nodes> -verbose`, `crsctl query css votedisk`, `ocrcheck`로 확인합니다.
7. 백업·모니터링·알림·패치 baseline을 만들고 승인된 노드 한 곳에서 전체 클러스터 상태를 검토합니다.

## 로그 확인

OUI 로그/인벤토리, root script 로그, Grid alert log, CSSD/CRSD/CTSSD/ASM trace를 동일한 사건 시각으로 비교합니다. ADR 경로는 환경마다 다르므로 `adrci show homes`로 확인합니다. GI 11.2.0.4에는 TFA가 자동 포함된다는 Oracle 안내가 있으나, 실제 설치된 버전과 Solaris 플랫폼 지원을 확인한 뒤 수집합니다.

## 실패 처리

root 스크립트 일부만 성공했거나 OCR/voting 접근이 불분명하면 노드 재부팅이나 설치 재시도를 즉시 하지 않습니다. CVU/OUI/root 로그를 모으고 설치 단계·완료된 노드·공유 디스크 상태를 기록합니다. 제거/재설치는 설치 매뉴얼의 deinstall 절차와 지원 지침으로 계획합니다.

## 출처

- [Grid Infrastructure Installation Guide for Solaris](https://docs.oracle.com/cd/E11882_01/install.112/e47805.pdf)
- [RAC 설치와 GI 순서 개요](https://docs.oracle.com/cd/E11882_01/rac.112/e17264/install_rac.htm)
- [Clusterware 운영·진단 문서](https://docs.oracle.com/cd/E11882_01/rac.112/e41959/toc.htm)

