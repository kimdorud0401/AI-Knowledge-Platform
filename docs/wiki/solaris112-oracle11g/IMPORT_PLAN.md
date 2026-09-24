# Solaris 11.2·Oracle 11gR2 RAC/ASM Wiki 수집 묶음

## 구성

23개 Markdown 문서가 Oracle 공개 매뉴얼과 release notes를 토대로 한국어 운영 안내·체크리스트로 재구성되어 있습니다. 전체 페이지는 공통 적용 범위·레거시 주의·RCA 작성 원칙을 [통합 색인](00-index.md)에서 설명합니다. 매뉴얼 전문이나 비공개 MOS 문서를 복사하지 않았습니다.

| 서비스 Wiki 카테고리 | 포함 파일 | 문서 수 |
|---|---|---:|
| Solaris 11.2 OS 운영 | `00-index.md`, `solaris-01`~`solaris-04` | 5 |
| RAC 설치·운영 | `rac-01`~`rac-04` | 4 |
| ASM 스토리지 | `asm-01`~`asm-03` | 3 |
| 장애사례와 대응 | `incident-01`~`incident-09` | 9 |
| 백업·복구 | `backup-01`~`backup-02` | 2 |
| **합계** |  | **23** |

개별 장애 문서는 SSH, OUI/locale, timezone, node eviction, ASM 디스크, ASM 용량, 접속, SMF/ZFS, Enterprise Manager 등 9개입니다. Oracle Release Notes에 직접 기재된 Solaris 설치/Enterprise Manager 문제는 `알려진 문제`로 표시했습니다. 나머지는 공식 제품 동작을 바탕으로 작성한 `증상 기반 runbook`이며, 실제 고객사 사고 postmortem으로 표기하지 않았습니다.

## 서비스 반영 방법

1. 서비스에서 **지식 관리 → Wiki 카테고리**를 열어 위의 다섯 분류를 만듭니다.
2. **지식 관리 → Wiki·FAQ**에서 분류별 파일 그룹을 각각 Markdown 일괄 가져오기합니다. 색인 컬렉션을 고르고 보안 등급은 조직 정책에 맞춥니다.
3. 가져오기는 원문 Document를 색인하고 Evidence에 연결된 Wiki **초안**을 생성합니다. 파일별 오류와 생성 결과를 확인합니다.
4. 각 초안의 출처 링크·제목·분류·보안 등급을 확인하고 승인 절차로 게시합니다. 한 번에 대량 업로드했더라도 자동 게시되지는 않습니다.
5. Wiki 화면에서 카테고리별 결과를 찾아보고, 통합 검색에서 주요 제목 및 고유 키워드 검색과 근거 열기를 확인합니다.

## 도메인 온톨로지

`ontology-pack.json`은 이 자료 묶음의 컬렉션 전용 온톨로지 정의입니다. Solaris OS/SMF/ZFS, Grid Infrastructure·Clusterware, RAC·ASM, 노드·스토리지, 장애 진단·조치, 백업·복구의 클래스 29개, 속성 12개, 관계 유형 20개를 담습니다. `DatabaseFile`과 `MANAGES_DATABASE_FILES`는 ASM 구조 문서에 실제로 서술된 DB 파일 관리 사실을 검색·그래프 근거로 표현합니다. 팩 ID는 서비스별로 생성되므로 파일에는 고정하지 않습니다.

2026-09-24 운영 반영 결과: 이 문서 묶음 컬렉션에 `Solaris 11.2 · Oracle 11gR2 RAC/ASM` 활성 팩 v0.2.0을 연결했습니다. 컬렉션을 지정한 통합 검색에서 팩이 자동 선택되고, `ASM rebalance failure group`, `Oracle RAC OCR voting backup`, `장애 조치 방법` 검색 계획이 각각 도메인 클래스·속성·`MITIGATED_BY` 관계 어휘를 확장하는 것을 확인했습니다. 한국어 문서의 `출발 개념 → 도착 개념 → 관계 표현` 순서도 인식하도록 `DatabaseFile`과 `MANAGES_DATABASE_FILES`를 추가했습니다.

이 파일은 개념 스키마만 정의하며 고객별 실제 노드, DB 인스턴스, LUN 위치 같은 사실을 만들지 않습니다. 문서 색인·삭제와 온톨로지 팩 변경 때 근거가 있는 관계를 자동 동기화하는 기능을 구현해 운영에 배포했습니다. 새 문서/버전 색인, 삭제·보존기간 만료, 온톨로지 변경 적용·승인·롤백, 팩 활성화·중지·컬렉션 이동 때 관계와 Evidence를 다시 대조합니다. 활성 팩의 domain/range 클래스와 관계 표현이 문장에 명시되고 방향을 판별할 수 있을 때만 관계를 생성하며, 재처리해도 중복되지 않습니다. 2026-09-24 기존 23개 문서를 재처리해 ASM 문서의 `disk group 단위로 DB 파일을 관리합니다`에서 `MANAGES_DATABASE_FILES` 관계 1개와 원문 근거를 생성했습니다. 현재 문서가 고객별 운영 토폴로지를 주장하지 않으므로 이를 임의의 구성 사실로 보충하지 않았습니다. 다른 매뉴얼에도 명시적인 관계 문장이 있으면 색인 시 자동 반영되고, 근거가 수정·삭제되거나 팩 정의가 바뀌면 기존 관계를 갱신·폐기합니다.

사이트의 collection ID·접근 정책은 운영 환경에 따라 달라 이 파일 묶음에는 고정하지 않았습니다. 운영자가 권한이 있는 collection을 선택해야 합니다. 이 폴더의 `.md` 파일은 서비스 bulk importer에서 수용합니다.

## 범위와 후속 보강

- 최신 인증 여부는 MOS Certifications에서 OS architecture/SRU, GI/DB patch, storage·HBA·firmware 조합별로 다시 확인해야 합니다.
- 고객사 내부 장애 티켓은 공개 수집되지 않았습니다. 이 자료에는 공개 known issue와 재사용 가능한 증상 기반 triage가 포함됩니다.
- MOS 전용 문서와 패치 ZIP은 수집하거나 재배포하지 않았습니다. 지원 계정으로 확인한 private note ID와 고객별 패치 기준은 관리자가 보안 채널로 보완해야 합니다.
- 운영 값을 특정하지 않은 명령 예시는 `<node>`, `<db_unique_name>`, `$GRID_HOME` 같은 자리표시자를 사용합니다. 변경·중단 명령은 현장 검증과 승인 없이 실행하지 않습니다.

## 1차 출처 목록

- [Solaris 11.2 설치 안내](https://docs.oracle.com/cd/E36784_01/html/E36800/index.html)
- [Solaris 11.2 SMF](https://docs.oracle.com/cd/E36784_01/html/E36820/index.html)
- [Solaris 11.2 Network Troubleshooting](https://docs.oracle.com/cd/E36784_01/pdf/E36815.pdf)
- [Solaris 11.2 SAN/Multipathing](https://docs.oracle.com/cd/E36784_01/html/E36836/index.html)
- [Solaris 11.2 ZFS](https://docs.oracle.com/cd/E36784_01/html/E36835/index.html)
- [Oracle 11.2.0.4 Solaris Release Notes](https://docs.oracle.com/cd/E11882_01/relnotes.112/e23559/ssdbn.htm)
- [Oracle GI Installation Guide for Solaris](https://docs.oracle.com/cd/E11882_01/install.112/e47805.pdf)
- [Oracle RAC Installation Checklist](https://docs.oracle.com/cd/E11882_01/install.112/e48195/chklist.htm)
- [Oracle Clusterware 11gR2 Administration](https://docs.oracle.com/cd/E11882_01/rac.112/e41959/toc.htm)
- [Oracle RAC 11gR2 Administration](https://docs.oracle.com/cd/E11882_01/rac.112/e41960/)
- [Oracle ASM 11gR2 Administration](https://docs.oracle.com/cd/E11882_01/server.112/e18951/toc.htm)
- [Oracle 11gR2 Backup and Recovery](https://docs.oracle.com/cd/E11882_01/backup.112/e10642/title.htm)

