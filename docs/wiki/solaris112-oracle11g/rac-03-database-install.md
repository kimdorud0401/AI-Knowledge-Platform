# RAC 데이터베이스 설치와 서비스 구성

## DB Home 설치

Grid Infrastructure/ASM 정상 상태와 CVU 결과를 확인한 뒤, 별도 Oracle Database Home에 11.2 RAC software를 설치합니다. OS/플랫폼 전용 RAC 설치 안내에서 패키지·사용자·메모리·디스크 요건을 다시 확인합니다. 설치 시 Grid Home과 Database Home 경로·소유권·inventory 충돌을 확인하고, response file에는 비밀번호를 평문 보관하지 않습니다.

## DBCA 구성

DBCA에서 RAC database를 만들고 각 인스턴스 이름/노드 배치, ASM disk group, character set, recovery area, 관리 방식과 서비스 요구를 기록합니다. DB가 생긴 뒤 `srvctl config database -d <db_unique_name>`, `srvctl status database -d <db_unique_name>`, `srvctl status service -d <db_unique_name>`를 확인합니다.

## 서비스 및 클라이언트

업무 서비스를 인스턴스 이름에 직접 고정하기보다 승인된 preferred/available instance 정책, failover, load balancing, transaction 보호 요건에 맞춰 srvctl로 등록합니다. SCAN listener·local listener·service 등록과 client connect descriptor를 검증합니다. 접속 테스트는 한 노드가 아닌 서비스 주소에서 수행합니다.

## 인수 기준

- 모든 DB 인스턴스와 서비스가 의도한 노드/상태에 있습니다.
- ASM data/recovery disk group이 정상이며 예상 redundancy와 usable free space를 보입니다.
- 서비스가 인스턴스 장애/이동 시 정의된 SLA로 연결됩니다.
- RMAN 정책·보존기간·복구 대상·알림이 구성되어 있고 restore/recover 시험이 예약됩니다.
- 설치 로그, DBCA 설정, parameter baseline, listener/service 구성, 테스트 결과를 보관합니다.

## 출처

- [RAC 설치와 데이터베이스 생성 안내](https://docs.oracle.com/cd/E11882_01/rac.112/e17264/install_rac.htm)
- [Oracle RAC 관리·배포 안내](https://docs.oracle.com/cd/E11882_01/rac.112/e41960/)
- [RAC 사전 설치 체크리스트](https://docs.oracle.com/cd/E11882_01/install.112/e48195/chklist.htm)

