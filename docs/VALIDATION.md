# 설치·연결 검증 기록

2026-12-13 · 대상 코드 `4f41b81` · [설치](INSTALL.md) · [운영](RUNBOOK.md) · [Pi 설정](AGENT_INTEGRATION.md#pi에서-로컬-모델로-검색하기)

## 새 설치 확인

Node.js 24.22.x에서 임시 데이터 폴더와 별도 포트를 사용했다. 아래 명령은 저장소 루트에서 실행한다. 운영 데이터를 가리키는 환경변수와 `.env.codex`가 없는지 먼저 확인한다.

| 검사 | 재현 방법 | 관찰 결과 |
|---|---|---|
| 시연 실행 | [시연용 설정](INSTALL.md#로컬-시연용-환경-파일)으로 `npm start`, `GET /healthz` | `status=healthy` |
| 내장 모델과 원문 | `PAIKP_URL`에 시연 서버 주소를 지정하고 `npm run verify:agent -- Atlas` | `connection=passed`, `sourceReadable=true`, `answerStatus=supported` |
| 백업 | 같은 데이터 디렉터리에서 `npm run backup:create` | `verified=true` |
| 최초 관리자 | 별도 빈 폴더, local 인증, 환경 파일을 지정하고 [관리자 초기화](INSTALL.md#자체-계정) 실행 | 관리자 생성과 DB 파일 위치 확인 |
| Compose | 임시 복사한 구성과 예시 환경 파일로 `docker compose config --quiet` | 구문 및 구성 해석 통과 |

## 모델과 앱

| 경로 | 확인 결과 |
|---|---|
| Pi 1.10.0 기본 MCP | 개인 읽기 토큰으로 도구 목록과 직접 검색 확인. Atlas 문서 제목 반환 |
| pi-mcp-adapter 7.0.1 | 별도 Pi 사용자 폴더에서 직접 검색, 근거 수신, 최종 응답 확인 |
| llama.cpp b11541 · Qwen3 0.6B Q4_K_M | 모델 목록 조회, 고정 선택, 합성 JSON 검사 통과. 서버의 Atlas 질문은 재생성 후에도 근거 검증을 통과하지 못해 답변 보류 |
| 웹 | 관리자 모델 선택, Pi 설정 생성, 화면 너비 390px 및 1370px에서 가로 넘침 확인 |

단일 CPU 스레드 시험에서 근거 검증 요청 하나가 30초를 넘겼다. [제한 시간 조정](AGENT_INTEGRATION.md#pi에서-로컬-모델로-검색하기)을 참고한다. 작은 모델은 먼저 `knowledge.search`로 근거를 조회하고 인용을 원문과 대조한다. Ollama와 LM Studio는 설정 예시를 제공한다. 이번 실제 모델 시험에는 llama.cpp를 사용했다.

## 회귀 검사

```bash
npm run check -- --fileParallelism --maxWorkers=3 --reporter=verbose
npm test -- src/server/reference-wiki-seed.test.ts src/server/workflow-core.test.ts
npm test -- src/server/search-acl-performance.test.ts
npm test -- src/web/collection-access.test.ts src/web/model-settings.test.ts
npm run build
```

전체 168개 파일 1,371개 중 첫 실행은 1,368개 통과, 2개 시간 초과, 성능 검사 1개 건너뜀이었다. 로컬 추론 부하를 분리하고 제한 시간을 유지한 상태에서 해당 두 파일의 31개와 검색 성능 검사 1개가 통과했다. 중복을 제외해 총 1,371개의 통과를 확인했다. 마지막 화면 안내 수정 후 관련 웹 테스트 25개와 빌드도 통과했다.

## 배포할 때 별도로 확인할 사항

- 운영 도메인에서 로그인, HTTPS 프록시, MCP 허용 출처와 OIDC 연동을 점검한다.
- 고객 자료 없이 테스트 연결을 발급해 두 계정의 자료 범위를 비교한다. 토큰 교체 후 이전 접근 토큰의 거부, 회수 후 새 접근 토큰의 거부를 확인한다.
- 컨테이너 이미지 기동, 실제 ClamAV 검사, 외부 모델 공급자, 운영 데이터의 격리 복원과 소요 시간은 대상 환경에서 확인한다. 이 기록은 운영 배포나 재해 복구 완료를 증명하지 않는다.

## 문서와 화면 검사

2026-12-14에 Markdown과 HTML의 상대 경로·절 링크, JSON 예시, npm 스크립트 이름을 검사했다. Chromium에서 HTML 매뉴얼의 목차 10개를 각각 열고 320px·390px·1440px에서 가로 넘침이 없는지 확인했다. A4 인쇄용 PDF는 10쪽으로 생성됐다. 외부 웹사이트의 가용성은 검사 범위에서 제외했다.
