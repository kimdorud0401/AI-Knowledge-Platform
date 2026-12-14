# 설치와 첫 연결

PAIKP v1.1 · 2026-12-14 · [문서 목록](README.md) · [일상 운영과 복구](RUNBOOK.md) · [화면 매뉴얼](USER_MANUAL.html)

| 원하는 결과 | 시작할 곳 | 확인할 결과 |
|---|---|---|
| 계정이나 모델 없이 사용해 보기 | [Node.js 시연](#nodejs-시연) | Atlas 검색 결과에서 원문 열기 |
| 개인 토큰으로 Pi 연결 | [자체 계정](#자체-계정) → [첫 MCP 검색](#첫-mcp-검색) | 내 연결 권한으로 근거 조회 |
| Pi가 내 컴퓨터의 모델 사용 | [Pi 모델 설정](AGENT_INTEGRATION.md#pi에서-로컬-모델로-검색하기) | 모델이 검색 도구를 호출하고 원문 제목 반환 |
| 서버가 답변 생성 또는 임베딩 계산 | [서버 모델 설정](#서버-모델-설정) | 선택한 모델의 합성 응답 확인 |
| 팀 서비스 배포 | [운영 배포](#운영-배포) | 로그인, 권한, 검사기, 백업·복구 점검 |

## Node.js 시연

Node.js 24.x와 npm을 준비하고 저장소 루트에서 실행한다. Docker 이미지는 Node.js 24.21.0을 사용한다. 첫 설치는 패키지 다운로드가 필요하다. 인터넷에 연결할 수 없는 배포는 [폐쇄망 번들](RUNBOOK.md#폐쇄망-업데이트-bundle)을 사용한다.

```bash
node --version
npm --version
npm ci
npm run build
```

Windows PowerShell에서 스크립트 실행이 제한되면 `npm` 대신 `npm.cmd`를 사용한다. `npm ci`는 기존 `node_modules`를 다시 만든다. 이미 운영 중인 설치는 먼저 [업데이트 순서](RUNBOOK.md#업데이트와-원복)를 확인한다.

### 로컬 시연용 환경 파일

새 작업 폴더에서 아래 내용을 UTF-8 `.env`로 저장한다. 기존 파일은 덮어쓰지 않는다. 아래 예시는 작은 시연 데이터와 내장 검색·원문 발췌만 사용한다. 서버가 모든 네트워크 인터페이스에서 연결을 받을 수 있으므로 방화벽으로 외부 접근을 차단한 개발 환경에서만 시연한다.

```dotenv
PAIKP_PORT=4310
PAIKP_DATA_DIR=.data-demo
PAIKP_AUTH_MODE=demo
PAIKP_SEED_DEMO=true
PAIKP_SEED_WORLD_CLASSICS=false
PAIKP_SEED_WORLD_HISTORY=false
PAIKP_SEED_ANCIENT_PHILOSOPHY=false
PAIKP_SEED_REFERENCE_WIKI=false
PAIKP_MODEL_ADAPTER=builtin
PAIKP_VECTOR_INDEX_ADAPTER=builtin
PAIKP_CODEX_ENABLED=false
PAIKP_OFFLINE=true
```

- `npm start`와 `npm run dev:api`는 프로세스 환경변수, `.env.codex`, `.env` 순으로 값을 우선한다. 별도 설정이 없는 프로젝트의 기본 답변기는 [Codex Luna/high](CODEX_LUNA.md)다. `.env.example`은 Codex와 ClamD를 지정한다. 복사해 쓸 때는 실제 실행 환경에 맞춘다.
- 운영 환경에서는 시연 데이터를 만들지 않는다. 기본 자료 팩은 별도 설정이다. `PAIKP_SEED_REFERENCE_WIKI=true`로 [27개 팩 685편](wiki/REFERENCE_PACKS.md)을 활성화할 수 있다. 초기 자료 준비가 끝나야 HTTP 서버가 열린다. 이미 설치된 자료는 플래그를 꺼도 남는다.
- `npm run dev`는 웹과 API를 따로 실행한다. 웹 주소는 Vite 출력에서 확인하며 MCP 앱에는 API 서버의 `/mcp`를 지정한다.

```bash
npm start
```

다른 터미널에서 아래 두 명령을 실행한다. Windows에서는 `curl.exe`를 사용할 수 있다.

```bash
curl -fsS http://127.0.0.1:4310/healthz
npm run verify:agent -- Atlas
```

`status: healthy`, `connection: passed`, `sourceReadable: true`를 확인한다. 브라우저에서 [검색과 질문](http://127.0.0.1:4310/#/search)을 열고 Atlas를 검색한 뒤 근거를 연다. `verify:agent`는 `knowledge.ask`도 호출한다. 외부 모델을 선택한 서비스에서는 비용이 발생할 수 있다. 연결만 검사하려면 웹의 **연결 테스트**를 사용한다.

## 자체 계정

시연을 종료한 뒤 위 `.env`에서 다음 항목을 추가하거나 교체한다. 운영과 시연 데이터는 분리한다. 아래 주소는 같은 컴퓨터에서 사용하는 예시다. 브라우저에서도 `127.0.0.1`을 사용한다. `localhost`는 다른 출처다.

```dotenv
PAIKP_DATA_DIR=.data-local
PAIKP_AUTH_MODE=local
PAIKP_PUBLIC_ORIGIN=http://127.0.0.1:4310
PAIKP_MCP_ALLOWED_ORIGINS=http://127.0.0.1:4310
PAIKP_LOCAL_SIGNUP_ENABLED=true
PAIKP_SEED_DEMO=false
```

최초 한 번만 관리자 계정을 생성한다. Node.js 설치에서는 아래 명령으로 서버와 같은 환경 파일을 명시한다. `npm run auth:bootstrap-admin` 자체는 해당 파일을 자동으로 읽지 않는다. 예시 이메일은 담당자 주소로 교체한다. Python 3의 숨김 입력을 사용하며 Windows에서는 `python3` 대신 `py -3`을 사용할 수 있다.

```bash
python3 -c 'import getpass,json; print(json.dumps({"email":"admin@example.com","password":getpass.getpass("Initial password > ")}))' | node --no-maglev --env-file=.env --env-file-if-exists=.env.codex dist-server/server/bootstrap-admin.js
npm start
```

1. `admin`으로 로그인하고 첫 로그인 비밀번호를 변경한다. 가입 신청을 받으면 **사용자 관리**에서 계정을 활성화하고 역할·컬렉션·보안 등급을 지정한다. 메일 인증은 제공하지 않는다.
2. 관리자가 **문서 수집**에서 사용할 컬렉션을 확인하고 테스트용 문서를 넣는다. 파일 검사기를 지정했다면 먼저 검사기 상태를 확인한다. 일반 사용자로 전환해 같은 문서를 검색한다.
3. 접근이 없는 다른 컬렉션의 자료가 검색되지 않는지도 확인한다. 신규 사용자에게 시연 계정의 권한이 상속되지 않는다.

## 첫 MCP 검색

1. **MCP 연결 → 새 MCP 연결**에서 이름과 앱을 선택한다. **검색만 허용**을 유지하고 필요한 컬렉션과 프로젝트만 남긴다.
2. 접근 토큰은 기본 1시간, 연결은 기본 30일이다. 장기 사용 시 [기한과 교체 절차](RUNBOOK.md#mcp-연결과-토큰-관리)를 먼저 확인한다.
3. **연결 발급 → 연결 테스트 → MCP 검색 체험** 순으로 검사한다. 앞 단계에서 등록한 문서의 고유한 문구를 검색해 근거가 보이는지 확인한다.
4. 접근 토큰을 안전하게 보관하고 앱별 설정을 복사한다. Pi는 [직접 호출 설정](AGENT_INTEGRATION.md#pi에서-로컬-모델로-검색하기)을 사용한다. 앱에서 같은 문구를 검색한 뒤 웹에서 **저장 완료·화면에서 지우기**를 누른다. 회수 시험은 폐기할 테스트 연결에서만 한다.

## 서버 모델 설정

내장 검색과 발췌는 별도 모델이 필요 없다. 지식 서버가 생성이나 임베딩을 수행하려면 해당 서버에서 접근 가능한 로컬 모델의 원점을 `.env`에 지정한다. 아래 예시는 Ollama다.

```dotenv
PAIKP_PROVIDER_ORIGINS=http://127.0.0.1:11434
PAIKP_PROVIDER_TIMEOUT_MS=180000
```

`curl -fsS http://127.0.0.1:11434/v1/models`로 목록을 확인하고 지식 서버를 재시작한다. **운영과 감사 → 모델 선택 설정 → 로컬 모델 연결**에서 목록을 불러와 모델을 선택한다. 저장은 조직 전체에 적용된다. [모델 검사와 원복](RUNBOOK.md#모델-교체와-색인-상태)을 따른다. Pi가 자체 로컬 모델로 검색 요청만 보내는 경우 지식 서버의 답변 모델을 바꿀 필요가 없다.

## 운영 배포

- 자체 계정은 `local`, 조직 인증은 `oidc`를 선택한다. `PAIKP_PUBLIC_ORIGIN`과 `PAIKP_MCP_ALLOWED_ORIGINS`에 실제 HTTPS 서비스 주소를 지정한다. [인증과 운영 설정](RUNBOOK.md#운영-배포-전-확인)을 완료한다.
- 저장소의 Compose는 `.env`를 사용하며 `PAIKP_OFFLINE=true`, 데이터 볼륨, ClamD 서비스를 지정한다. 내장 모델로 시작하려면 `PAIKP_MODEL_ADAPTER=builtin`과 `PAIKP_CODEX_ENABLED=false`를 명시한다. 호스트에서만 실행 중인 모델은 컨테이너의 `127.0.0.1`에서 보이지 않는다.
- 기본 포트 매핑 `4310:4310`은 외부에서도 접근할 수 있다. 호스트 프록시라면 배포용 Compose에서 `127.0.0.1:4310:4310`으로 교체한다. 프록시가 같은 Docker 네트워크에 있다면 호스트 포트 공개 없이 내부 서비스 주소를 사용한다. 비밀값은 서비스 프로세스에 별도로 주입한다.

```bash
docker compose config --quiet
docker compose build paikp
docker compose up -d
docker compose ps
docker compose logs --tail=80 paikp
```

ClamAV의 서명 초기화와 상태 검사에 시간이 걸릴 수 있다. 자체 계정은 [컨테이너 관리자 초기화](RUNBOOK.md#자체-이메일-계정)를 진행한다. [배포 후 확인](../deploy/PRODUCTION_RUNBOOK.ko.md#5-배포-검증)에서 로그인, 검색, 업로드, MCP와 백업을 확인한다. 기존 서비스 교체는 해당 운영 환경의 데이터 마운트와 백업 경로를 우선 확인한다.
