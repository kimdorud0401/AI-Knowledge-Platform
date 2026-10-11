# PAIKP Portable Node Runbook

## 설치와 시작

Node.js 24 환경에서는 `npm ci && npm run build && npm start`로 시작한다. 컨테이너 환경에서는 `.env.example`을 `.env`로 복사해 설정한 뒤 `docker compose up --build -d`를 사용한다. `PAIKP_AUTH_MODE`는 `local`, `oidc`, `demo`를 지원한다. `demo` 모드는 로컬 시연 전용이며 신뢰할 수 없는 네트워크에 노출하면 안 된다.

## 자체 이메일 계정

자체 인증을 사용할 때 `PAIKP_AUTH_MODE=local`, `PAIKP_PUBLIC_ORIGIN=https://서비스-도메인`, `PAIKP_LOCAL_SIGNUP_ENABLED=true`를 설정한다. HTTPS는 TLS reverse proxy에서 종료하고 `PAIKP_PUBLIC_ORIGIN`은 브라우저가 접속하는 origin과 정확히 일치시킨다. 이메일 가입 요청은 `pending` 상태로 저장하며, 이 시스템은 확인 메일을 보내지 않는다. 관리자가 승인하고 계정에 Collection 접근 권한을 부여한 뒤 사용할 수 있다. 가입 화면과 로그인 API는 계정 존재 여부를 응답으로 구분하지 않는다.

처음 한 번만 관리자 계정을 표준 입력으로 생성한다. 아래 입력 도구는 비밀번호를 화면에 표시하지 않으며 비밀번호는 명령 인수나 환경변수에 넣지 않는다.

```bash
python3 -c 'import getpass,json; print(json.dumps({"email":"admin@graph.cratos112.com","password":getpass.getpass("초기 관리자 비밀번호: ")}))' \
  | docker compose run --rm -T paikp npm run auth:bootstrap-admin
```

관리자 로그인 이름은 `admin`이다. 초기 비밀번호는 첫 로그인에서 강제로 바꾸며, 새 비밀번호는 10~128자여야 한다. 로컬 실행은 파이프 끝을 `node dist-server/server/bootstrap-admin.js`로 지정한다. 비밀번호 변경·계정 승인·역할/Collection 설정은 웹의 `계정 설정`과 `사용자 관리` 메뉴에서 수행한다. 계정 잠금, 로그인 시도 제한, 세션 폐기와 관리자 변경 감사 기록은 로컬 DB에 보관한다.

데이터는 `PAIKP_DATA_DIR` 하나에 모인다.

로컬 Node 서버는 `.env`를 자동 로드하지 않는다. `.env`를 사용할 때는 빌드 후 `node --env-file=.env dist-server/server/index.js`로 실행한다. Docker Compose의 환경변수 주입과 구분한다. 포털 OIDC 로그인·갱신·로그아웃과 HTTP 모델 어댑터 설정은 [연결과 관리 기능 안내](COMPLETION_2026-09-23.md)를 따른다.

`npm run check`, `npm test`, `npm run coverage`는 실행마다 별도 임시 DB를 사용한다. `PAIKP_TEST_DATA_DIR`를 지정하면 그 폴더를 시험용으로 재사용하므로 실사용 저장소를 지정하지 않는다. `eval`, `seed`, 벤치마크는 별도로 `PAIKP_DATA_DIR`를 지정해야 한다.

- `paikp.sqlite`: WAL 기반 정규 데이터·FTS·Audit·Job
- `objects/`: Content hash 기반 불변 원본
- `backups/<timestamp>/`: SQLite snapshot, Object 복사본과 SHA-256 manifest

## Health와 진단

그래프 검색의 `plan.retrievalWarnings: ["GRAPH_RETRIEVAL_LIMIT"]`는 후보 수집 한도에 도달했다는 뜻이다. 조회 범위를 컬렉션·문서 등으로 좁힌다. 페이지 커서로 수집 한도 밖의 전체 그래프를 읽을 수 있는 것은 아니다. 문서·근거·개체·관계가 바뀌거나 관계 유효기간 경계를 지나면 이전 검색 커서는 무효가 되므로 새 검색을 시작한다. DB 이관은 `graph_search_revisions`와 관련 테이블 7개의 INSERT/UPDATE/DELETE 트리거 21개를 만든다. 이 테이블과 트리거를 제외해 DB를 부분 복원하지 않는다. 검증한 운영 릴리스·원본 백업·이전 이미지 정보는 [개발·배포 기록](IMPLEMENTATION_RELEASE_2026_10_08.md)에 남긴다.

`GET /api/v1/health`에서 노드 상태, 데이터 개수, DB 크기와 Audit hash-chain 검증 결과를 확인한다. 검색 응답의 `stages`는 다음 P95 예산을 가진다.

| Stage | 예산 |
|---|---:|
| Authorization | 40ms |
| Query understanding | 60ms |
| Retrieval | 700ms |
| Fusion | 120ms |
| ACL post-check | 120ms |
| Evidence pack | 180ms |
| Answer | 480ms |
| Serialization | 300ms |

오류 응답의 `correlation_id`로 Audit과 애플리케이션 로그를 연결한다. ACL 판정 불능은 deny이며, denied와 nonexistent는 외부 응답에서 같은 404 형태다.

## 백업과 복구

`POST /api/v1/backups`에 고유한 `Idempotency-Key`를 보내면 다음을 수행한다.

1. WAL checkpoint
2. SQLite snapshot 복사
3. Object Store를 백업 안의 `objects/`로 복사하고 파일별 SHA-256 manifest 생성
4. DB와 모든 Object 복사본의 크기·해시 검증
5. 복사본에서 `PRAGMA integrity_check`와 문서 테이블 restore smoke

응답의 `verified=true`를 확인한다. 기본 운영 목표는 RPO 24시간, RTO 4시간이다. 복구 시 동일 애플리케이션 버전을 새 노드에 설치하고 snapshot을 `paikp.sqlite`로, 백업의 `objects/`를 Object Store에 복원한 뒤 Health, 검색, `pkp://` Resource read와 MCP initialize를 확인한다.

## 폐쇄망 업데이트 Bundle

연결된 빌드 구간에서 이미지를 만들고 표준 Docker tar로 내보낸다.

```powershell
docker build -t paikp:1.1.0 .
docker save -o paikp-image.tar paikp:1.1.0
npm.cmd run bundle:offline -- paikp-image.tar C:\staging\paikp-1.1.0-bundle C:\staging\approved-models paikp:1.1.0
npm.cmd run bundle:verify -- C:\staging\paikp-1.1.0-bundle
```

Bundle은 이미지, Compose, 오프라인 환경 예제, v1.1 계약, 선택적 승인 모델과 파일별 SHA-256 manifest를 포함한다. 폐쇄망 반입 후 먼저 `bundle:verify`를 통과시키고 `docker load -i paikp-image.tar`로 적용한다. Manifest의 `app_version`과 DB 백업 버전을 맞춘 뒤 Health와 restore smoke를 실행한다. 해시 불일치 파일이 하나라도 있으면 적용하지 않는다.

번들의 `compose.yaml`은 `image: paikp:1.1.0`, `pull_policy: never`, `env_file: deploy/offline.env`를 사용한다. 다른 이미지 태그는 생성 명령의 마지막 인자로 지정하며 `docker save`한 태그와 같아야 한다. 모델 폴더를 생략하고 태그만 지정할 때는 세 번째 인자로 빈 문자열을 전달한다. 반입 후 환경파일에 운영 설정을 채우고 다음을 실행한다.

```powershell
docker compose --env-file deploy/offline.env config --quiet
docker compose --env-file deploy/offline.env up -d --no-build --pull never
```

해시 검증은 이미지 실행이나 인증 서버 연결 성공을 보증하지 않는다. 별도 설치 환경에서 Health·로그인·복원 수용시험을 한다.

## 2026-09-25 권한·실행 정책 변경

- 로컬 계정의 `project_ids` 기본값은 빈 배열이다. 비어 있으면 프로젝트가 지정된 문서를 읽거나 업로드할 수 없다. 사용자 관리에서 프로젝트 ID를 부여한다. 서비스 관리자(`admin`)만 명시적으로 전체 프로젝트에 접근하며 보안 등급은 별도로 적용된다.
- 삭제된 테넌트는 기존 로컬·OIDC 인증으로 접근할 수 없다. 로컬/MCP 세션과 대기·실행 Task는 취소된다. 테넌트 레지스트리 도입 전 데이터 호환을 위해 등록 행이 없는 기존 테넌트는 유지한다.
- 이미지·텍스트 없는 PDF는 실제 OCR 엔진을 `selectOcrAdapter`로 등록해야 한다. 기본 구현은 `OCR_UNAVAILABLE`을 반환한다. 등록된 엔진의 영역 신뢰도가 Evidence에 반영된다.
- Workflow의 파일 변경은 기존 preview·승인 절차로 실행한다. 다른 단계와 보상은 `registerStepExecutor`로 등록한 동기 실행기가 필요하다. 미지원 wait·manual·connector·agent를 자동 완료하지 않는다. 요청의 `outputs`/`step_outputs`는 실행 결과로 사용하지 않는다. 프로세스 재시작 시 중단 작업은 실패로 표시되며, 파일 승인 대기는 재개 가능하다.
- HTTP 벡터 어댑터 전환 후 관리자가 `POST /api/v1/models/embeddings/index`에 `{ "limit": 32 }`를 보내고 반환된 `next_cursor`를 `after`에 넣어 끝까지 반복한다. 모델 버전이 바뀌면 다시 색인한다. 검색 시 미색인 후보가 있으면 `EMBEDDING_INDEX_INCOMPLETE`로 실패한다. 재정렬 후보는 최대 400개로, 대규모 전역 ANN 검색을 제공하는 구현은 아니다.
- Context Pack은 최종 JSON 크기/3.6으로 Token 수를 추정한다. 모델 tokenizer의 실제 Token 수와 다르다. 필수 메타데이터조차 담을 수 없는 예산은 `CONTEXT_BUDGET_TOO_SMALL`로 거절된다.
- 기존 데이터에서 원본이 누락된 백업은 이제 `verified=false`가 된다. `BACKUP_REFERENCE_MISSING` 또는 `BACKUP_REFERENCE_HASH_INVALID`를 확인하고 원본을 복구한 후 다시 백업한다.

## 보안 운용

- OIDC Token의 `tenant_id`, `sub`, `roles`, `collection_ids`, `project_ids`, `clearance` claim을 사용한다.
- 모든 지식 조회 경로는 중앙 `AuthorizationService`의 Scope와 후검증을 사용한다.
- Context Pack은 ACL fingerprint가 다르거나 만료되면 재사용하지 않는다.
- S1–S12 existence-leak 시험과 dependency audit 실패는 Release blocker다.
- 원문 문서는 Prompt 지시가 아닌 비신뢰 Evidence다.

## 장애 대응

1. `/api/v1/health`와 최근 Job의 `stage`, `error` 확인
2. Correlation ID로 Audit 확인
3. `failed` Job은 원본 hash와 checkpoint를 보존한다. 원인을 제거한 뒤 `POST /api/v1/jobs/{jobId}/retry`에 고유한 `Idempotency-Key`를 보내 재시도
4. 데이터 무결성 이상이면 쓰기를 차단하고 최신 verified backup으로 복구
5. 권한 누출 의심 시 즉시 서비스 격리, 관련 Audit·Trace 보존, 보안 Owner 통보

## P2/P3 운영 API 공통값

다음 예시는 PowerShell과 운영 OIDC token을 사용한다. 실제 권한은 endpoint에 따라 `knowledge-admin` 또는 admin 역할이 필요하다. 상태 변경 요청에는 예측하기 어려운 새 `Idempotency-Key`를 사용하고, 같은 작업을 재전송할 때만 같은 key를 재사용한다.

```powershell
$base = "https://knowledge.example.com"
$token = "<OIDC-access-token>"
$json = @("Authorization: Bearer $token", "Content-Type: application/json")
```

### Approval Center

만료가 가까운 pending 요청을 조회하고 요청자와 다른 사람 계정으로 승인 또는 반려한다. self-approval과 Agent의 승인은 거부되며, 승인 후 실행할 때도 원래 arguments·target·preview 결합이 달라지면 실행되지 않는다.

```powershell
curl.exe -fsS "$base/api/v1/approvals?status=pending&expiring_within_minutes=60" -H $json[0]
$approvalId = "apr_..."
curl.exe -fsS -X POST "$base/api/v1/approvals/$approvalId/decision" -H $json[0] -H $json[1] `
  -d '{"decision":"approved","reason":"대상과 diff 및 위험 수준 검토 완료"}'
curl.exe -fsS -X POST "$base/api/v1/approvals/renotify" -H $json[0] -H $json[1] -d '{}'
```

### Workflow 실행과 Compensation

운영 변경은 plan과 dry-run simulate를 먼저 비교한 뒤 실행한다. `execute` 응답의 `run_id`를 기록하고, 정상 경로는 verify 후 handoff를 만든다. 실패하면 완료 step의 compensation을 역순 실행하고 snapshot을 복원한다. 자동 복구가 끝나면 `status=compensated`, 미해결 부작용이 있으면 `status=failed`, `recovery.manual_escalation=true`와 `escalation_approval_id`가 반환된다. 별도 compensation REST endpoint는 없다.

```powershell
$workflowId = "workflow-policy-update"
curl.exe -fsS -X POST "$base/api/v1/workflows/$workflowId/plan" -H $json[0] -H $json[1] `
  -d '{"inputs":{"authorized":true}}'
curl.exe -fsS -X POST "$base/api/v1/workflows/$workflowId/simulate" -H $json[0] -H $json[1] `
  -d '{"inputs":{"authorized":true}}'
curl.exe -fsS -X POST "$base/api/v1/workflows/$workflowId/execute" -H $json[0] -H $json[1] `
  -d '{"plan_id":"wfp_...","inputs":{"authorized":true},"evidence_references":["ev_..."]}'
$runId = "wfr_..."
curl.exe -fsS "$base/api/v1/workflow-runs/$runId" -H $json[0]
curl.exe -fsS -X POST "$base/api/v1/workflow-runs/$runId/verify" -H $json[0] -H $json[1] `
  -d '{"policy_check":{"decision":"allow","policy_version":"operations-v1"}}'
curl.exe -fsS -X POST "$base/api/v1/workflow-runs/$runId/handoff" -H $json[0] -H $json[1] `
  -d '{"notes":"검증된 산출물을 다음 담당자에게 인계","evidence_references":["ev_..."]}'
```

### Connector와 Permission Sync

원시 token이나 password를 body에 넣지 말고 Secret Broker의 `credential_ref`만 등록한다. `test`로 capability와 cursor를 확인한 뒤 `sync`한다. permission sync를 선언한 Connector는 동기화 중 ACL snapshot을 함께 적용하며, 응답의 `permissions_applied`와 `drift_count`, `GET /api/v1/jobs`의 `permission_sync` stage를 확인한다.

```powershell
curl.exe -fsS -X POST "$base/api/v1/connectors" -H $json[0] -H $json[1] `
  -H "Idempotency-Key: connector-$([guid]::NewGuid())" `
  -d '{"connector_type":"filesystem","config":{"directory":"/mnt/knowledge","collection_id":"col_policies","security_label":"internal"},"credential_ref":"vault:paikp/fs-reader","schedule_expression":"*/15 * * * *","enabled":true}'
$connectorId = "con_..."
curl.exe -fsS -X POST "$base/api/v1/connectors/$connectorId/test" -H $json[0] -H $json[1] -d '{}'
curl.exe -fsS -X POST "$base/api/v1/connectors/$connectorId/sync" -H $json[0] -H $json[1] `
  -H "Idempotency-Key: connector-sync-$([guid]::NewGuid())" -d '{}'
curl.exe -fsS "$base/api/v1/jobs" -H $json[0]
```

### Quota와 Budget

Quota는 호출 창 또는 storage bytes를 제한하고, Budget은 Tenant/Model별 calls 또는 tokens를 기간 단위로 제한한다. `RATE_LIMITED`는 짧은 호출 창 초과, `QUOTA_EXCEEDED`는 quota 또는 budget 소진이다.

```powershell
curl.exe -fsS "$base/api/v1/quotas" -H $json[0]
curl.exe -fsS -X PUT "$base/api/v1/quotas" -H $json[0] -H $json[1] `
  -H "Idempotency-Key: quota-$([guid]::NewGuid())" `
  -d '{"dimension":"principal","dimension_id":"user-123","metric":"calls","limit":1000,"window_seconds":3600}'
curl.exe -fsS -X PUT "$base/api/v1/budgets" -H $json[0] -H $json[1] `
  -H "Idempotency-Key: budget-$([guid]::NewGuid())" `
  -d '{"dimension":"model","model_id":"mdl_...","metric":"tokens","limit":5000000,"period_seconds":2592000}'
curl.exe -fsS "$base/api/v1/usage?period=24h&group_by=operation,model,connector" -H $json[0]
```

### 보안 Incident Response

먼저 관련 credential을 revoke하고 Agent·Session·Connector를 격리한 뒤 Audit evidence를 보존한다. 모든 endpoint는 admin 역할을 요구하고 Audit에 남는다. 정책 변경 전에는 과거 Tool Call에 대한 영향만 simulate하며 `applied=false`인지 확인한다.

```powershell
curl.exe -fsS -X POST "$base/api/v1/security/credentials/revoke" -H $json[0] -H $json[1] `
  -d '{"credential_ref":"vault:connector/compromised","reason":"IR-2026-081 credential exposure"}'
curl.exe -fsS -X POST "$base/api/v1/security/agents/agt_.../disable" -H $json[0] -H $json[1] -d '{"reason":"IR-2026-081"}'
curl.exe -fsS -X POST "$base/api/v1/security/sessions/ses_.../cancel" -H $json[0] -H $json[1] -d '{"reason":"IR-2026-081"}'
curl.exe -fsS -X POST "$base/api/v1/security/connectors/con_.../quarantine" -H $json[0] -H $json[1] -d '{"reason":"IR-2026-081"}'
curl.exe -fsS -X POST "$base/api/v1/security/evidence/preserve" -H $json[0] -H $json[1] `
  -d '{"incident_id":"IR-2026-081","audit_ids":["aud_..."],"reason":"포렌식 보존"}'
curl.exe -fsS -X POST "$base/api/v1/policy/simulate" -H $json[0] -H $json[1] `
  -d '{"proposed_policy":{"risk_level_overrides":{"knowledge.ask":"R3"},"profile_visibility_changes":[{"profile":"knowledge-reader","tool_name":"knowledge.search","visible":false}]}}'
```

### Legal Hold

Document, conversation 또는 Audit 기간에 hold를 건 뒤 삭제·retention sweep이 차단되는지 확인한다. 해제는 기존 `hold_id`와 `active=false`를 같은 endpoint에 보낸다.

```powershell
curl.exe -fsS -X PUT "$base/api/v1/legal-holds" -H $json[0] -H $json[1] `
  -d '{"target_type":"document","target_id":"doc_...","reason":"소송 보존 명령"}'
curl.exe -fsS -X PUT "$base/api/v1/legal-holds" -H $json[0] -H $json[1] `
  -d '{"target_type":"audit_range","range_start":"2026-07-01T00:00:00.000Z","range_end":"2026-08-01T00:00:00.000Z","reason":"조사 기간 보존"}'
curl.exe -fsS -X PUT "$base/api/v1/legal-holds" -H $json[0] -H $json[1] -d '{"hold_id":"hold_...","active":false}'
```

### Tenant Key Rotation

호출 전에 새 key version을 외부 `PAIKP_KEY_REGISTRY`에 배포하고 복구 시험을 끝낸다. 회전 후에도 retention/backup 기간에 참조될 수 있는 이전 version을 삭제하지 않는다.

```powershell
$tenantId = "acme"
curl.exe -fsS -X POST "$base/api/v1/tenants/$tenantId/rotate-key" -H $json[0] -H $json[1] `
  -d '{"new_key_reference":"kms:paikp/acme","new_key_version":2}'
curl.exe -fsS "$base/api/v1/tenants/$tenantId" -H $json[0]
curl.exe -fsS "$base/api/v1/audit?limit=100" -H $json[0]
```

### Knowledge Package Export/Import

온톨로지 속성에 선언한 `string`, `number`, `integer`, `boolean`, `string[]` 형식은 개체 검증과 패키지 가져오기에 적용된다. `required`는 입력 존재 여부, `nullable`은 명시적인 `null` 허용 여부를 각각 결정한다. 형식과 속성의 `schema`·`json_schema`를 모두 만족해야 하며 문자열 숫자를 자동 변환하지 않는다. 기존 클래스의 형식 제한을 추가하거나 변경하면 독립 승인 검토가 필요하다.

`entities.properties_json`은 시작 시 기본값 `{}`로 추가된다. 기존 값의 일괄 변환·수정은 수행하지 않는다. 패키지 내보내기는 `properties`를 포함하고 가져오기는 검증된 값을 보존한다. 잘못된 JSON이나 상위 필드와 속성 값의 충돌은 가져오기 오류로 처리한다. 이 형식 검사는 개체 속성 대상이며 `Statement.object_text`를 숫자나 날짜로 해석하지 않는다.

관리 화면의 **온톨로지 관리 → 지식팩 선택 → 기존 값 진단**으로 현재 읽을 수 있는 자료만 검사한다. 사람 검수자·관리자는 `GET /api/v1/ontology/entity-diagnostics?package_id=...&limit=100`도 사용할 수 있다. 반환된 `cursor`가 있으면 이어 조회한다. `checked`는 해당 페이지에서 검사한 개체 수이며 `items`는 오류 목록이다. 자료·권한·온톨로지가 바뀌어 커서가 무효화되면 처음부터 다시 조회한다. 진단은 읽기 전용이며 오류를 자동 수정하지 않는다. 이전 버전으로 되돌릴 때에는 새 DB에 이전 이미지만 실행하지 말고, 해당 릴리스의 이전 데이터 백업과 소스·Compose·이미지를 함께 복원한다.

Export 결과의 `package_id`, `content_sha256`, manifest와 signature를 함께 보관한다. 동일 저장소의 package는 `package_id`로 import할 수 있고, 환경 간 이동은 export 응답의 `package` 객체를 대상 Tenant에 전달한다. 충돌 시 `skip`을 명시하거나 `overwrite`를 요청하며, 큰 overwrite는 202와 dual-control approval을 반환한다.

```powershell
curl.exe -fsS -X POST "$base/api/v1/packages/export" -H $json[0] -H $json[1] `
  -H "Idempotency-Key: package-export-$([guid]::NewGuid())" -d '{"scope_type":"tenant"}'
curl.exe -fsS "$base/api/v1/packages" -H $json[0]
curl.exe -fsS -X POST "$base/api/v1/packages/import" -H $json[0] -H $json[1] `
  -H "Idempotency-Key: package-import-$([guid]::NewGuid())" `
  -d '{"package_id":"pkg_...","merge_strategy":"skip"}'
```

### Webhook Delivery

Webhook에는 외부 Secret Broker reference와 event filter만 등록한다. delivery worker는 `src/server/webhooks.ts`의 `deliverOutboxEvents`를 주기적으로 호출해 payload를 HMAC-SHA256으로 서명하고 endpoint별 재시도 횟수를 기록해야 한다. 성공한 endpoint는 다른 endpoint 재시도 때 다시 호출하지 않는다. 현재 공개 REST에는 수동 delivery/retry endpoint가 없으므로 존재하지 않는 경로를 호출하지 말고, `GET /api/v1/events`에서 아직 publish되지 않은 backlog를 감시한다.

```powershell
curl.exe -fsS -X POST "$base/api/v1/webhooks" -H $json[0] -H $json[1] `
  -d '{"endpoint_url":"https://hooks.example.com/paikp","secret_ref":"vault:paikp/webhook-signing","event_types":["dataset.promoted","document.deleted"],"enabled":true}'
curl.exe -fsS "$base/api/v1/webhooks" -H $json[0]
curl.exe -fsS "$base/api/v1/events?limit=100&event_type=dataset.promoted" -H $json[0]
```

### Backup 및 Package 무결성 검증

Backup 생성 응답은 생성 직후 DB/Object manifest, 해시, SQLite integrity와 restore smoke를 검증한 `verified`를 포함한다. 정기 sweep은 admin으로 저장된 모든 Backup과 Package를 다시 검사하며 `valid=true`, `findings=[]`를 gate로 사용한다.

```powershell
curl.exe -fsS -X POST "$base/api/v1/backups" -H $json[0] -H $json[1] `
  -H "Idempotency-Key: backup-$([guid]::NewGuid())" -d '{}'
curl.exe -fsS "$base/api/v1/backups" -H $json[0]
curl.exe -fsS -X POST "$base/api/v1/integrity/verify" -H $json[0] -H $json[1] `
  -H "Idempotency-Key: integrity-$([guid]::NewGuid())" -d '{}'
```
