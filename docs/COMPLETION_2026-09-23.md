# 남은 개선 과제 구현 완료

2026-09-23 검수에서 남긴 다섯 과제를 구현했다. 기존 검수 기록의 후속 상태는 이 문서를 기준으로 한다.

| 과제 | 구현 결과 | 확인 방법 |
|---|---|---|
| 외부 LLM·임베딩 | `http` 모델·벡터 어댑터, 비동기 REST/MCP/Context Pack, 영속 임베딩, 시간 제한·실패 응답·인용 검사 | `completion.test.ts`의 공급자 계약 시험 |
| 포털 운영 로그인 | Authorization Code + PKCE, 서명·issuer·audience 검사, 서버 보관 토큰, 자동 갱신·로그아웃·만료 안내 | `portal-auth.test.ts`의 서명된 토큰과 두 사용자 권한 시험 |
| 롤백 승인 일치 | REST와 MCP 모두 검토 당시 온톨로지 버전이 바뀌면 실행 거부 | 승인 상태와 버전을 바꾸지 않는 회귀 시험 |
| Wiki·관계 관리 화면 | 지식 관리 메뉴, 생성·편집·버전 비교·게시 검토, 관계 추가·수정·사용 중단 | 관리 API·UI 시험 및 브라우저 초안 생성→수정→비교→게시 검토 |
| 큰 그래프 경로 | 화면 노드 제한과 독립적인 전체 접근 가능 그래프 BFS, 최단 경로 순서 반환 | 150개 노드에서 표시 범위 밖 경로·깊이·ACL 시험 |

## 모델 연결

기본 `builtin` 모드는 외부 요청 없이 동작한다. 실제 모델 서버를 사용할 때 다음 설정으로 재시작한다.

```dotenv
PAIKP_MODEL_ADAPTER=http
PAIKP_VECTOR_INDEX_ADAPTER=http
PAIKP_PROVIDER_ORIGINS=http://127.0.0.1:8000,http://127.0.0.1:8001
PAIKP_PROVIDER_TIMEOUT_MS=30000
```

관리자 권한으로 `POST /api/v1/models`에 `llm`과 `embedding`을 등록한다. 예시는 인증 헤더 및 `Idempotency-Key`와 함께 보낸다.

```json
{
  "name": "local-answer-model",
  "kind": "llm",
  "endpoint": "http://127.0.0.1:8000/v1",
  "capabilities": { "model": "served-model-name" },
  "data_policy": "local-only",
  "health": "healthy",
  "status": "active"
}
```

임베딩 모델도 같은 형식으로 `kind: embedding`과 해당 endpoint·모델명을 등록한다. 종류별 활성 모델 중 건강 상태와 갱신 시각에 따라 하나를 선택한다. 이전 모델은 `PATCH /api/v1/models/:id`의 `status: disabled`로 비활성화한다. 모델 서버 주소는 `/v1`까지 넣으며 어댑터가 `/chat/completions`, `/embeddings`를 붙인다. `capabilities.model`이 없으면 등록 이름을 서버 모델명으로 사용한다.

인증이 필요한 서버는 Secret Broker에 키를 보관하고 `credential_ref`에 참조 이름만 등록한다. 암호화된 참조를 서버에서 복호화하고, 수명이 짧은 일회성 자격 증명으로 실제 키를 사용한다. 응답에는 키를 반환하지 않는다.

외부 서버는 **HTTPS**, `PAIKP_OFFLINE=false`, 해당 origin 허용 목록, 모델의 `data_policy: external_allowed`가 모두 필요하다. 폐쇄망 모드는 loopback 모델 서버만 허용한다. 리다이렉트로 허용 목록을 우회할 수 없다. 공급자 API 형식은 [vLLM 호환 API](https://docs.vllm.ai/en/latest/serving/online_serving/openai_compatible_server/)와 [TEI 임베딩 API](https://huggingface.co/docs/text-embeddings-inference/quick_tour)를 기준으로 한다.

문서 수집은 기존 FTS·해시 색인을 즉시 만든다. HTTP 임베딩 모드는 첫 검색 때 접근 가능한 문서 조각을 32개씩 색인하여 `provider_vectors`에 저장한다. 이후에는 문서 내용 해시와 모델 식별자가 같은 벡터를 재사용한다. 문서 교체·삭제는 외래 키를 통해 해당 벡터도 제거한다. 모델을 같은 이름으로 교체할 때는 등록 정보의 `capabilities.model` 또는 모델 버전을 변경하여 색인을 갱신한다. 첫 색인 중 시간 제한에 도달하면 오류가 반환되며, 다시 시도할 때 이미 저장한 조각을 재사용한다.

생성 답변은 문장마다 실제 Evidence ID와 원문 발췌를 요구한다. 모르는 ID, 원문과 다른 발췌, 호출 중 사라진 근거가 있으면 답변을 반환하지 않는다. 이는 인용 일치 검사이며 모델 문장의 의미적 정확성을 수학적으로 보장하는 장치는 아니다. 운영 모델의 품질은 조직의 평가 자료로 확인한다. 테스트는 통제된 공급자 응답으로 호출·저장·인용·오류 계약을 검증하며, 고객의 유료 모델 계정을 호출하지 않는다.

## OIDC 로그인

기존 issuer·audience·JWKS에 다음 설정을 추가한다.

```dotenv
PAIKP_AUTH_MODE=oidc
PAIKP_OIDC_CLIENT_ID=paikp-portal
PAIKP_OIDC_CLIENT_SECRET=
PAIKP_OIDC_REDIRECT_URI=https://knowledge.example.com/auth/callback
PAIKP_OIDC_AUTHORIZATION_ENDPOINT=https://identity.example.com/authorize
PAIKP_OIDC_TOKEN_ENDPOINT=https://identity.example.com/token
```

인증 서버에 redirect URI를 정확히 등록하고 PKCE S256, authorization code, refresh token을 허용한다. API용 JWT access token에 `sub`, `tenant_id`, `roles`, `collection_ids`, `project_ids`, `clearance`를 매핑한다. `iss`와 `aud`는 서버 설정과 일치해야 한다. 필요한 경우 confidential client의 client secret을 배포 환경의 비밀 저장소에서 주입한다. 표준 흐름의 보안 기준은 [OAuth 보안 권고 RFC 9700](https://www.rfc-editor.org/rfc/rfc9700.html)을 따른다.

포털 접속→조직 계정 로그인→인증 서버→콜백→포털 순서로 이동한다. access·refresh token은 브라우저 저장소에 넣지 않으며 HttpOnly·SameSite 쿠키로 서버 세션만 식별한다. 운영 HTTPS에서는 Secure 쿠키를 사용한다. 토큰 만료 30초 전부터 갱신하며, 갱신 실패 시 다시 로그인하도록 안내한다. 쿠키 인증의 변경 요청은 동일 origin이어야 한다. 명시적 Bearer 클라이언트는 기존 API 인증을 사용한다.

세션은 단일 노드 메모리에 최대 8시간 유지하고 서버 재시작 시 재로그인한다. 로그아웃은 이 포털의 세션을 종료한다. 조직 인증 서버 전체의 SSO 세션을 종료하지는 않는다. 개발에서는 Vite의 `/auth` 프록시를 사용하고 redirect URI를 개발 브라우저의 origin에 맞춘다.

## 관리 화면

검수자·관리자로 로그인하면 **지식 관리**가 표시된다. 시연 모드에서는 **전략 검토자** 프로필을 선택한다.

1. Wiki·FAQ에서 주제로 새 초안을 생성하거나 제목·요약·본문을 직접 입력한다.
2. **근거 검색**으로 접근 가능한 원문을 선택하고 **초안 저장**한다.
3. 저장 버전을 선택하면 이전 내용과 현재 편집 내용을 나란히 비교할 수 있다.
4. **저장된 내용 게시 검토 요청** 후 다른 검수자가 **승인**에서 검토한다. 검토 중 편집은 차단된다.
5. 게시된 페이지를 편집·저장하면 초안으로 전환된다. 기존 내용은 버전 기록에 남고 재승인 전에는 검색·게시 목록에서 제외된다.
6. 관계 관리에서는 시작·대상 항목, 온톨로지 관계 유형, 원문 근거와 상태를 선택한다. 검수 완료 관계만 그래프에 나오며 **사용 중단**은 이력을 유지하면서 그래프에서 제외한다.

오래된 편집 화면으로 저장하면 409 충돌을 안내한다. 새로고침 후 변경 내용을 다시 확인한다. 다른 Collection의 근거를 지정하거나 권한 없는 엔터티를 연결할 수 없다. 페이지 생성·편집과 관계 변경은 감사 로그에 남는다. 승인 완료와 페이지 상태 변경은 검색 캐시에도 반영된다.

## 추가 API

| 메서드·경로 | 용도 |
|---|---|
| `GET /auth/config`, `GET /auth/login`, `GET /auth/callback`, `POST /auth/logout` | 로그인 설정·시작·콜백·로그아웃 |
| `GET /api/v1/me` | 현재 인증 사용자 |
| `GET /api/v1/ontology` | 유효 온톨로지 |
| `GET/POST /api/v1/page-management` | 검수용 페이지 목록·수동/생성형 초안 |
| `POST /api/v1/page-management/import-documents` | PDF, DOC/DOCX, PPTX, XLSX, Markdown, HTML, TXT, EML, JSON, CSV 문서를 색인하고 근거 연결 Wiki 초안으로 가져오기 (반복 `files`, `collection_id`, `security_label`). 기존 `/import-markdown` 경로도 호환 유지 |
| `PATCH /api/v1/page-management/:id` | revision에 결합된 수정 |
| `GET /api/v1/page-management/:id/revisions` | 현재 권한으로 볼 수 있는 버전 이력 |
| `POST /api/v1/page-management/:id/publish` | 저장된 revision의 게시 검토 요청 |
| `GET/POST /api/v1/relation-management` | 관계 목록·생성 |
| `PATCH /api/v1/relation-management/:id` | revision에 결합된 수정·사용 중단 |
| `GET /api/v1/graph/path?source=ID&target=ID&depth=5` | 표시 노드 제한 없는 최단 경로 |

관리 변경 요청에는 `Idempotency-Key`가 필요하다. 단, multipart 문서 가져오기는 색인된 Evidence를 기준으로 중복을 판별해 재시도에 안전하다. 경로 조회는 요청한 깊이(1~64) 안에서 접근 가능한 연결을 조사한다. `complete_within_depth: true`일 때만 `path: null`이 해당 깊이 안에 경로가 없다는 뜻이다. [탐색 한도](ONTOLOGY_AND_SEARCH.md#경로-찾기와-영향-분석)에 도달하면 `complete_within_depth: false`와 사유를 반환한다. 일반 그래프와 영향 분석은 화면 제한을 유지하고 `truncated`로 알린다.

문서 일괄 가져오기는 `지식 관리 → Wiki·FAQ`에서 지원 형식의 파일과 접근 가능한 Collection을 선택한다. PDF와 Office 파일은 색인기가 추출한 본문을 검색 가능한 원문으로 등록하고 같은 본문과 Evidence에 연결된 Wiki 초안을 만든다. Markdown은 기존처럼 원문 서식을 보존한다. 같은 원문을 다시 가져오면 동일 Evidence의 초안을 중복 생성하지 않으며, 일부 파일 실패 시 나머지 결과와 파일별 오류를 함께 반환한다. 가져온 페이지는 자동 게시되지 않고 일반 게시 검토·승인 절차를 따른다.

## 검증

2026-09-23 최종 `npm run check`에서 **34개 파일, 174개 테스트**가 통과했다. 이후 초안 생성의 모델 사용량 제한 보완은 관련 **2개 파일, 11개 테스트**로 재검증했다. `npm run build`와 `git diff --check`도 통과했고, 문서 내부 링크 35개에 누락이 없었다. 새 회귀 파일은 `completion.test.ts`, `portal-auth.test.ts`, `management.test.ts`다. 실제 브라우저에서는 격리된 시연 DB를 사용해 Wiki 생성·수정·버전 비교·검토 요청과 관계 저장까지 확인했다. 최종 빌드의 브라우저 콘솔 오류도 없었다. 운영 IdP 등록 정보와 모델 계정은 이 저장소에 제공되지 않았으므로 조직 서비스 연결 성공으로 표기하지 않는다. 이는 기능 미구현 항목이 아니라 배포 환경별 설정이다.

문서 Wiki 일괄 가져오기를 추가한 뒤 `npm run check`에서 **36개 파일, 179개 테스트**가 통과했고 `npm run build`도 성공했다. 회귀 테스트는 Markdown 재업로드 중복 방지와 권한 검사, PDF·DOCX·PPTX·XLSX 색인·근거 연결·검색을 확인한다.
