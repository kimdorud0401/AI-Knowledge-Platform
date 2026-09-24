# OCR·Voting·OLR 백업과 복원 준비

## 구성 확인

OCR는 Clusterware/RAC 구성, voting file은 node membership, OLR은 각 노드의 local Clusterware 구성을 담습니다. 각각 저장 위치와 복구 방법이 다릅니다.

```sh
ocrcheck
ocrconfig -showbackup
crsctl query css votedisk
```

설치/패치 전 현재 파일 위치·ASM disk group/공유 파일 시스템·자동 백업 경로와 최근 백업 시각을 기록합니다. OCR 백업은 OCR 내용만을 보호하며 ASM database datafile과 RMAN 백업을 대체하지 않습니다.

## 변경 전 기준

- OCR automatic backup 위치·날짜, 수동 백업 관리와 외부 복제/보존 여부 확인
- OLR는 각 노드 별 상태/백업 절차 확인
- voting 파일 상태/위치, OCR/voting disk group에 필요한 ASM 접근 확보
- 실제 복원에서 필요한 Grid Home/version, 노드 이름, root 권한, outage 승인 확인

11.2 명령 옵션은 해당 Clusterware 안내를 확인합니다. 임의 OCR restore/export/import, voting disk replace/delete 명령은 실행하지 않습니다.

## 복구 원칙

Oracle 안내에 따르면 11.2의 voting file 정보는 OCR 자동 백업에 포함되며 voting file만의 별도 일상 백업은 필요하지 않습니다. OCR automatic backup은 primary OCR와 다른 장치에 최소 하루 한 번 복사하는 절차를 마련하고, OCR automatic backup과 `-export`는 용도/파일 형식이 다르므로 혼용하지 않습니다. `-restore`는 backup용, `-import`는 export용입니다.

복원은 모든 노드 CRS를 멈출 수 있고 cluster configuration을 덮어쓸 수 있는 중단 작업입니다. 원본 보존, 올바른 backup 선택, 현재 OCR/voting 접근, 버전 일치, 노드 목록 확인, rollback 계획을 갖추고 Oracle 11.2의 공식 restore 절차 또는 Support 지시에 따릅니다. 복원 후 `ocrcheck`, `crsctl query css votedisk`, `olsnodes`, `crsctl status resource -t`, DB/ASM/service 검증을 수행합니다.

## 출처

- [Oracle Clusterware OCR·Voting·OLR 관리 및 진단](https://docs.oracle.com/cd/E11882_01/rac.112/e41959/votocr.htm)
- [Oracle Clusterware troubleshooting guide](https://docs.oracle.com/cd/E11882_01/rac.112/e41959/troubleshoot.htm)

