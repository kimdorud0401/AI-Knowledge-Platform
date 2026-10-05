# Codex Luna / high 연결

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

시작 코드가 기본 테넌트(`PAIKP_DEFAULT_TENANT`, 기본 acme)에 **Codex · GPT-6 Luna · high** 모델을 자동 등록합니다. endpoint는 `codex://local`입니다. 기존 관리자가 비활성화한 모델은 재시작해도 다시 활성화하지 않습니다. 등록만으로 연결 성공을 표시하지 않으며, `npm run model:codex`로 실제 구조화 응답을 검증하고 상태를 갱신할 수 있습니다.

`npm start`, `npm run dev`, `npm run dev:api`는 같은 프로젝트 기본값을 사용합니다. `.env`와 기존 `.env.codex`는 선택적 재정의 파일이며 없어도 동작합니다. 셸 환경 변수가 파일보다 우선합니다. 운영 중인 프로세스는 코드 반영 후 재시작해야 합니다.

명시적으로 `PAIKP_OFFLINE=true`를 설정한 배포에서는 외부 호출을 차단하고, 모델을 별도로 지정하지 않았으면 내장 답변기를 사용합니다. `PAIKP_MODEL_ADAPTER=builtin`으로 명시적 전환도 가능합니다. `codex`와 폐쇄망을 동시에 지정하면 요청은 실패하며 외부 호출을 수행하지 않습니다. 테스트는 별도 내장 모델 설정을 사용하므로 일반 테스트에서 Codex 사용량이 발생하지 않습니다.

`npm run verify:codex`는 환경 파일·모델 재정의 없이 프로젝트 기본 설정으로 합성 문서를 수집하고 문서 팩을 실제 생성합니다. 이 선택적 통합 검증은 Codex 사용량을 사용합니다.

## 범위와 동작

- 선택한 컬렉션에서 권한을 확인한 근거를 Codex에 전달하고 기존 문장별 인용 검사를 적용합니다. 문서 팩 생성 결과는 Wiki 초안으로 저장합니다.
- 검색 색인과 임베딩은 기존 설정을 유지합니다. Codex는 답변/문장 생성에만 사용합니다.
- 읽기 전용·임시 작업 공간에서 요청마다 CLI를 실행합니다. 사용자 설정, 셸, 플러그인, 앱, 훅, 하위 에이전트, 웹 검색을 비활성화하고 구조화 JSON 출력만 받습니다. 앱 비밀키를 하위 프로세스 환경으로 전달하지 않습니다.
- 기본 제한 시간은 180초이며 `PAIKP_CODEX_TIMEOUT_MS`로 조정합니다. 프로젝트에 설치된 네이티브 실행파일을 우선 사용합니다. `PAIKP_CODEX_BIN`으로 별도 경로를 지정할 수 있습니다.
- CLI 미설치, 로그인 만료, 한도 초과, 모델 권한 문제, 시간 초과는 실패로 표시합니다. 다른 모델로 조용히 대체하지 않습니다.
- 현재 PC의 로그인은 운영 서버에서 자동으로 사용할 수 없습니다. 운영 서버에서도 서비스 실행 계정으로 별도 로그인과 연결 검증이 필요합니다. 계정 인증정보는 코드·이미지에 포함하지 않습니다.
- 서버 이용자가 실행한 요청은 서버 계정의 Codex 한도를 사용합니다. 서비스 권한과 기존 사용량 제한을 함께 적용합니다.

공식 문서: [비대화형 실행과 저장된 인증](https://learn.chatgpt.com/docs/non-interactive-mode), [GPT-6 Luna](https://developers.openai.com/api/docs/models/gpt-6-luna).
