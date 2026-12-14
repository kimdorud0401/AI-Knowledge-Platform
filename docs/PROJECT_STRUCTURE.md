# 프로젝트 구조

2026-12-14 문서 기준. Node.js 24 + Express/SQLite 서버와 React/Vite 포털을 하나의 패키지로 빌드한다.

```text
src/
  web/
    main.tsx                 React 부트스트랩과 전역 CSS
    App.tsx                  앱 셸, 탐색, 권한 프로필, 화면 조합
    views/                   검색·연구·수집·그래프·지식 관리·자동화·운영 화면
    components/agent-connections.tsx  MCP 권한, 기한, 발급·교체·회수
    components/mcp-client.tsx         앱 설정, Pi 모델 예시, 연결·검색 확인
    components/model-settings.tsx     모델 선택, 로컬 목록, 연결 검사·색인
    components/
      ui.tsx                 버튼, 상태 안내, 페이지 제목, 탭 키보드 처리
      delete-document-dialog.tsx  삭제 확인·진행·실패 안내
      icons.tsx              장식 아이콘의 접근성 기본값
    resource-drawer.tsx      검색 결과와 인용 근거의 상세 조회
    api.ts                   HTTP 요청, 프로필 헤더, 오류 및 표시 형식
    labels.ts / types.ts     화면 공통 라벨과 타입
    styles.css               공통 스타일과 반응형 규칙
    *.test.ts                화면 상호작용, 접근성, HTTP 유틸리티 회귀 검사
  server/
    index.ts                 초기 데이터 준비와 HTTP 서버 시작
    app.ts                   미들웨어와 REST 경로 조립
    http/context.ts          인증된 요청 컨텍스트, 오류 형식, 기능 플래그 범위
    routes/agent-auth.ts     개인 연결과 토큰 관리 HTTP 경로
    agent-auth.ts            소유자·위임 범위·수명·회수 검사
    routes/model-settings.ts 모델 선택, 로컬 목록 조회와 연결 검사 경로
    model-settings.ts        권한 재검사, 등록·선택 트랜잭션과 감사
    providers.ts             허용된 원점, 모델 호출, 응답 검증과 색인
    routes/mcp.ts            MCP HTTP 메시지 검증, 정책 검사, 응답 처리
    mcp.ts                   도구 카탈로그, 프로필, 도구 실행, 리소스 조회
    mcp/result.ts            도구 응답과 근거 필드의 출력 스키마 정규화
    *.ts                     도메인 서비스와 인프라
    *.test.ts                도메인·API·MCP·권한 회귀 검사
  shared/types.ts            서버와 화면이 공유하는 검색·답변·권한 계약
spec/v1.1/                  OpenAPI, MCP 도구 카탈로그, JSON Schema
eval/                       검색 품질 평가와 사용자 시나리오 검사
scripts/                    검증, 성능 측정, 오프라인 번들 도구
deploy/                     배포·운영 환경 예시
docs/                       설계, 운영, 연결 안내
```

## 서버 서비스 탐색

| 책임 | 주요 파일 |
|---|---|
| 검색·답변·근거 구성 | `search.ts`, `analyzers.ts`, `context-pack.ts`, `knowledge.ts` |
| 문서 수집·외부 원천 | `ingest.ts`, `document-links.ts`, `connectors.ts`, `subscriptions.ts` |
| 관계와 시간 이력 | `graph.ts`, `ontology.ts`, `timeline.ts` |
| 인증·권한·비밀정보 | `authn.ts`, `authz.ts`, `knowledge-visibility.ts`, `secrets.ts`, `security-ops.ts` |
| Agent 실행·승인 | `mcp.ts`, `workflows.ts`, `approvals.ts`, `quota.ts` |
| 관리·평가·감사 | `admin.ts`, `evalops.ts`, `feedback.ts`, `audit.ts`, `flags.ts` |
| 저장·확장·복구 | `db.ts`, `config.ts`, `adapters.ts`, `backup.ts`, `packages.ts`, `workspace.ts`, `enterprise.ts`, `crypto.ts`, `supplychain.ts`, `webhooks.ts` |

## 변경 원칙

- 화면 구현은 `views/`에 추가하고 `App.tsx`에서 연결한다. 앱 시작 부작용은 `main.tsx`에만 둔다.
- 여러 화면에서 사용하는 UI는 `components/`, 공통 계약은 `shared/`로 둔다. 화면은 서버 구현 파일을 직접 import하지 않는다.
- HTTP 전송 처리는 `routes/`와 `http/`, 도구 결과 형식은 `mcp/`로 분리한다. 새 경로는 `app.ts`의 인증·권한·감사 체계를 통해 등록한다.
- 기존 REST 경로와 도메인 서비스는 현재 위치를 유지했다. 기능별 경로를 추가 분리할 때에는 해당 정책·승인·감사 테스트를 함께 실행한다.
- `.data/`, `dist/`, `dist-server/`, `coverage/`, `node_modules/`는 실행·빌드 산출물이다. 소스 변경 검토 대상과 분리한다. 참고용 원본 압축파일과 기존 문서는 삭제하지 않는다.

## 확인 명령

```powershell
npm.cmd run check
npm.cmd run build
# 서버를 실행한 상태에서 Agent 검색 연결 확인
npm.cmd run verify:agent
```

`vitest.config.ts`는 기본적으로 파일 병렬 실행을 끈다. 실행마다 만든 초기 데이터의 복사본을 테스트 파일별로 분리한다. `PAIKP_TEST_DATA_DIR`에는 테스트 전용 경로만 지정한다. 성능 검사는 로컬 모델 추론이나 빌드와 겹치지 않게 실행한다.

MCP·모델 설정 변경 시 `npm test -- src/server/model-settings.test.ts src/web/model-settings.test.ts src/web/collection-access.test.ts src/server/agent-auth.test.ts src/server/agent-retrieval.test.ts`로 공개 경로를 검사한다. `verify:agent`는 서버 모델로 질문까지 실행한다. [시연 설정과 검증 기록](VALIDATION.md)을 먼저 확인한다.

## 관련 구현

- `src/server/providers.ts`: 실제 HTTP LLM·임베딩 호출, 영속 벡터와 인용 검사
- `src/server/portal-auth.ts`: 포털 PKCE 로그인과 서버 보관 세션·갱신·로그아웃
- `src/server/routes/knowledge-management.ts`: Wiki 버전·게시 검토·관계 편집·경로 조회
- `src/web/Portal.tsx`: 인증 진입 화면
- `src/web/views/management.tsx`: Wiki·FAQ·관계 관리 화면

[설치](INSTALL.md), [인증과 모델 운영](RUNBOOK.md), [기능별 문서](README.md)를 참고한다.
