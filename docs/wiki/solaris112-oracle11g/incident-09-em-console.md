# 알려진 문제: RAC Database Control에 No Such Target 오류

**사례 유형:** Oracle 11.2.0.4 Solaris Release Notes의 공개된 Oracle Enterprise Manager Database Control 문제입니다.

## 증상과 원인

Enterprise Manager Database Control home에 `java.lang.Exception: No Such Target - wait_bottlenecks`가 보일 수 있습니다. Oracle 문서는 dynamic properties evaluation이 아직 끝나지 않은 경우를 설명합니다.

## 조치

먼저 Cluster Database Home의 **View All Properties**에서 master agent host를 식별합니다. target 이름과 Database Control/agent 상태를 확인한 뒤 해당 master agent host에서만 공식 안내의 dynamic-properties reload를 수행합니다.

```sh
emctl reload agent dynamicproperties rac_instance_target_name:oracle_database
emctl reload agent dynamicproperties rac_database_target_name:rac_database
```

기본 경로·실행 계정·EM 구성은 사이트마다 다르므로 해당 호스트의 `emctl` 사용법과 설치 안내를 확인합니다. agent를 임의 재설치하거나 target을 삭제하기 전에 OMS/agent 상태·로그·버전을 보존합니다.

## 검증

agent status와 target properties 수집이 완료된 뒤 Enterprise Manager에서 DB/RAC target과 동적 속성을 다시 확인합니다. 오류가 유지되면 같은 증거에 agent/OMS logs를 더해 해당 EM 버전 절차로 에스컬레이션합니다.

## 출처

- [Oracle Database 11.2.0.4 Solaris Release Notes §7.2.3](https://docs.oracle.com/cd/E11882_01/relnotes.112/e23559/ssdbn.htm)

