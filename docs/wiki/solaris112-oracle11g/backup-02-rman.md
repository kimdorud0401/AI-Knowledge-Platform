# RAC/ASM 데이터 백업·복구와 복구 훈련

## 보호 범위

Oracle database datafile/controlfile/SPFILE, archived redo, FRA, ASM disk group, OCR/voting/OLR, Grid/Database software home, Solaris boot environment/configuration은 서로 다른 백업 대상을 가집니다. 하나의 백업이 모두를 보호하지 않습니다.

## 백업 기준

RMAN retention/recovery window, ARCHIVELOG 모드, control file autobackup, FRA 용량, off-host/offsite/immutable 사본, 암호화 key, 백업 실패 경보, 보존 정책을 데이터 손실 허용시간/복구시간(RPO/RTO)에 맞춥니다. RAC node 하나에서 수행되는 백업이 필요한 모든 thread와 archive sequence를 포함하는지 검증합니다.

## 일상 점검·복구 훈련

```rman
RMAN> SHOW ALL;
RMAN> LIST BACKUP SUMMARY;
RMAN> CROSSCHECK BACKUP;
RMAN> RESTORE DATABASE VALIDATE;
```

검증 명령 범위/부하는 버전과 구성에 맞춰 계획합니다. 정기 훈련은 별도 복구 호스트/격리 환경에서 database, control file, SPFILE, 필요한 archived redo와 ASM storage 경로를 복구해 실제 open/recover, 애플리케이션 검증, 측정 RTO까지 확인합니다. `VALIDATE` 성공만으로 복구 성공을 보장하지 않습니다.

## 운영 장애 시

영향 범위·장애 시각·마지막 정상 archive sequence·backup availability·Data Guard 상태를 기록하고, destructive action 전 database/storage snapshot과 원본 파일을 보존합니다. Datafile 복구는 Oracle Backup and Recovery Guide의 해당 장애 절차를 적용합니다. ASM redundancy는 RMAN 백업을 대체하지 않으며 RMAN 백업은 OCR 복구를 대체하지 않습니다.

## 출처

- [Oracle Database 11gR2 Backup and Recovery Guide](https://docs.oracle.com/cd/E11882_01/backup.112/e10642/title.htm)
- [RMAN 백업·복구 개요와 명령](https://docs.oracle.com/cd/E11882_01/server.112/e41134/rman.htm)
- [ASM 실패 시 RAC 복구 영향](https://docs.oracle.com/cd/E11882_01/server.112/e10803/outage.htm)

