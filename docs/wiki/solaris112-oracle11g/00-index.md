# Solaris 11.2 · Oracle Database 11gR2 RAC/ASM 운영 Wiki

> 지식 기준: 2026-09-24 수집. 이 문서는 Oracle 공개 제품 설명서와 공개 릴리스 노트를 바탕으로 재구성한 운영 참고자료입니다. Oracle 매뉴얼을 복제하지 않고 핵심 절차를 요약했습니다.

## 범위와 적용 전 확인

대상은 Oracle Solaris 11.2와 Oracle Database/Grid Infrastructure 11g Release 2(11.2), RAC, ASM입니다. SPARC/x86, 32/64비트, 11.2.0.1~11.2.0.4, RU/PSU, 스토리지·HBA·펌웨어 조합에 따라 인증·절차·알려진 문제가 다릅니다. 작업 전에 My Oracle Support의 Certifications, 해당 플랫폼 Grid Infrastructure 설치 안내, 정확한 릴리스의 Release Notes, 패치 README를 대조하세요. MOS 접근권한이 없으면 플랫폼 지원 상태를 확정된 것으로 간주하지 마세요.

Solaris 11.2와 11gR2는 레거시 버전입니다. 설치 가능 여부와 현재 지원·보안 패치 수급 여부는 별개입니다. 신규 서비스 도입 기준으로 사용하기보다, 이미 운용 중인 환경의 관리·장애 대응과 마이그레이션 계획 수립에 사용하세요. 아래 수치는 개별 사이트 성능/용량 보증이 아닙니다.

## 문서 지도

| 주제 | 문서 |
|---|---|
| Solaris 설치·운영 | Solaris 기반 설치 및 인수 점검; Solaris 11.2 일상 운영·패치·부팅 환경; 네트워크·이름 해석·시간 동기화; SAN 다중 경로와 ASM 장치 준비 |
| RAC/GI 설치·운영 | 사전 설계와 클러스터 검증; Grid Infrastructure 설치; RAC 데이터베이스 설치; 일상 점검과 서비스 운영 |
| ASM/스토리지 | ASM 구조와 용량 계획; 디스크 그룹 변경·리밸런스; 디스크/디스크그룹 장애 복구 |
| 장애 대응 | Oracle이 공개한 Solaris 설치 알려진 문제; OUI/로케일 문제; 시간대 로그 불일치; 노드 강제 퇴출; ASM 디스크 미발견·마운트 실패; 용량·리밸런스 지연; 클라이언트 접속 장애; Solaris SMF/ZFS 이상 |
| 백업·복구 | OCR·Voting·OLR 구성 백업; RMAN 백업·복구와 복구 훈련 |

## 위험도 표기

- **읽기 전용 우선**: 먼저 증거와 상태를 수집합니다.
- **변경 작업**: CRS/ASM/데이터베이스·Solaris 설정이나 서비스를 바꿉니다. 승인, 백업, 영향 범위, 롤백 경로가 준비된 유지보수 시간에 수행합니다.
- **중단/복구 작업**: `crsctl stop`, ASM 디스크 제거, 강제 마운트, OCR 복원, ZFS pool 복구 등은 여러 노드 또는 데이터를 잃을 수 있습니다. 근본 원인과 백업을 확인하고 해당 버전 절차와 Oracle Support 지침을 따릅니다.

## 장애 대응 공통 원칙

1. 한 노드/리소스 증상인지 클러스터 전체 증상인지 먼저 나눕니다. 자동 복구 중인 리소스를 무작정 재시작하지 않습니다.
2. 최초 발생 시각, 시간대, 노드, 영향 서비스, 직전 변경, 오류 코드, 명령 결과를 보존합니다. 시계를 바꾸거나 로그를 정리하지 않습니다.
3. 읽기 전용 점검 후 Solaris 경로·네트워크, ASM 디스크 발견/그룹 상태, Clusterware 리소스, DB/서비스 순서로 범위를 좁힙니다.
4. OCR/voting/ASM 디스크를 직접 수정하기 전에 백업 상태와 살아 있는 복사본을 확인합니다. 단일 장애조치 명령으로 여러 계층을 동시에 바꾸지 않습니다.
5. 복구 후 클러스터 모든 노드, ASM redundancy, DB 서비스, 앱 접속, 백업·경보까지 확인하고 타임라인과 RCA를 남깁니다.

## 공식 원문

- [Solaris 11.2 설치 안내](https://docs.oracle.com/cd/E36784_01/html/E36800/index.html)
- [Solaris 11.2 시스템 서비스/SMF 관리](https://docs.oracle.com/cd/E36784_01/html/E36820/index.html)
- [Solaris 11.2 네트워크 장애 해결](https://docs.oracle.com/cd/E36784_01/pdf/E36815.pdf)
- [Solaris 11.2 SAN 및 다중 경로](https://docs.oracle.com/cd/E36784_01/html/E36836/index.html)
- [Solaris 11.2 ZFS 관리와 복구](https://docs.oracle.com/cd/E36784_01/html/E36835/index.html)
- [Oracle Database 11.2.0.4 Solaris 릴리스 노트](https://docs.oracle.com/cd/E11882_01/relnotes.112/e23559/ssdbn.htm)
- [Grid Infrastructure 설치 안내 (Solaris)](https://docs.oracle.com/cd/E11882_01/install.112/e47805.pdf)
- [RAC 설치 체크리스트](https://docs.oracle.com/cd/E11882_01/install.112/e48195/chklist.htm)
- [Clusterware 관리·장애 해결](https://docs.oracle.com/cd/E11882_01/rac.112/e41959/toc.htm)
- [RAC 관리·배포](https://docs.oracle.com/cd/E11882_01/rac.112/e41960/)
- [ASM 관리자 안내](https://docs.oracle.com/cd/E11882_01/server.112/e18951/toc.htm)
- [백업·복구 안내](https://docs.oracle.com/cd/E11882_01/backup.112/e10642/title.htm)

