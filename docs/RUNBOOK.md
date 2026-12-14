# PAIKP Portable Node Runbook

## 설치와 시작

[처음 설치](INSTALL.md) · [사용자 매뉴얼](USER_MANUAL.html) · [배포·원복 절차](../deploy/PRODUCTION_RUNBOOK.ko.md) · [점검 기록](VALIDATION.md)

저장소 루트에서 Node.js 24.x로 `npm ci`, `npm run build`, `npm start` 순으로 실행한다. Docker 이미지는 Node.js 24.21.0을 사용한다. `.env.example`은 설정 항목의 예시다. 기본 인증 `demo`는 신뢰하는 환경의 시연 전용이다. 팀 서버는 아래 설정을 완료한 뒤 공개한다.

## 운영 배포 전 확인

| 확인할 사항 | 설정과 판정 기준 |
|---|---|
| 실행 위치 | Node.js 직접 운영 시 `NODE_ENV=production`을 지정한다. `PAIKP_DATA_DIR`와 테넌트 ID를 기존 설치와 대조한다. 컨테이너는 `/var/lib/paikp` 마운트를 확인한다. |
| 인증과 가입 | `PAIKP_AUTH_MODE=local` 또는 `oidc`를 명시한다. 자체 회원 가입을 받지 않으면 `PAIKP_LOCAL_SIGNUP_ENABLED=false`를 사용한다. |
| 브라우저 출처 | `PAIKP_PUBLIC_ORIGIN=https://knowledge.example.com`과 `PAIKP_MCP_ALLOWED_ORIGINS=https://knowledge.example.com`을 실제 HTTPS 주소로 맞춘다. 경로와 끝 슬래시는 제외한다. 여러 MCP 출처는 쉼표로 구분한다. |
| 프록시 | `/mcp` POST에 Authorization과 MCP 헤더를 전달한다. 원래 요청의 Origin을 보존한다. HTTPS 전달 헤더와 리디렉션을 [배포 안내](../deploy/README.md) 순서로 확인한다. |
| 키와 원본 보관 | `PAIKP_MASTER_KEY`와 `PAIKP_KEY_REGISTRY`를 비밀 저장소에서 주입한다. 기존 키 버전, DB, 원본, 모델 자격 증명의 복구 경로를 점검한다. |
| 파일 검사 | 사설 ClamD 주소·포트와 서명 갱신을 확인한다. 검사 불가 시 업로드가 거절된다. 운영에서 검사를 생략하지 않는다. |
| 모델 | `PAIKP_OFFLINE`과 어댑터, 조직별 고정 모델, 별도 사실 검증 모델까지 점검한다. Compose 기본값은 오프라인이다. 모델 원점 허용 목록과 브라우저 MCP 출처 목록은 독립적이다. |

### 조직 인증 서버

`PAIKP_AUTH_MODE=oidc`에서 발급자 `PAIKP_OIDC_ISSUER`, 대상 `PAIKP_OIDC_AUDIENCE`, 공개 키 주소 `PAIKP_OIDC_JWKS_URI`를 설정한다. 포털 로그인에는 `PAIKP_OIDC_CLIENT_ID`, `PAIKP_OIDC_REDIRECT_URI`, `PAIKP_OIDC_AUTHORIZATION_ENDPOINT`, `PAIKP_OIDC_TOKEN_ENDPOINT`를 추가한다. 비밀 클라이언트라면 `PAIKP_OIDC_CLIENT_SECRET`도 주입한다. 인증 서버에 `https://knowledge.example.com/auth/callback`과 같은 실제 콜백을 정확히 등록한다. 로그인 후 `GET /api/v1/me`에서 역할·자료 범위를 확인한다. MCP 클라이언트에는 조직 인증 서버가 발급한 유효한 접근 토큰을 사용한다.

`start`, `dev:api`, HTTP 벤치마크는 `--no-maglev`로 실행한다. Windows 11 빌드 26200·Node 24.15.0에서 작업자 네이티브 종료 코드 `0xC0000409`가 재현되어 적용한 호환 설정이며, Windows 테스트 작업자에도 같은 설정을 사용한다. [Node.js 관련 오류 보고](https://github.com/nodejs/node/issues/62260)와 증상이 일치하지만 네이티브 덤프로 동일 원인을 확정한 것은 아니다. 수정된 Node 릴리스에서 반복 검증하기 전까지 유지한다. Windows에서 Node를 직접 실행하는 경우에도 이 인수를 지정한다. 다른 JIT 단계는 유지하며, 처리량은 해당 설정으로 측정한다.

## 자체 이메일 계정

자체 인증을 사용할 때 `PAIKP_AUTH_MODE=local`, `PAIKP_PUBLIC_ORIGIN=https://서비스-도메인`, `PAIKP_LOCAL_SIGNUP_ENABLED=true`를 설정한다. HTTPS는 TLS reverse proxy에서 종료하고 `PAIKP_PUBLIC_ORIGIN`은 브라우저가 접속하는 origin과 정확히 일치시킨다. 이메일 가입 요청은 `pending` 상태로 저장하며, 이 시스템은 확인 메일을 보내지 않는다. 관리자가 승인하고 계정에 Collection 접근 권한을 부여한 뒤 사용할 수 있다. 가입 화면과 로그인 API는 계정 존재 여부를 응답으로 구분하지 않는다.

처음 한 번만 관리자 계정을 표준 입력으로 생성한다. 아래 입력 도구는 비밀번호를 화면에 표시하지 않으며 비밀번호는 명령 인수나 환경변수에 넣지 않는다.

```bash
python3 -c 'import getpass,json; print(json.dumps({"email":"admin@example.com","password":getpass.getpass("초기 관리자 비밀번호: ")}))' \
  | docker compose run --rm -T paikp npm run auth:bootstrap-admin
```

관리자 로그인 이름은 `admin`이다. 초기 비밀번호는 첫 로그인에서 강제로 바꾸며, 새 비밀번호는 10~128자여야 한다. Node.js 직접 설치는 [환경 파일을 지정한 초기화 명령](INSTALL.md#자체-계정)을 사용한다. 위 컨테이너 명령은 Compose로 환경변수가 주입된 경우에 사용한다. 비밀번호 변경·계정 승인·역할/Collection 설정은 웹의 `계정 설정`과 `사용자 관리` 메뉴에서 수행한다. 계정 잠금, 로그인 시도 제한, 세션 폐기와 관리자 변경 감사 기록은 로컬 DB에 보관한다.

데이터는 `PAIKP_DATA_DIR` 하나에 모인다.

`npm start`는 `.env`와 `.env.codex`가 있으면 로드한다. Node 진입점을 직접 실행할 때는 `node --no-maglev --env-file=.env dist-server/server/index.js`로 환경파일을 지정한다. Docker Compose의 환경변수 주입과 구분한다. 인증은 [조직 인증 서버](#조직-인증-서버), 생성과 임베딩은 [모델 교체](#모델-교체와-색인-상태)를 따른다.

`npm run check`, `npm test`, `npm run coverage`는 실행마다 별도 임시 DB를 사용한다. `PAIKP_TEST_DATA_DIR`를 지정하면 그 폴더를 시험용으로 재사용하므로 실사용 저장소를 지정하지 않는다. 평가기와 HTTP 벤치마크도 시험 저장소를 분리한다. `seed`는 실제 자료를 추가하므로 실행 대상의 `PAIKP_DATA_DIR`를 반드시 확인한다.

- `paikp.sqlite`: WAL 기반 정규 데이터·FTS·Audit·Job
- `objects/`: Content hash 기반 불변 원본
- `backups/<timestamp>/`: SQLite snapshot, Object 복사본과 SHA-256 manifest

## MCP 연결과 토큰 관리

자체 계정으로 로그인한 소유자는 **MCP 연결 → 내 연결**에서 자료 범위와 두 기한을 점검한다. 서버는 연결에 위임한 권한과 소유자의 현재 권한을 모두 검사한다. 시연 모드에서는 설정 미리보기와 웹 검색 체험을 사용한다.

| 관리 대상 | 기본값 | 변경과 만료 |
|---|---|---|
| 접근 토큰 | 1시간 | 1일·7일·30일·90일·직접 지정(1~3650일)·무기한 선택 가능. 연결 종료일을 넘길 수 없다. |
| 연결과 갱신 토큰 | 30일 | 기한이 끝나면 새 연결을 발급한다. 무기한 접근 토큰을 쓰려면 연결도 무기한이어야 한다. |
| 권한과 기간 | 검색만 허용 | **이 설정으로 새 연결 준비**에서 다시 지정한다. 새 앱 설정을 검증한 뒤 이전 연결을 회수한다. |

- **일상 확인** · 사용 앱과 담당자를 이름에 남기고 불필요한 컬렉션·프로젝트와 무기한 연결을 정기 점검한다. 자격 증명은 발급·교체 직후에만 확인할 수 있다. 무기한도 회수할 수 있다.
- **수동 교체** · 앱의 자동 갱신을 중지한다. **토큰 교체**를 실행하고 두 값을 함께 교체한다. 기존 값은 즉시 폐기되며 권한과 연결 만료일은 유지된다. Pi는 `CRATOS_ACCESS_TOKEN`을 바꾸고 다시 시작한다.
- **자동 갱신** · `POST /auth/agent/token`에 갱신 토큰을 한 번만 제출한다. 연결마다 갱신 작업을 직렬화한다. 사용한 갱신 토큰을 다시 보내면 전체 연결이 회수된다. 응답을 잃으면 웹에서 회수 후 재발급한다. [요청과 응답 필드](AGENT_INTEGRATION.md#연결-정보)를 참고한다.
- **유출 또는 기기 분실** · **연결 회수**를 즉시 실행한다. 기존 토큰이 거절되는지 확인하고 접근 기록과 영향을 조사한다. 토큰을 로그·채팅·이슈에 첨부하지 않는다.

| 증상 | 확인 순서 |
|---|---|
| 401 | 접근 토큰 여부, Bearer 형식, 만료·교체·회수, 앱 재시작 여부 |
| 403 | 브라우저 출처, 소유자의 현재 역할, 위임 작업·자료 범위, 프록시 정책 |
| 405 | 브라우저 주소창의 GET 대신 Streamable HTTP 클라이언트에서 `POST /mcp` 사용 |
| 교체 시 409 | 다른 탭 또는 자동 갱신 여부 확인 후 최신 목록과 revision 조회 |
| 연결 성공 후 검색 결과 없음 | 동일한 계정과 연결에서 수집 완료 여부·컬렉션·프로젝트·보안 등급·검색어 비교 |
| Pi에서만 도구 누락 | [Pi 기본 MCP와 어댑터별 이름](AGENT_INTEGRATION.md#pi에서-로컬-모델로-검색하기), 설정 파일 우선순위, 도구 호출 지원 모델 확인 |

## Health와 진단

공개 `GET /healthz`는 프로세스 응답을 확인한다. `GET /api/v1/health`도 일반 사용자에게는 요약만 제공한다. 관리자는 HTTP 200과 함께 `status`를 확인한다. `degraded`이면 감사 체인·파일 검사기·모델 설정·미완료 색인을 조사한다. `unknown`이면 설정된 모델에 연결 검사를 실행한다. 검사 후에도 상태는 실시간 공급자 점검 결과를 반영하지 않는다. `recovery.status`는 별도 복구 시험으로 관리한다.

그래프 검색의 `plan.retrievalWarnings: ["GRAPH_RETRIEVAL_LIMIT"]`는 후보 수집 한도에 도달했다는 뜻이다. 조회 범위를 컬렉션·문서 등으로 좁힌다. 페이지 커서로 수집 한도 밖의 전체 그래프를 읽을 수 있는 것은 아니다. 문서·근거·개체·관계가 바뀌거나 관계 유효기간 경계를 지나면 이전 검색 커서는 무효가 되므로 새 검색을 시작한다. DB의 `graph_search_revisions`, `search_read_revisions`, `provider_vector_revisions`와 관련 트리거를 제외해 부분 복원하지 않는다. 최신 결과는 [출시 보완 기록](RELEASE_READINESS_PLAN_2026_10_16.md)에 남긴다.

운영의 내장 검색은 독립 프로세스에서 실행한다. `PAIKP_SEARCH_WORKERS`는 0~8이며 운영 기본값은 CPU 수에 따라 정해진다. 0은 동기 검색이다. 대기와 실행 합계는 200개, 요청 제한 시간은 대기 시간을 포함해 15초다. 처리 중 자료·권한이 바뀌면 409/403으로 중단하고, 과부하는 429, 작업자 장애는 503으로 반환한다. 작업자 수를 올릴 때 전체 프로세스의 메모리와 디스크 부하를 함께 측정한다.

관리자 권한의 `GET /api/v1/health`에서 노드 상태, 데이터 개수, DB 크기와 Audit hash-chain 검증 결과를 확인한다. 검색 응답의 `stages`는 다음 P95 예산을 가진다.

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

1. `VACUUM INTO`로 WAL을 포함하는 일관된 SQLite snapshot 생성
2. snapshot의 SHA-256 계산
3. Object Store를 백업 안의 `objects/`로 복사하고 파일별 SHA-256 manifest 생성
4. DB와 모든 Object 복사본의 크기·해시 검증
5. 복사본에서 `PRAGMA integrity_check`와 문서 테이블 restore smoke

응답의 `verified=true`를 확인한다. 이는 파일 무결성과 복사본 DB 검사 결과이며 실제 서비스 복원 완료를 의미하지 않는다. RPO·RTO는 운영 백업 주기와 별도 노드의 복구 시험으로 정하고 측정 결과를 기록한다. 복구 시 동일 애플리케이션 버전을 새 노드에 설치하고 snapshot을 `paikp.sqlite`로, 백업의 `objects/`를 Object Store에 복원한 뒤 Health, 검색, `pkp://` Resource read와 MCP initialize를 확인한다.

현재 백업은 전체 노드의 DB와 Object Store를 동기식으로 복사한다. 테넌트 ID는 관리 목록의 소유 표시이며 고객별 분리 백업이 아니다. 큰 백업은 요청 처리를 지연시킬 수 있으므로 사내 단일 노드 배포에서는 유지보수 시간에 실행하고, 다중 고객 서비스에는 별도의 격리·온라인 백업 경로를 검증해야 한다.

서비스를 멈추지 않는 운영 백업에는 `npm run backup:create` 또는 `docker exec paikp-paikp-1 node dist-server/server/backup-cli.js`를 사용한다. 별도 읽기 연결을 사용하므로 진행 중인 작업을 복구 대상으로 변경하지 않는다. 기본 테넌트의 관리 목록에 기록하되 백업 범위는 전체 노드다. `deploy/paikp-backup.service`와 `.timer`는 매일 02:00 UTC에 검증 백업을 만들고 자동 생성 표시와 manifest가 일치하는 14일 초과 백업만 정리한다. 수동·배포 백업은 정리하지 않는다. 설치 후 `systemctl enable --now paikp-backup.timer`, `systemctl start paikp-backup.service`를 실행하고 `journalctl -u paikp-backup.service`, `systemctl list-timers paikp-backup.timer`로 성공과 다음 실행을 확인한다. 백업 전 여유 공간 2GiB 미만이면 실패한다.

같은 서버의 일일 백업은 서버 전체 손실에 대한 복구 보장이 아니다. DB·원본과 별도로 환경파일의 암호화 키와 Codex 인증 자료를 보호해 보관해야 한다. 이번 복구 시험의 Windows 보관본은 `%LOCALAPPDATA%\PAIKP\recovery\release-20261016`에 있으며 현재 사용자와 SYSTEM만 접근한다. 환경파일과 Codex 인증은 현재 Windows 계정의 DPAPI로 암호화되므로 해당 사용자 프로필과 장비에 의존한다. 조직의 별도 키 보관소와 자동 외부 복제는 별도 인프라가 있어야 한다.

## 업데이트와 원복

1. 현재 소스 커밋 또는 이미지 ID, 데이터 마운트, 키 버전, 두 모델과 검증기 선택을 기록한다. 토큰 원문은 기록하지 않는다. `npm run backup:create` 결과와 외부 복사본을 확인한다.
2. 쓰기와 작업 실행을 중지하고 동일 시점의 DB·객체·설정을 보존한다. SQLite가 실행 중일 때 DB 파일 하나만 복사하지 않는다. 격리된 복제본에서 새 버전으로 먼저 기동한다.
3. Node.js는 새 릴리스 폴더에서 `npm ci`와 `npm run build`를 수행하고 기존 데이터 경로를 명시한다. Compose는 마운트와 이미지 태그, 주입된 설정을 점검하고 컨테이너를 재생성한다. 기존 볼륨을 삭제하지 않는다.
4. 로그인·기존 자료 검색·원문 열기·업로드·권한 거부·MCP 읽기·모델 응답을 확인한다. 이전 토큰으로 연결을 검사하되 갱신 토큰을 재사용하지 않는다.
5. 실패 시 쓰기를 중지하고 변경 이후 자료를 별도 보존한다. 이전 이미지와 그 시점의 DB·객체·키를 함께 복구한다. 복구 시점 이후에 회수한 연결이나 세션이 되살아날 수 있다. 외부 공개 전에 다시 회수하고 새 자격 증명을 배포한다. 환경별 명령은 [운영 원복 절차](../deploy/PRODUCTION_RUNBOOK.ko.md#6-이전-버전-복구)를 따른다.

## 모델 교체와 색인 상태

**운영과 감사 → 모델 선택 설정**에서 구성 요소별로 서버 기본 설정, 내장 기능, 등록 모델을 선택한다. 지식 관리자(`knowledge-admin`)는 **로컬 모델 연결**도 사용할 수 있다.

1. 작업 전 답변·임베딩·검증 모델의 현재 선택을 기록한다. `PAIKP_PROVIDER_ORIGINS`에 승인한 루프백 원점만 추가한다. 예시는 `http://127.0.0.1:11434`이다. `/v1`은 자동으로 붙는다.
2. 재시작 후 **모델 목록 불러오기**로 `/v1/models` 응답을 확인한다. 리디렉션과 인증키 전달은 지원하지 않는다. 503이면 모델 로딩 상태와 컨테이너 내부에서 본 주소를 확인한다. [로컬 모델 API](AGENT_INTEGRATION.md#지식-서버의-로컬-모델-연결)를 참고한다.
3. 용도에 맞는 ID와 변경 이유를 저장한다. 등록과 조직별 선택이 함께 저장된다. 409가 발생하면 최신 설정과 다른 관리자의 변경을 검토한다. 실패 시 기존 모델을 직접 재선택한다.
4. **연결 검사** 후 실제 자료로 `knowledge.search`와 `knowledge.ask`를 구분해 확인한다. 근거 부족·검증 실패로 답변이 보류되면 원문과 사실 검증 모델부터 점검한다. CPU 추론에서는 서버의 `PAIKP_PROVIDER_TIMEOUT_MS`(기본 30000ms, 호출별)와 Pi의 `timeout`(초, 도구 요청 전체)을 구분한다. 프록시 제한도 확인한다.

운영 화면의 **답변과 검색 모델**에서 답변 모델과 임베딩 모델을 각각 선택한다. 설정 저장 후 **연결 검사**를 실행하면 고객 문서 대신 합성 입력으로 응답 형식을 확인한다. 검사는 사용량을 소모할 수 있고, 검사 성공은 실제 질문의 정답률을 보장하지 않는다. `POST /api/v1/model-settings/{llm|embedding}/test`의 요청 본문은 현재 설정의 `{"revision": 숫자}`다. 관리자 사용자·동일 출처 요청만 허용한다.

HTTP 모델의 `capabilities_json.api="responses"`는 답변과 사실 검증에 동일하게 적용한다. Codex 연결은 등록된 `model`과 `reasoning_effort`를 사용한다. 실제 모델 지원 여부는 연결 검사로 확인한다. 답변 생성 후 설정된 사실 검증기가 원문 전체 문맥을 두 차례 대조한다. 검증기가 꺼져 있거나 문맥이 너무 크거나 의미가 확인되지 않으면 생성 문장을 반환하지 않는다. 이 검사는 검색된 출처에 대한 검증이며 전체 지식의 진위를 보증하지 않는다.

정상 생성 답변은 보통 답변 1회와 의미 검증 2회의 모델 호출을 사용한다. 의미 검증에 실패하면 한 번만 다시 작성하며 같은 두 검토를 다시 통과해야 한다. 추가 호출도 사용량과 예산에 반영한다. 권한·원문·모델 변경이나 검증 비활성화는 재작성으로 우회하지 않는다. 원문 문맥 합계 160,000자 및 검증기의 입력 바이트 상한을 초과하면 보류한다. 실제 답변 완료 시간과 비용은 검색 HTTP 지연과 별도로 측정한다. 두 검토는 서로 다른 검토 지시를 사용하며, 독립 공급자 검증이 필요하면 별도 사실 검증 모델을 지정한다.

임베딩 모델을 바꾼 뒤 **원문 색인 시작**을 실행한다. 저장된 동일 내용의 벡터는 재사용한다. 새 문서는 색인 전에도 키워드로 검색할 수 있고, 기존 벡터는 계속 사용한다. 이전 모델의 벡터는 보존하므로 모델을 되돌리면 재사용할 수 있다. 색인 상태가 바뀌면 이전 검색 커서는 무효화되므로 첫 페이지부터 다시 조회한다.

HTTP 의미 검색은 현재 권한과 검색 조건에 맞는 전체 저장 벡터를 순회하고 상위 160개만 메모리에 유지한다. 이전 5,000개 절단은 제거했다. 미색인 자료가 있으면 `EMBEDDING_INDEX_INCOMPLETE`를 결과와 Context Pack에 표시하며 키워드 검색을 함께 사용한다. 현재 구현은 선형 순회이므로 대규모 의미 검색의 지연은 별도 측정해야 한다. 내장 검색은 학습된 의미 모델이 아닌 토큰 특징을 사용한다.

키워드 검색은 접근 가능한 후보를 FTS 순위로 정렬한다. 키워드 후보가 상한 160개에 도달하면 공통 글자 조합의 광범위한 n-gram 탐색을 생략하고, 후보가 부족할 때 보완 탐색한다. 실행한 검색 경로는 `plan.routes`에서 확인한다.

관리자 Health의 `healthy`는 기본 구성과 감사 기록 점검, `unknown`은 외부 연결 미검증, `degraded`는 구성 오류·미완료 색인·점검 한도 등을 나타낸다. `/healthz`는 프로세스 생존 확인용이며 출시 합격 판정에 사용하지 않는다.

## 업로드 용량과 진행 확인

운영 업로드는 ClamAV 검사에 통과한 파일만 저장한다. Compose는 사설 네트워크에 검사기를 연결하며 3310 포트를 외부에 공개하지 않는다. `PAIKP_MALWARE_SCANNER=clamd`, `PAIKP_CLAMD_HOST`를 설정하고 운영 화면에서 버전과 응답 여부를 확인한다. 검사기 장애·시간 초과·불완전한 응답은 503으로 업로드를 차단하고, 악성 파일은 422로 거부한다. 운영에서 `disabled`를 지정해도 검사를 우회할 수 없다. 폐쇄망에서는 승인된 최신 서명 파일을 별도로 반입해야 한다.

기본 상한은 파일당 25MiB, 요청 전체 파일 합계 50MiB, 동시에 처리하는 업로드 요청 2개다. `PAIKP_MAX_UPLOAD_MB`, `PAIKP_MAX_UPLOAD_BATCH_MB`, `PAIKP_MAX_CONCURRENT_UPLOADS`로 변경할 수 있다. 동시 처리 상한은 최대 16이며 메모리·파서·OCR 처리량을 측정한 뒤 올린다. 전체 용량은 스트림을 수신하면서 검사한다. `UPLOAD_BUSY`는 429와 `Retry-After: 5`, 전체 용량 초과는 413을 반환한다.

문서 화면은 파일을 하나씩 전송해 파일별 처리 진행률을 표시한다. **현재 파일 완료 후 중단**과 **미완료 파일 다시 업로드**를 지원한다. 화면을 떠나면 다음 파일 전송을 중단하며, 재접속 시 파일 선택 상태는 복원하지 않는다. 등록 완료는 키워드 검색 가능 상태다. 외부 의미 검색 색인, 위키 발행, 온톨로지 관계 검증은 별도로 확인한다.

엑셀 빈 열과 셀 주소를 보존하며 계산 결과가 없는 수식은 업로드를 거부한다. 파일을 엑셀에서 계산·저장한 뒤 다시 업로드한다. 기존 잘못 파싱된 엑셀 자료는 원문을 대조하고 재처리해야 한다. 수식의 최신 여부와 날짜·숫자 표시 형식 전체를 재계산하는 스프레드시트 엔진은 포함하지 않는다.

## 폐쇄망 업데이트 Bundle

연결된 빌드 구간에서 이미지를 만들고 표준 Docker tar로 내보낸다.

```powershell
docker build -t paikp:1.1.0 .
docker pull clamav/clamav:1.5.4
docker save -o paikp-image.tar paikp:1.1.0 clamav/clamav:1.5.4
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
- HTTP 벡터 어댑터 전환 후 관리자가 `POST /api/v1/models/embeddings/index`에 `{ "limit": 32 }`를 보내고 반환된 `next_cursor`를 `after`에 넣어 끝까지 반복한다. `model_id`와 `selection_revision`을 함께 보내 색인 대상을 고정한다. 2026-10-16부터 미색인 후보는 `EMBEDDING_INDEX_INCOMPLETE` 경고로 표시하며 키워드와 기존 벡터 검색을 계속한다. 현재 검색 한도와 재사용 규칙은 위의 모델 교체 절차를 따른다.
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

### Graphify 온톨로지 그래프

기본 화면인 **전체 지식팩**은 접근 가능한 활성 팩 전체를 하나의 지도로 보여준다. 실선 화살표는 현재 문서의 명시적 참조, 방향 없는 점선은 양쪽 문서에서 다루는 공통 개념명이다. 연결 없는 팩도 표시한다. 아래 목록에서 팩 이름 검색·관계 종류 필터·근거 문서 열기·팩 내부 구조 이동을 지원한다. 목록 필터는 전체 지도에 영향을 주지 않는다.

`GET /api/v1/ontology/pack-graph`는 팩과 연결 데이터를, `/api/v1/ontology/pack-graph/graphify`는 HTML/JSON 시각화를 반환한다. 관계는 요청마다 현재 문서 버전·근거·컬렉션·출처 권한에 따라 계산하므로 DB 마이그레이션이나 별도 재색인이 필요 없다. 문서 참조 건수는 서로 다른 출발/대상 문서 쌍, 공통 개념명 개수는 정규화한 명칭 수이며 각 연결의 문서 예시는 최대 5개이다. 명칭 일치는 동일 개체나 인과관계를 확정하지 않는다. 현재 지원하는 기본 제공 팩의 주제·개념·문학 주제를 연결하며 일반 키워드는 제외한다.

전체 지도는 최대 500팩·5,000연결이며 초과하면 422로 안내한다. 두 그래프의 비동기 렌더링 후에는 계정·세션을 재인증하고 최신 접근 권한을 확인한다. 전체 지도는 근거와 팩 상태도 다시 검사하며 변경 시 409로 재요청을 안내한다. 다운로드에는 팩 이름과 근거 문서명이 포함된다.

**온톨로지 그래프 → 팩 내부 구조 → 자료팩 선택 → Graphify로 그래프 그리기**에서 등록된 종류와 관계를 자동 배치한다. 노드 이동, 확대·축소, 검색, 연결 확인과 HTML/JSON 저장을 지원한다. 기본 구조도로 돌아가면 키보드로 종류·속성·관계를 탐색할 수 있다. 배치 변경은 온톨로지 정의를 수정하지 않는다. 출발·대상 종류를 지정하지 않은 관계는 연결선에서 제외하고 개수를 표시한다.

개발 환경은 Python 3.11 이상에서 `npm run graphify:install`을 실행한다. Docker 이미지에는 렌더러가 포함된다. 별도 Python 환경을 사용하면 `PAIKP_GRAPHIFY_PYTHON`에 실행 파일의 절대 경로를 지정한다. Codex 스킬은 별도로 `graphify install --platform codex`로 설치하며 다음 대화부터 적용된다.

공식 [Graphify](https://github.com/Graphify-Labs/graphify)의 PyPI 패키지 `graphifyy==0.9.92`를 사용한다. `addons/graphify/render.py`는 등록된 온톨로지만 전달받아 Graphify의 HTML/JSON 내보내기를 호출한다. 추출 모델이나 외부 API는 호출하지 않는다. HTML의 vis-network 9.1.6은 로컬 번들과 SHA-384 검증을 사용하며 라이선스는 같은 디렉터리에 포함한다. iframe은 스크립트만 허용하고 동일 출처 접근을 금지하며, HTML 자체의 CSP도 외부 요청을 차단한다.

`GET /api/v1/ontology/graphify?package_id=...`는 기존 자료팩 읽기 권한을 적용하고 렌더링 후 권한·온톨로지 변경을 다시 확인한다. 응답은 캐시하지 않는다. 요청당 최대 500종류·5,000연결·2MiB 입력, 서버 프로세스당 동시 생성 2개, 실행 제한 20초이다. 초과하면 422/429, 생성 중 정의 변경은 409, 실행 환경 오류는 503으로 응답한다. 503 발생 시 해당 Python 환경의 `graphifyy` 버전과 실행 권한을 확인한다. 내려받은 파일에는 온톨로지가 포함되므로 원본 자료와 같은 보관·공유 기준을 적용한다.

관계를 선택하면 의미·출발/대상 종류·반대 방향의 읽기·자기 연결 제한을 확인할 수 있다. 노드 상세의 관계 버튼은 키보드로도 사용할 수 있다. 연결이 80개를 넘으면 선택한 종류의 관계명만 표시하며 **모든 관계명 표시**로 전체 이름을 켤 수 있다. 이는 허용되는 관계의 정의이며, 실제 개체 사이의 사실이 존재한다는 뜻은 아니다.

기존 자료의 관계 정의를 갱신할 때는 검증 백업과 복제본 점검 후 유지보수 시간에 다음 명령을 사용한다. 환경 변수와 작업 디렉터리는 앱 실행과 같아야 한다.

```sh
node --max-old-space-size=256 dist-server/server/ontology-connection-update.js --dry-run
node --max-old-space-size=256 dist-server/server/ontology-connection-update.js --apply
```

갱신은 활성 자료팩만 대상으로 기본 제공 분야의 새 정의와 빠진 설명을 보충한다. 사용자 정의의 출발·대상·별칭·제약은 유지하고 자료팩 버전 이력을 남긴다. 문서 원문·버전은 수정하지 않고 현재 원문의 구조 연결과 관계 후보를 재색인한다. 일반 앱 시작은 사용자가 삭제한 정의를 다시 추가하지 않는다. 새 관계 후보는 기존 동일 개체 등록·출처 검수·근거 규칙·사실 검증을 통과해야 실제 사실로 반영된다. 공통 온톨로지 1.2.0은 관계의 출발·대상 유형을 명시하므로 사용자 팩의 재정의와 기존 관계의 유형 적합성을 복제본에서 함께 점검한다.

이번 기능은 등록된 정의의 시각화이다. 문서에서 새 온톨로지를 추출하거나 캔버스에서 정의를 직접 편집하는 기능은 포함하지 않는다.

2026-10-17 운영 반영: `paikp:graphify-ontology-20261017`. 회귀 테스트 972개, Python 렌더러 테스트 3개, 운영 데이터 복사본의 자료팩 5개와 배포 후 렌더러 실행을 검증했다. 문서 988개·계정 3개를 보존했고 재시작 확인까지 약 60초가 걸렸다. 브라우저 연결이 없어 캔버스 배치와 실제 포인터 조작의 육안 검증은 남아 있다. 상세 근거와 복구 위치는 [검증 기록](reviews/graphify-ontology-2026-10-17.json)을 참조한다.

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
