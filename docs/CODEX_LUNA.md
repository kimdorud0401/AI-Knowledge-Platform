# Codex Luna / high 연결

## 사용할 모델 확인

이 문서는 지식 서버가 Codex를 사용할 때 적용합니다. **운영과 감사 → 모델 선택 설정**에서 실제 답변 모델을 확인하세요. 조직이 고정한 모델과 별도 사실 검증 모델은 서버 기본값과 다를 수 있습니다. `codex://local`은 실행 계정의 CLI를 사용하며 모델 요청은 외부로 전송됩니다. 폐쇄망에는 [내장 기능 또는 로컬 모델](INSTALL.md#서버-모델-설정)을 사용하세요.

Pi에서 검색만 하려면 [Pi와 MCP 설정](AGENT_INTEGRATION.md#pi에서-로컬-모델로-검색하기)을 따릅니다. MCP 접근 토큰은 Codex 로그인이나 모델 API 키와 분리합니다. Codex를 MCP 클라이언트로 사용할 때는 [앱별 설정](AGENT_INTEGRATION.md#화면에서-외부-agent-연결하기)을 참고하세요.

문서 팩 생성과 근거 기반 답변의 프로젝트 기본 모델은 `gpt-6-luna`, 추론 수준 `high`입니다. 기본값은 추적되는 `src/shared/project-ai.ts`에 정의되어 있으며, 개인 PC의 `.env.codex` 없이 적용됩니다. 기존 Codex 로그인으로 호출하고 ChatGPT 계정의 모델 접근 권한·사용량 한도가 적용됩니다.

## 연결

Codex CLI는 프로젝트 런타임 의존성으로 포함되어 `npm ci`로 설치됩니다. 서비스를 실행할 **동일한 OS 계정**에서 로그인한 뒤 실행합니다.

```powershell
npm ci
npx codex login status
# 로그인되어 있지 않으면 npx codex login
npm run build
npm start
```

서버 기본 어댑터가 `codex`일 때 시작 코드가 기본 테넌트(`PAIKP_DEFAULT_TENANT`, 기본 acme)에 **Codex · GPT-6 Luna · high** 모델을 자동 등록합니다. endpoint는 `codex://local`입니다. 기존 관리자가 비활성화한 모델은 재시작해도 다시 활성화하지 않습니다. 등록만으로 연결 성공을 표시하지 않으며, `npm run model:codex`로 실제 구조화 응답을 검증하고 상태를 갱신할 수 있습니다.

`npm start`, `npm run dev`, `npm run dev:api`는 같은 프로젝트 기본값을 사용합니다. `.env`와 기존 `.env.codex`는 선택적 재정의 파일이며 없어도 동작합니다. 셸 환경 변수가 파일보다 우선합니다. 운영 중인 프로세스는 코드 반영 후 재시작해야 합니다.

명시적으로 `PAIKP_OFFLINE=true`를 설정한 배포에서는 외부 호출을 차단하고, 모델을 별도로 지정하지 않았으면 내장 답변기를 사용합니다. `PAIKP_MODEL_ADAPTER=builtin`으로 명시적 전환도 가능합니다. `codex`와 폐쇄망을 동시에 지정하면 요청은 실패하며 외부 호출을 수행하지 않습니다. 테스트는 별도 내장 모델 설정을 사용하므로 일반 테스트에서 Codex 사용량이 발생하지 않습니다.

`npm run verify:codex`는 환경 파일·모델 재정의 없이 프로젝트 기본 설정으로 합성 문서를 수집하고 문서 팩을 실제 생성합니다. 이 선택적 통합 검증은 Codex 사용량을 사용합니다.

## 범위와 동작

- 선택한 컬렉션에서 권한을 확인한 근거를 Codex에 전달하고 기존 문장별 인용 검사를 적용합니다. 문서 팩 생성 결과는 Wiki 초안으로 저장합니다.
- 검색 색인과 임베딩은 기존 설정을 유지합니다. Codex는 답변·문장 생성과 별도로 선택한 의미 검증에 사용합니다.
- 읽기 전용·임시 작업 공간에서 요청마다 CLI를 실행합니다. 사용자 설정, 셸, 플러그인, 앱, 훅, 하위 에이전트, 웹 검색을 비활성화하고 구조화 JSON 출력만 받습니다. 앱 비밀키를 하위 프로세스 환경으로 전달하지 않습니다.
- 기본 제한 시간은 180초이며 `PAIKP_CODEX_TIMEOUT_MS`로 조정합니다. 프로젝트에 설치된 네이티브 실행파일을 우선 사용합니다. `PAIKP_CODEX_BIN`으로 별도 경로를 지정할 수 있습니다.
- 답변·문장 생성의 CLI 미설치, 로그인 만료, 한도 초과, 모델 권한 문제, 시간 초과는 실패로 표시합니다. 의미 검증에는 아래의 명시적 OpenAI API 예비 연결을 설정할 수 있습니다.
- 현재 PC의 로그인은 운영 서버에서 자동으로 공유되지 않습니다. 사용자가 승인한 인증 파일을 서비스 전용 디렉터리로 안전하게 전달하거나 서버에서 로그인한 뒤 연결을 검증합니다. 인증 디렉터리는 서비스 계정만 읽고 갱신하도록 제한하며 코드·이미지에 포함하지 않습니다. 런타임 이미지에는 CLI의 HTTPS 연결에 필요한 `ca-certificates`를 설치합니다.
- 서버 이용자가 실행한 요청은 서버 계정의 Codex 한도를 사용합니다. 서비스 권한과 기존 사용량 제한을 함께 적용합니다.

공식 문서: [비대화형 실행과 저장된 인증](https://learn.chatgpt.com/docs/non-interactive-mode), [GPT-6 Luna](https://developers.openai.com/api/docs/models/gpt-6-luna).

## 의미 검증: Codex Luna/high → OpenAI API

사실 검증 설정의 주 모델을 Codex Luna/high로, 예비 모델을 OpenAI Responses API로 선택할 수 있습니다. 예비 API 모델도 `gpt-6-luna`, `reasoning_effort: high`를 사용하도록 등록합니다. 요청은 `POST https://api.openai.com/v1/responses`로 보내며 `store: false`와 엄격한 JSON Schema를 지정합니다. 답변 모델의 선택은 별도입니다.

전환은 CLI 실행 불가·요청 실패·시간 초과 또는 등록 모델의 사용 불가에 한해 한 번 수행합니다. 한 단계가 성공한 뒤 다른 단계에서 연결이 끊겨도 예비 모델이 근거 검토와 반론 검토를 모두 처음부터 수행해야 합니다. 실제 사용 모델, 전환 이유와 두 단계의 응답 해시는 검증 이력에 남습니다.

근거 부족·모순 판정, 잘못된 응답 형식, 취소, 권한 변경, 외부 전송 금지와 플랫폼 할당량 제한은 예비 모델로 우회하지 않습니다. 검증 도중 출처·주 모델·예비 모델·설정이 바뀌면 기존 결과로 반영하지 않습니다. 두 연결이 모두 실패하면 변경은 보류됩니다.

운영 설정 순서는 다음과 같습니다.

1. 서비스 실행 계정에서 Codex 로그인을 완료하고 인증 디렉터리를 컨테이너의 서비스 계정이 사용할 수 있게 연결합니다. 인증 파일을 소스나 이미지에 포함하지 않습니다.
2. 서비스에 `PAIKP_CODEX_ENABLED=true`, `PAIKP_OFFLINE=false`, `PAIKP_PROVIDER_ORIGINS=https://api.openai.com`을 설정합니다. 기존 허용 주소가 있으면 목록에 추가합니다. 답변을 내장 모델로 유지하려면 `PAIKP_MODEL_ADAPTER=builtin`을 명시합니다. 기존 임베딩·스토리지 설정은 유지합니다.
3. 모델 관리에서 주 모델 `codex://local`과 아래 OpenAI 모델을 등록합니다. API 키는 모델의 인증 정보 필드로 저장하며 서버가 테넌트 키로 암호화합니다. Codex의 ChatGPT 로그인과 API 키는 서로 다른 인증입니다.

   ```json
   {
     "name": "OpenAI API · GPT-6 Luna · high · 의미 검증 예비",
     "kind": "llm",
     "endpoint": "https://api.openai.com/v1",
     "capabilities": {"model": "gpt-6-luna", "api": "responses", "reasoning_effort": "high"},
     "data_policy": "external_allowed",
     "health": "unknown",
     "status": "active"
   }
   ```

4. 사실 검증 설정에서 **검증용 모델 별도 지정 → Codex 모델**, **연결 실패 시 예비 모델 → 등록한 OpenAI 모델**을 선택하고 변경 이유와 함께 저장합니다. API로는 기존 `PATCH /api/v1/fact-verifier/settings`에 `model_id`와 `fallback_model_id`를 지정합니다. 설정 저장은 공급자 실호출을 수행하지 않습니다.

2026-10-10 개발 검증에서 실제 Codex Luna/high는 합성 자료의 충실한 재서술을 반영하고 상충 자료가 있는 경우 보류했습니다. OpenAI Responses 요청 형식과 전환·보류·설정 변경 방어는 모의 공급자로 검증했습니다. Node 24.21.0에서 전체 876개 검사와 제품 빌드·평가 타입 검사가 통과했습니다. [검증 기록](reviews/semantic-fallback-2026-10-10.json)에 실호출 결과와 보고서 해시를 저장했습니다. 2026-10-11에는 사용자 승인으로 현재 PC의 ChatGPT 인증을 서버 서비스 전용 디렉터리에 전달했습니다. 인증서가 제공된 격리 컨테이너에서 실제 Codex 연결이 성공했으며, 런타임 이미지의 인증서 누락을 수정했습니다. 운영 의미 검증을 Codex Luna/high로 활성화했으며, 서버의 실제 합성 자료 검증과 운영 자료 보존을 확인했습니다. [운영 배포 기록](reviews/semantic-auth-production-2026-10-11.json)에 결과를 남겼습니다. OpenAI API 키는 별도 등록이 필요하며 API 예비 연결의 실호출은 아직 검증하지 않았습니다.

공식 API 근거: [구조화 출력](https://developers.openai.com/api/docs/guides/structured-outputs), [Responses API](https://developers.openai.com/api/reference/resources/responses/methods/create).
