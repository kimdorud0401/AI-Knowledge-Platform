# 장애 대응: SCAN/VIP/listener/RAC 서비스 접속 불가

**사례 유형:** RAC 구성요소 분해를 위한 증상 기반 runbook입니다.

## 범위 구분

- DNS/SCAN 조회 불가: 클라이언트 resolver, DNS 레코드/TTL, SCAN listener VIP를 확인합니다.
- VIP 이동/상태 불량: `srvctl status scan`, `srvctl status scan_listener`, `srvctl status vip`, resource tree를 봅니다. 실제 설치에서 제공하는 `srvctl -help` 문법 확인.
- 리스너는 살아 있지만 service가 안 보임: `srvctl status service -d <db>`와 listener service registration, local listener, DB parameter를 봅니다.
- 일부 노드에서만 실패: 해당 노드 public network/방화벽/route, VIP, listener log를 비교합니다.
- 연결은 되나 failover가 안 됨: client connect timeout/retry 설정, 서비스 policy, FAN/ONS 사용 여부를 점검합니다.

## 읽기 전용 검사

```sh
srvctl status scan
srvctl status scan_listener
srvctl status database -d <db_unique_name>
srvctl status service -d <db_unique_name>
lsnrctl status
tnsping <service_alias>
```

SCAN 이름의 DNS 응답이 설계와 맞고, listener가 올바른 VIP에 바인딩되며, DB service가 기대 instance에 보이는지 연결 경로별로 조사합니다. 모든 listener나 database를 한꺼번에 restart하지 않습니다.

## 복구·검증

원인 계층(DNS, IP/VIP, listener, service, instance)을 하나씩 복구합니다. 변경 후 앱의 실제 service connect string으로 연결/재연결, 노드별 service 배치, 실패 노드 제거 후 연결 지속, 연결 풀 timeout을 검증합니다.

## 출처

- [Oracle RAC 관리·서비스 운영 안내](https://docs.oracle.com/cd/E11882_01/rac.112/e41960/)
- [Oracle Clusterware 장애·모니터링](https://docs.oracle.com/cd/E11882_01/rac.112/e41959/troubleshoot.htm)

