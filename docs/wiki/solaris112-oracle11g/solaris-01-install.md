# Solaris 11.2 기반 설치 및 인수 점검

## 먼저 고정할 설계 정보

시스템별 아키텍처(SPARC/x86-64), Solaris 11.2 SRU, Oracle GI/DB 정확한 11.2 릴리스와 패치, NIC 이름/주소/MTU, DNS·NTP, SAN LUN WWID·경로, ASM redundancy/failure group, GI/DB 소유자·그룹, Oracle Base/Home, OCR·voting 위치를 설계서에 기록합니다. 패키지와 메모리·디스크 요구사항은 플랫폼 전용 Grid Infrastructure 안내와 DB 설치 안내의 해당 표를 기준으로 검증합니다. 일반 설치 문서의 Linux 값이나 다른 Solaris 아키텍처 값을 섞지 않습니다.

## Solaris 설치 전후

1. 서버 펌웨어, 디스크/LUN, HBA, 네트워크 포트, 콘솔/복구 접근을 확인하고 설치 미디어 또는 승인된 AI 구성을 준비합니다.
2. 단일 시스템은 설치 미디어, 다수 동일 구성은 Automated Installer(AI)를 사용할 수 있습니다. AI는 아키텍처별 부트 이미지와 IPS 저장소 접근이 필요하므로 이미지/매니페스트/저장소를 함께 버전 관리합니다.
3. 설치 직후 `uname -a`, `uname -r`, `cat /etc/release`, `pkg info entire`, `ipadm show-addr`, `dladm show-phys`, `svcs -xv` 결과를 저장합니다.
4. 로컬 콘솔·관리 계정·이름 해석·시간 동기화·패키지 저장소·부팅 복구를 검증합니다. 추가 OS 패키지는 Oracle 설치 매뉴얼의 정확한 릴리스 표와 비교합니다.
5. 기준 Boot Environment(BE)를 복제하고 현재 활성 BE, 설치 기록, 변경 승인 정보를 남깁니다.

## OS 설정을 바꾸기 전

Oracle Database 11.2.0.3부터 Solaris 11 11/11 SPARC/X86 지원 항목이 릴리스 요건에 기재되어 있습니다. 이는 임의의 후속 SRU와 모든 GI/RAC 조합의 인증을 보증하지 않습니다. 공식 인증 표와 Solaris용 GI 안내를 먼저 확인합니다.

Oracle 설치 사용자/그룹·프로젝트·리소스 한도·소프트웨어 디렉터리는 해당 Solaris 플랫폼 사전 설치 장을 따릅니다. 과거 Solaris 10의 `/etc/system`, 패키지 `SUNW*`, `ifconfig` 설정을 그대로 복사하지 않습니다. Solaris 11.2에서는 IPS `pkg`, `ipadm`/`dladm`, SMF가 기본 관리 경로입니다.

## 인수 기준

- 노드별 Solaris 릴리스와 SRU가 설계서와 일치하고, 불필요한 maintenance 서비스가 없습니다.
- 모든 클러스터 노드의 주소·이름·시간대·NTP 편차, 네트워크 MTU, SAN 경로 구성이 기준선 안에 있습니다.
- `svcs -xv`, `fmadm faulty`, `zpool status -x`에 미해결 장애가 없거나 승인된 예외가 기록되어 있습니다.
- 설치 미디어 해시, response file(비밀 값 제외), 인벤토리 위치, Grid/DB 홈, root 스크립트 실행 기록 및 CVU 결과가 보존됩니다.
- 복구 콘솔, 백업 BE 부팅, 운영 연락망을 실제로 확인합니다.

## 출처

- [Solaris 11.2 설치 옵션과 AI](https://docs.oracle.com/cd/E36784_01/html/E36800/index.html)
- [Oracle 11.2.0.4 Solaris 릴리스 노트와 알려진 문제](https://docs.oracle.com/cd/E11882_01/relnotes.112/e23559/ssdbn.htm)
- [Oracle Solaris용 Grid Infrastructure 설치 안내](https://docs.oracle.com/cd/E11882_01/install.112/e47805.pdf)
- [Oracle 11.2 사전 설치 요건](https://docs.oracle.com/cd/E11882_01/install.112/e48357/pre_install.htm)

