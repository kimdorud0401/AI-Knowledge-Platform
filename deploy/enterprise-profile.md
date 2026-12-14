# PAIKP Enterprise 배포 프로필

이 문서는 단일 노드 제품 메커니즘을 Enterprise 운영 구성으로 확장하는 기준이다. 현재 실행 파일이 자체적으로 분산 합의나 다중 writer SQLite를 제공한다는 뜻은 아니다. 외부 reverse proxy, 복제 프로세스, 스케줄러, 비밀 관리 시스템과 장애 조치 자동화를 함께 배치해야 한다.

## 외부 앱과 모델의 운영 경계

- [MCP 연결](../docs/RUNBOOK.md#mcp-연결과-토큰-관리)은 소유 계정과 자료 범위를 함께 검사한다. 복구한 DB에서 회수된 무기한 토큰이 다시 유효해질 수 있으므로 공개 전 변경 이력을 대조한다. 게이트웨이에서 인증 정보가 로그나 캐시에 남지 않도록 한다.
- [로컬 모델](../docs/INSTALL.md#서버-모델-설정)의 허용 원점과 모델 ID, 실행 자원, 가중치 버전을 대기 노드에서도 확인한다. 임베딩 교체 후 인덱스 상태와 검증기 선택을 비교한다.
- 단순 검색, 생성·검증이 포함된 질문, 모델 목록 조회를 분리해 지연을 측정한다. 모델 호출별 제한과 프록시·클라이언트 요청 전체 제한은 단위와 범위가 다르다.

## 요구사항 적용 범위

| 요구사항 | 배포 프로필의 충족 방식 |
|---|---|
| BR-008 | 동일 REST/MCP 계약과 도메인 모델을 유지하고 active-passive 앱, Tenant 격리, 교체형 저장소 Adapter로 확장한다. |
| NFR-002 | Knowledge Portal의 월간 가용성 목표를 99.9%로 두고 외부 probe, reverse proxy failover, 컨테이너 자동 재시작으로 관리한다. |
| NFR-003 | Agent Gateway의 월간 가용성 목표를 99.95%로 두고 `/mcp` upstream을 별도 관측·변경 단위로 관리한다. |
| NFR-005 | 10억 Fragment, 1억 Entity, 10억 Relation, 동시 사용자 1만 명은 현재 SQLite 단일 노드에서 검증된 용량이 아니라 분산 Vector/Graph/Object Store로 교체하는 구조적 목표다. |
| NFR-009 | 15분 주기의 검증 백업과 warm standby 복구 훈련으로 RPO 15분, RTO 1시간을 목표로 한다. |
| NFR-014 | 한 번에 한 복제본을 교체하고 DB 변경은 additive-only expand 단계로 제한한다. |
| NFR-029 | 동일 검색 경로를 ACL 미적용/적용 조건으로 각각 30회 측정하는 Vitest gate로 ACL P95 추가 지연 20%를 감시한다. |

## HA 토폴로지와 SQLite 제약

```text
Portal / REST / MCP client
          |
  TLS reverse proxy
    | primary  | backup
    v          v
  app-a      app-b
  active     warm standby
    |          ^
 primary      | Litestream 방식 WAL/스냅숏 복제
 SQLite ------+  + Object Store mirror
          |
   별도 장애 도메인의 verified backup
```

Reverse proxy에는 같은 이미지의 앱 복제본 두 개를 `primary`와 `backup` upstream으로 등록한다. 정상 상태에서는 `app-a`만 Portal, REST와 `/mcp` 요청을 받고 primary SQLite와 Object Store를 읽고 쓴다. `app-b`는 Litestream 방식의 연속 복제 또는 15분 이내 검증 스냅숏으로 갱신한 로컬 복사본에서 health/restore smoke만 수행하며, 승격 전에는 상태 변경 요청을 받지 않는다. Litestream 방식 복제는 이 저장소에 포함된 기능이 아니라 배포 환경이 제공해야 하는 메커니즘이다.

두 프로세스가 동일 호스트의 하나의 primary SQLite 파일을 읽는 구성도 가능하지만 파일 잠금이 보장되는 로컬 볼륨에만 한정한다. NFS/SMB 같은 네트워크 파일 시스템에 SQLite 파일을 공유하지 않는다. 조회 경로도 Audit과 사용량 기록을 쓸 수 있으므로 단순 GET이라고 standby로 분산하지 않는다. SQLite는 single-writer이므로 이 프로필은 active-active가 아니라 **active-passive**다. 장애 조치 중에는 proxy에서 신규 상태 변경 요청을 잠시 drain하고, 복제 지연이 0인지 확인한 뒤 standby 하나만 writer로 승격한다.

Object Store는 SQLite와 같은 복구 시점으로 mirror하거나 `ObjectStoreAdapter`를 외부 내구성 저장소 구현으로 교체한다. `PAIKP_MASTER_KEY`와 `PAIKP_KEY_REGISTRY`는 DB 밖의 비밀 저장소에서 버전별로 별도 백업하며, 모든 과거 ciphertext가 해독될 때까지 이전 키를 보존한다.

## 가용성 목표와 health 운용

Portal(NFR-002)은 월 99.9%, Gateway(NFR-003)는 월 99.95%를 목표로 한다. 30.44일 기준 허용 중단 시간은 각각 약 43분 50초와 21분 55초다. 이 수치는 다음 메커니즘의 배치만으로 자동 보장되는 값이 아니며, 외부 성공률 probe와 월간 SLO 보고서로 판정한다.

- Dockerfile의 `HEALTHCHECK`는 인증이 필요 없는 `GET /healthz`를 30초 간격으로 호출한다. 이는 프로세스 liveness와 빠른 proxy 제외 판단에 쓴다.
- `GET /api/v1/health`는 서비스 계정으로 호출해 DB 크기, 주요 개수와 Audit hash-chain까지 확인한다. liveness는 정상인데 이 deep health가 실패하면 신규 트래픽을 차단하고 장애 조치를 시작한다.
- `compose.yaml`의 `restart: unless-stopped`는 프로세스/호스트 재기동 후 복구를 지원한다. reverse proxy는 실패한 upstream을 제외하고 standby 승격 절차와 연동한다.
- Portal 경로와 `/mcp` Gateway 경로의 성공률·지연·변경 창을 따로 집계한다. Gateway 99.95% 예산을 Portal 배포가 소진하지 않도록 `/mcp` upstream을 별도 drain할 수 있게 구성한다.
- 공개 TLS는 reverse proxy에서 종료하고 앱의 4310 포트는 private network에만 둔다. `X-Forwarded-Proto=https` 전달을 확인한 후 `PAIKP_HTTPS_REDIRECT=true`를 적용한다.

## RPO 15분 백업 정책

아래는 별도 복제 인프라를 구성하는 기업용 목표이며 현재 단일 노드의 일일 백업이 이 목표를 충족한다는 뜻은 아니다. 운영 스케줄러가 15분 이하 간격으로 고유한 `Idempotency-Key`와 운영자 서비스 토큰을 사용해 `POST /api/v1/backups`를 호출한다. 이 경로는 `src/server/backup.ts`의 일관된 SQLite snapshot 생성, Object Store 복사, manifest SHA-256 검증, 복사 DB의 `PRAGMA integrity_check`와 `documents` 조회 smoke를 한 번에 수행한다.

```powershell
$base = "https://knowledge.example.com"
$token = "<operations-service-token>"
curl.exe -fsS -X POST "$base/api/v1/backups" `
  -H "Authorization: Bearer $token" `
  -H "Idempotency-Key: backup-$([guid]::NewGuid())" `
  -H "Content-Type: application/json" -d '{}'
curl.exe -fsS "$base/api/v1/backups" -H "Authorization: Bearer $token"
```

스케줄러는 응답의 `verified=true`가 아니면 작업을 실패 처리한다. 완료된 `backups/<backup-id>` 전체를 15분 안에 다른 장애 도메인의 변경 불가 저장소로 복제한다. 매일 `POST /api/v1/integrity/verify`를 실행해 저장된 Backup과 Knowledge Package를 다시 해시 검증한다. 동일 볼륨 안의 백업만으로는 노드 손실 RPO를 충족하지 못한다.

## RTO 1시간 복구 smoke

분기마다 다음 절차를 시간 측정과 함께 훈련한다.

1. 0~10분: proxy에서 기존 active를 격리하고 `GET /api/v1/backups`로 manifest를 조회한다. 생성 당시 `verified=true` 응답을 보존한 운영 기록 또는 최근 `POST /api/v1/integrity/verify`의 `valid=true` 기록과 대조해 최신 복구 지점을 고른다.
2. 10~30분: 격리된 새 데이터 디렉터리에 `paikp.sqlite`와 `objects/`를 복원한다. 동일 호환 버전 이미지, master key와 manifest가 참조하는 모든 key registry 버전을 주입한다.
3. 30~40분: 앱을 private network에서 기동하고 `GET /healthz`, 서비스 토큰을 사용한 `GET /api/v1/health`, `POST /api/v1/integrity/verify`를 통과시킨다. 백업 생성 응답의 `verified`와 DB/Object hash도 복구 기록에 첨부한다.
4. 40~50분: 대표 ACL 검색, `GET /api/v1/resources/read?uri=...`, MCP `initialize`와 읽기 전용 Tool Call을 실행한다. denied와 nonexistent가 같은 외부 응답인지도 확인한다.
5. 50~60분: 새 active 하나만 writer로 승격하고 proxy 트래픽을 점진적으로 연다. correlation ID, Audit chain, 오류율을 확인한 뒤 이전 노드는 격리 상태로 유지한다.

`backup.ts`에는 active DB를 덮어쓰는 REST 복구 endpoint가 없다. 파일 복원은 운영자가 격리된 디렉터리에서 수행하고, 기존 `POST /api/v1/backups`, `GET /api/v1/backups`, `POST /api/v1/integrity/verify`와 health/search/MCP smoke로 검증한다.

## Rolling update와 호환 Migration

NFR-014 변경은 다음 순서로 진행한다.

1. 새 코드가 기존 schema를 읽고, 기존 코드가 새 schema에서 계속 동작하는지 계약 시험한다. 혼합 버전 창의 DB 변경은 nullable 열 또는 안전한 기본값을 가진 열·새 table·새 index 추가만 허용한다.
2. `POST /api/v1/backups`를 실행해 `verified=true`를 확인하고 외부 복제 완료를 기다린다.
3. standby를 proxy에서 제외한 상태로 새 이미지로 교체한다. 복제 DB에서 migration과 `/healthz`, `/api/v1/health`, 검색, MCP smoke를 실행한다.
4. 기존 active의 신규 요청을 drain하고 최종 WAL/Object 차이를 적용한다. 새 standby를 유일한 writer인 active로 승격한 뒤 proxy의 primary를 바꾼다.
5. 이전 active를 새 이미지로 교체하고 복제를 다시 붙여 warm standby로 만든다. 오류 예산과 Audit chain이 정상인 것을 확인해 변경을 종료한다.

현재 `src/server/db.ts`의 증분 migration은 `PRAGMA table_info`로 열 존재 여부를 확인한 뒤 필요한 `ALTER TABLE ... ADD COLUMN`만 수행하는 defensive pattern을 사용한다. rename, drop, 열 의미 변경과 backfill 강제는 이 절차에서 제외한다. 그런 변경은 expand → 데이터 이행 → 모든 구버전 제거 → contract의 두 릴리스 이상으로 나누거나 별도 점검 창에서 수행한다. rollback은 DB down migration이 아니라 이전 이미지로 proxy를 되돌리는 방식이며, 이미 추가된 열은 유지한다.

## Target 규모와 Adapter 확장 경로

NFR-005의 Target 규모는 이 프로필에서 구조적 posture로 다룬다. `src/server/adapters.ts`의 `AdapterRegistry`는 이름별 등록·선택·시험 override를 제공하고 환경 변수로 구현을 선택한다.

| 경계 | 현재 구현 | 수평 확장 경로 |
|---|---|---|
| `VectorIndexAdapter` | 내장 검색/FTS 경로 | Tenant/collection shard를 가진 분산 Vector Index와 query router로 교체 |
| `GraphStoreAdapter` | 내장 SQLite Graph 조회 | 분산 Graph Store와 read replica로 교체 |
| `ObjectStoreAdapter` | 로컬 파일 Object Store | 버전·복제·WORM을 제공하는 외부 Object Store로 교체 |
| `ModelAdapter` | 내장 answer 경로 | 독립 model gateway pool로 교체 |
| `AgentRuntimeAdapter` | 내장 MCP runtime | Tenant별 격리 worker/queue pool로 교체 |

`PAIKP_VECTOR_INDEX_ADAPTER`, `PAIKP_GRAPH_STORE_ADAPTER`, `PAIKP_OBJECT_STORE_ADAPTER`, `PAIKP_MODEL_ADAPTER`, `PAIKP_AGENT_RUNTIME_ADAPTER`가 선택 seam이다. 이 경계 덕분에 REST/MCP와 도메인 type을 유지하면서 저장·실행 계층을 교체할 수 있다. 다만 10억/1억/10억과 동시 사용자 1만 명의 실제 충족 판정에는 SQLite canonical write 경로의 분산 저장소 전환, 부하 시험과 장애 시험이 별도로 필요하다.

## ACL 성능 Gate

`src/server/search-acl-performance.test.ts`의 NFR-029 Vitest는 기존 검색 test utility와 같은 검색 경로를 ACL predicate 없이 30회, 적용해 30회 실행하고 각각의 P95를 비교한다. 기준은 `(ACL P95 - baseline P95) / baseline P95 <= 0.20`이다. 짧은 로컬 측정의 scheduler/jitter가 지배적인 경우에는 관대한 noise guard로 skip해 flaky release 실패를 피하되, CI 성능 전용 runner와 운영 telemetry에서는 skip 비율과 실제 P95를 별도 추적한다. 이 단위 gate는 회귀 감지 장치이며 Enterprise 규모의 독립 부하 시험을 대체하지 않는다.
