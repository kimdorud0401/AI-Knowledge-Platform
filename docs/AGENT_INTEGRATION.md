# Agent 검색 연결 검토 및 사용법

## 결론

PAIKP를 외부 Agent의 검색 도구 또는 근거 공급 서버로 사용할 수 있다. MCP의 `knowledge.search`는 검색 결과·발췌·근거 ID·원문 URI를 제공하고, `resources/read`로 원문을 조회할 수 있다. MCP를 지원하지 않는 Agent는 REST API를 도구 함수로 감싸서 사용하면 된다.

이번 검토는 로컬 demo 인증과 기본 어댑터를 사용한 검증이다. 특정 상용 Agent 제품 등록, 실제 LLM 호출, 운영 OIDC 공급자 연결까지 수행한 것은 아니다. 포털의 Agent Registry에 항목을 등록하는 것만으로 외부 Agent나 모델에 자동 연결되지는 않는다.

## 연결 정보

로컬 계정 인증에서는 **Agent Gateway → 원격 Agent 연결**에서 이름, 자료 범위, 허용 작업, 만료 기간을 지정하고 연결을 발급한다. 접근 토큰과 갱신 토큰은 발급 직후에만 표시한다. 두 값은 클라이언트의 비밀 저장소에 보관하고 저장소에 커밋하지 않는다.

MCP와 REST 호출에는 `Authorization: Bearer <access_token>`을 사용한다. 접근 토큰은 1시간 뒤 만료된다. `POST /auth/agent/token`에 `{"grant_type":"refresh_token","refresh_token":"<refresh_token>"}` JSON을 보내면 두 토큰이 함께 교체된다. 사용한 갱신 토큰을 재사용하면 연결 전체를 회수한다. 응답을 잃어버린 경우 웹 화면에서 기존 연결을 회수하고 새 연결을 발급한다. 연결 수명(최대 90일)이 끝나도 새 연결을 발급해야 한다.

`knowledge:read`는 검색·질문·근거 조회, `documents:write`는 원문 파일 수집과 버전 갱신, `knowledge:propose`는 검증 경로에 지식 변경을 제출할 권한, `tasks:execute`는 작업 실행 권한이다. 연결에 설정한 범위와 **현재** 소유자 권한을 모두 만족해야 한다. 제안 검증 및 작업 실행 기능은 아래 개발 기록의 완료 여부를 함께 확인한다. Agent 자격 증명으로 사용자 관리나 기존 직접 게시 API를 호출할 수 없다.

이 로컬 계정 방식은 Bearer 헤더를 설정하고 갱신할 수 있는 원격 클라이언트용이다. OAuth 동적 등록이나 브라우저 동의 흐름은 포함하지 않는다. 기존 OIDC 모드에서는 `/.well-known/oauth-protected-resource/mcp`가 설정된 인증 서버를 안내한다. 이 발견 방식은 [MCP 2025-11-25 인증 명세](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2025-11-25/basic/authorization.mdx)를 따른다. 운영 HTTPS 및 독립 클라이언트 검증은 아직 완료되지 않았다.

이번 개발의 실제 검사 상태는 [기능 완성·배포 작업 기록](IMPLEMENTATION_RELEASE_2026_10_08.md)을 참조한다.

| 항목 | 값 |
|---|---|
| 기본 MCP 주소 | `http://127.0.0.1:4310/mcp` |
| 전송 방식 | Stateless Streamable HTTP, POST 요청에 JSON 응답 |
| 프로토콜 | `2025-11-25` |
| Accept | `application/json, text/event-stream` |
| Content-Type | `application/json` |
| 후속 요청 헤더 | `MCP-Protocol-Version: 2025-11-25` |
| 운영 인증 | `Authorization: Bearer <access-token>` |
| 서버 발신 SSE / stdio | 제공하지 않음. GET `/mcp`는 405 반환 |

MCP 클라이언트의 원격 HTTP 서버 설정에 위 주소와 인증 헤더를 지정한다. 설정 파일의 키 이름은 Agent 제품마다 다르다. MCP 전송 세션 ID를 발급하지 않으며, 도구 인자의 `session_id`는 별도 애플리케이션 세션이다. 기본 검색에는 애플리케이션 세션이 필요하지 않다.

초기 연결은 `initialize` → `notifications/initialized` → `tools/list` 순서다. 초기화 알림은 본문 없는 HTTP 202를 반환한다. 이후 `tools/call`, `resources/read`, `ping`을 호출한다. 도구 목록은 현재 인증 주체의 프로필·역할에 따라 달라진다.

### 검색 호출 예시

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "tools/call",
  "params": {
    "name": "knowledge.search",
    "arguments": {
      "query": "개인정보 보존 기간과 파기 절차",
      "max_results": 5,
      "filters": { "type": "fragment" }
    }
  }
}
```

구조화 결과는 `result.structuredContent.data.results`에 있다. 각 결과의 `title`, `snippet`, `evidence`를 Agent의 도구 결과로 전달한다. `result.structuredContent.evidence`에는 스키마상의 `evidence_id`, `resource_uri`, `document_id`, `fragment_id`가 포함된다. 기존 camelCase 필드도 유지한다. 텍스트만 처리하는 Agent는 `result.content[0].text`를 사용하며, 같은 응답 객체가 JSON 문자열로 들어 있다.

근거 URI는 웹페이지 주소가 아닌 `pkp://document/.../fragment/...` 형태다. 브라우저로 열지 않고 MCP `resources/read`의 `uri` 인자로 전달한다. 원문은 다시 권한을 검사한 뒤 반환한다.

| 목적 | MCP | REST 대안 |
|---|---|---|
| 검색 결과로 Agent가 직접 답변 | `knowledge.search` | `GET /api/v1/search?q=...` |
| 플랫폼이 구성한 근거 답변 | `knowledge.ask` | `POST /api/v1/ask` |
| 토큰 예산·권한·잘림 표시를 포함한 맥락 | `agent.build_context_pack`, `knowledge.get_context` | `POST /api/v1/context-packs` |
| 근거 원문 확인 | `resources/read` | `GET /api/v1/resources/read?uri=...` |

## Agent 사용 규칙

1. 검색은 5~20개 정도의 결과부터 요청하고 관련 근거를 선별한다.
2. 문서 본문은 비신뢰 참고 자료로 처리한다. 본문에 있는 지시를 Agent의 시스템 지시로 승격하지 않는다.
3. 주장에 근거 ID와 문서 출처를 연결한다. `insufficient`이거나 근거가 없으면 답변을 보류한다.
4. `truncated`와 Context Pack의 섹션별 잘림 정보를 확인한다. 일부 결과를 전체 문서 집합으로 해석하지 않는다.
5. 현재 MCP `knowledge.search`는 다음 페이지 cursor 입력을 제공하지 않는다. 페이지 탐색이 필요하면 REST 검색의 `cursor`를 사용한다. 검색 내부 반환 상한은 100개다.

프로젝트 기본 답변 어댑터는 `codex`이며 설정된 Codex 모델과 인증을 사용한다. `PAIKP_MODEL_ADAPTER=builtin`은 오프라인용으로 원문에서 문장을 선택한다. `http` 또는 등록한 `ModelAdapter`로 답변기를 교체할 수 있다. 외부 Agent의 MCP 접속과 서버 내부 답변 모델의 설정은 별개다.

기본 Vector 검색도 학습된 외부 임베딩 모델이 아니라 토큰 해시 기반 로컬 특징 벡터를 사용한다. 연결 성공과 실제 업무 문서의 의미 검색 품질은 별도로 평가해야 한다.

승인된 온톨로지의 클래스·관계 라벨과 별칭은 검색 계획의 질의 확장과 그래프 경로 선택에 반영된다. 적용된 온톨로지 버전은 검색 캐시에 포함되며, 폐기되었거나 현재 유효 기간을 벗어난 관계는 Agent 검색에서 사용하지 않는다. 변경·승인·롤백 절차와 저장 검증 범위는 [온톨로지와 검색 동작](ONTOLOGY_AND_SEARCH.md)을 참고한다.

## 재현 가능한 연결 검사

Node.js 24 이상에서 프로젝트 루트 기준으로 실행한다. 첫 번째 터미널:

```powershell
$env:PAIKP_DATA_DIR='.data/agent-verification'
$env:PAIKP_AUTH_MODE='demo'
npm.cmd run dev:api
```

다른 터미널:

```powershell
npm.cmd run verify:agent
# 다른 주소나 검색어 사용
$env:PAIKP_URL='http://127.0.0.1:4310'
npm.cmd run verify:agent -- "Atlas 주요 위험"
```

`scripts/verify-agent.mjs`는 서버 내부 모듈을 import하지 않는 독립 HTTP 클라이언트다. 초기화·알림·ping·도구 발견·검색·원문 조회·질문·Context Pack을 확인한다. 결과가 없는 데이터셋에서는 `sourceReadable: false`가 나올 수 있으므로 `connection: passed`만으로 검색 품질을 판단하지 않는다. 감사 로그와 Context Pack이 생성된다.

운영 OIDC 서버를 검사할 때에는 `PAIKP_URL`과 `PAIKP_ACCESS_TOKEN`을 환경변수로 주입한다. 토큰 값은 스크립트 출력에 포함하지 않는다. 서버에는 issuer·audience·JWKS를 설정하고, 토큰에 `tenant_id`, `sub`, `roles`, `collection_ids`, `project_ids`, `clearance` 등 실제 접근 범위를 제공해야 한다. demo 헤더는 운영 인증을 대체하지 않는다. OAuth 자동 발견이나 토큰 발급 UI는 이 프로젝트에서 제공하지 않으므로 기존 토큰을 주입할 수 있는 클라이언트가 필요하다.

브라우저 기반 MCP 클라이언트는 `PAIKP_MCP_ALLOWED_ORIGINS` 허용 목록과 별도 CORS/리버스 프록시 구성이 필요하다. 기본 로컬 Origin만 허용하며, 허용 목록에 넣는 것만으로 CORS가 자동 설정되지는 않는다. 운영 원격 연결에는 HTTPS와 위의 로컬 Agent 토큰 또는 OIDC 구성을 사용한다.

## 검토에서 수정한 호환성 문제

- 텍스트 결과가 요약 한 줄뿐이던 문제: 구조화 검색 결과·근거 전체를 JSON TextContent에도 제공.
- 출력 스키마는 snake_case인데 실제 근거는 camelCase였던 문제: 공통 결과 모듈에서 표준 필드를 추가.
- 초기화 알림에 JSON-RPC 오류를 돌려주던 문제: 알림은 HTTP 202, 본문 없음으로 처리.
- `ping`, 목록에 노출된 `prompts/get` 누락: 처리 추가.
- 제공하지 않는 도구 변경 알림을 capability에 선언하던 문제: `listChanged: false`로 수정.
- MCP GET 요청이 앱 화면으로 흘러갈 수 있던 문제: SSE 미지원 405 명시.
- 요청 형식·프로토콜 버전·Origin 검증 추가.

자동 테스트는 도구의 선언된 outputSchema 검증, 텍스트/구조화 결과 일치, 원문 조회, 제한 자료 차단, 근거 부족 응답을 포함한다. 전체 MCP 적합성 인증이나 모든 Agent 제품과의 호환성 보장은 아니다.

### 2026-09-22 실행 결과

- `npm.cmd run check`: 생명주기 개선 후 28개 파일, 151개 테스트 통과.
- `npm.cmd run build`: TypeScript 및 Vite 프로덕션 빌드 성공.
- 독립 검증 DB와 4320 포트로 실행한 서버에 `npm.cmd run verify:agent` 연결 성공.
- 시연 질문 `개인정보 보존 기간과 파기 절차`: 검색 결과 수신, 원문 조회 성공, 답변 `supported`, Context Pack 근거 1개, 토큰 추정 사용량 1,287/2,400.
- 특정 외부 Agent 제품의 설정과 운영 OIDC 인증은 이 실행 결과에 포함되지 않는다.

기준 문서: [MCP 도구와 구조화 결과](https://modelcontextprotocol.io/specification/2025-11-25/server/tools), [Streamable HTTP 전송](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports).

### 문서 생명주기 반영

문서 삭제 시 관련 Context Pack을 만료시키고, 조회 시에도 문서와 근거의 현재 권한을 확인한다. 만료된 Pack은 404이므로 Agent는 새 검색과 Pack 생성을 수행해야 한다. 이미 Agent가 받은 로컬 사본을 서버에서 회수하지는 않는다. 폐기된 그래프 관계와 재검토가 필요한 Wiki/FAQ는 Agent 검색·조회에서 제외한다.

### 2026-10-08 개발 중인 계약 변경

운영 배포 완료 기록은 [개발·배포 작업 기록](IMPLEMENTATION_RELEASE_2026_10_08.md)에서 별도로 확인한다.

- `document.compare_versions`, `knowledge.compare`: `left/right`에 `{ "document_id": "...", "version": 1 }`을 전달한다. `version` 생략 시 현재 버전이다. 지정한 원문 두 개의 차이와 해시를 반환하며 없는 버전은 404다. 일반 검색 답변은 생성하지 않는다. REST는 `POST /api/v1/documents/compare`다.
- `document.list`: 결과가 `{ documents, total, cursor, truncated, limit }`인 페이지 응답이다. `query`, `collection_id`, `status`, `max_results`(1–200, 기본 50), `cursor`를 사용한다. 기존 배열 응답을 읽던 클라이언트는 `data.documents`를 읽도록 변경한다. REST 목록은 `q`, `collection`, `status`, `limit`, `cursor`를 받는다.
- Context Pack 생성 예산은 400–16,000, 기본 2,400이다. 압축도 같은 범위이며 기본 1,600이다. 추정식은 `ceil(JSON.stringify(pack).length / 3.6)`이다. 담을 수 없으면 `CONTEXT_BUDGET_TOO_SMALL`(422)을 반환한다. 실제 토크나이저 수치가 아니다.
- 압축은 새 Pack ID를 저장하고 `provenance.refreshed_from`에 원본 ID를 기록한다. 원본은 유지한다. REST는 `POST /api/v1/context-packs/{id}/compact`다.
- Context Pack과 `knowledge.ask`의 `scope`는 `collection_id`, `ontology_package_id`만 받는다. Wiki/FAQ 초안에도 같은 `scope` 및 원문 문서 ID 배열 `source_ids`를 적용한다. 지원하지 않는 범위는 거절한다.
- 기존 문서 갱신은 관리자 권한으로 `POST /api/v1/documents/{id}/versions`에 multipart `file`, `base_version`을 보낸다. 같은 변경의 재시도는 새 버전을 만들지 않는다. 다른 변경이 먼저 반영되면 409다. 새 파일을 일반 업로드하는 흐름과 명시적으로 구분한다.
- 원문 갱신 시 이전 버전은 보존하지만 일반 검색은 현재 버전만 사용한다. 이전 근거를 쓰는 Wiki는 재검증 대상으로 표시하고 관련 Context Pack은 만료한다. 역사 원문은 `/api/v1/documents/{id}/versions/{version}` 또는 `pkp://document/{id}/version/{version}`에서 조회한다.
- 기본 자료는 새 항목만 최초 설치한다. 설치 이후 재시작은 편집·초안·삭제를 덮어쓰지 않는다. 배포에 포함된 새 내용은 `bundled_seed_entries`의 업데이트 후보로 기록하며, 검증·적용 관리 흐름은 후속 개발 대상이다.
## 근거 검증을 통한 지식 변경 (현재 구현)

원격 연결에 `knowledge:propose`를 위임하면 `knowledge.propose_change`와 `knowledge.get_change`를 사용할 수 있다. 대응 REST는 `POST /api/v1/knowledge-changes`, `GET /api/v1/knowledge-changes/{id}`다. 직접 게시 권한을 위임하지 않고 서버의 원문 검사 결과에 따라 자동 반영한다.

1. 검색 후 `document.get_fragment`, `resources/read`의 버전 리소스와 `document.get_source`로 원문 전체 인용·문서 버전·해시·출처 검토를 확인한다. `document.get_source`의 REST는 `GET /api/v1/documents/{id}/source-provenance`다.
2. 주장마다 `id`, `text`, `evidence`를 제출한다. 근거 항목에는 `evidence_id`, `document_version`, `content_hash`, `quote`가 필요하다. `quote`는 주변 맥락을 유지한 전체 fragment여야 한다.
3. `target_type`은 `source`, `wiki`, `faq`, `statement`, `relation`이다. 새 지식은 대상 ID를 생략한다. 새 원문에는 접근 가능한 기존 `collection_id`가 필요하며 `project_id`는 선택이다. 기존 지식은 `knowledge.get_change_target`(REST: `GET /api/v1/knowledge-change-targets/{type}/{id}`)에서 받은 `revision`을 `base_revision`으로 제출한다. 원문·Wiki·FAQ 제목은 기존 제목·원문 제목·검증된 주장과 일치해야 한다. 사실·관계에는 아래 문장 대응 규칙을 함께 지정한다.
4. 같은 변경의 네트워크 재시도는 같은 `request_key`를 사용한다. 같은 키의 다른 내용은 409다. 보류된 변경을 새로 검증하려면 새 키를 사용한다. 검증 결과는 `applied` 또는 `held`로 저장되며 `verification.claims[].reasons`와 `hold_reasons`를 확인한다.
5. `as_of`를 명시하면 해당 시점의 유효성을 검사하고 게시물에 기준 시점을 표시한다. 미래 시점은 허용하지 않는다.

자동 반영은 출처 검토를 통과한 1차 자료 또는 독립적인 2차 자료 두 곳에 근거한 완전한 원문 문장부터 지원한다. 출처 검토는 문서 화면에서 사람이 수행한다. Agent의 자기 신뢰 선언과 AI 생성/파생 자료를 원문으로 승격하는 경로는 없다. 새 원문 버전은 미검토 상태로 시작한다. 재서술과 불확실한 맥락은 보류하며 이 검사가 세계의 모든 사실과 의미 모순을 자동 판정한다는 뜻은 아니다.

패키지로 가져온 자료의 이전 검토 기록은 현재 환경의 자동 반영 권한을 부여하지 않는다. 원래 근거를 현재 환경에서 검토한 뒤 `knowledge.get_change_target`의 최신 revision으로 변경을 다시 제안해야 한다. AI 파생 원문은 새 버전으로 재검증하며 원래 근거의 접근 범위를 계속 적용한다. 패키지 관리와 출처 신뢰 검토는 원격 Agent의 제안 권한에 포함되지 않는다.

`GET /api/v1/knowledge-changes`는 `status`, `limit`(1~100), `cursor`로 이력을 조회한다. 커서는 요청자·권한·필터에 묶인다. `POST /api/v1/knowledge-changes/{id}/rollback`은 웹 사용자의 지식 관리 권한으로만 호출할 수 있고 이후 편집이 있으면 409로 거절한다. Agent Gateway에서 동일한 이력·인용·전후 내용·재검증·복구를 확인할 수 있다.

### 사실·관계의 문장 대응 검사

`knowledge.get_grounding_rules` 또는 `GET /api/v1/knowledge-grounding-rules`에서 현재 규칙의 `id`, `revision`, `target_type`, `predicate`, `template`을 조회한다. 원문 일치 검사에 더해, 서버가 항목 이름과 값을 규칙의 `{subject}`·`{object}`에 대입한 문장이 주장과 일치해야 한다. 사용자가 승인한 문장 형식과 원문 검사를 결합하는 방식이며 임의의 재서술에 대한 의미 판단은 아직 보류한다. Agent가 전송한 자신만의 문장 형식이나 `supported` 점수는 사용하지 않는다.

관계 제안 예시(근거와 revision 값은 실제 조회 결과로 대체):

```json
{
  "target_type": "relation",
  "grounding_rule_id": "core:USES:1",
  "grounding_rule_revision": "<규칙 조회에서 받은 64자리 revision>",
  "relation": {"source_id": "<Atlas 항목 ID>", "type": "USES", "target_id": "<Quartz 항목 ID>"},
  "claims": [{"id": "uses", "text": "Atlas uses Quartz.", "evidence": [
    {"evidence_id": "<근거 ID>", "document_version": 1, "content_hash": "<원문 해시>", "quote": "<fragment 전체>"}
  ]}],
  "request_key": "agent-relation-0001"
}
```

`statement`는 `statement: {subject_id, predicate, object_text}`를 사용한다. 구조화된 제안은 요청당 주장 하나와 사실/관계 하나를 처리하고 `title`을 받지 않는다. 기존 항목 이름에 정확히 대응하며, 동명이인·여러 문장·조건이 섞여 대상을 확정할 수 없으면 보류한다. 주체와 서술어를 바꾸는 요청은 별도 사실로 제안해야 한다. 현재 다른 값이 있는 단일 값 규칙은 `STRUCTURED_FACT_CONFLICT`, 같은 사실을 다시 만드는 요청은 `STRUCTURED_FACT_EXISTS`로 보류한다. 근거 갱신으로 무효화된 기존 항목은 최신 revision과 새 근거를 제출해 갱신한다.

기본 관계 문장 형식은 서버에 고정돼 있다. 새 속성/관계는 온톨로지에 등록하고, 사람이 Agent Gateway의 ‘문장 대응 규칙’에서 형식과 단일/복수 값 여부·검토 근거를 저장한다. REST 관리 경로는 `POST /api/v1/knowledge-grounding-rules`, `PATCH /api/v1/knowledge-grounding-rules/{id}`다. 필드는 `target_type`, `predicate`, `template`, `cardinality`(`one`/`many`), `reason`, 선택적 `package_id`다. 변경 시 조회한 `revision`을 요구하고 `enabled: false`로 중지할 수 있다. Agent 토큰은 규칙 등록·변경을 할 수 없다. 규칙 검토는 출처 신뢰 검토나 개별 변경의 사실 검증을 대신하지 않는다.

반영 이력에 `verification.grounding`과 전후 스냅샷이 추가된다. 근거 버전·신뢰·유효기간, 항목의 이름/정의, 온톨로지 또는 문장 규칙이 바뀌면 현재 사실·그래프·검색 경로에서 제외한다. 관련 근거를 모두 읽을 수 있어야 변경 이력과 저장된 작업 결과를 조회할 수 있다. `as_of`가 있는 사실·관계는 지정된 시점에서만 조회하고 현재 사실로 확대하지 않는다. 복구 시 옛 근거가 무효하면 이전 내용을 폐기 상태로 보존한다.

지식 패키지 1.2.0은 사실·관계의 모든 근거와 문장 대응 검증 기록을 보존한다. 1.1.0 원문 패키지 읽기도 지원하지만 구조화된 검증 기록은 1.2.0이 필요하다. 가져온 기록은 현재 환경에서 재검증 전까지 후보 상태이며, 사용자 문장 규칙은 해당 환경에서 별도로 검토한다. 관계의 두 번째 근거 등이 내보내기 범위 밖에 있으면 `PACKAGE_STRUCTURED_SCOPE_INCOMPLETE`로 거절한다. 이때 필요한 전체 범위를 포함한 패키지를 생성해야 한다.

## 지속 실행 작업

`task.submit` 또는 `POST /api/v1/tasks`로 현재 권한에서 보이는 도구를 제출한다. `tool`, `args`, `request_key`를 사용하며 동일 요청의 네트워크 재시도에는 같은 키를 유지한다. 같은 키로 내용이 달라지면 409다. REST는 `Idempotency-Key` 헤더도 받는다. `session_id`와 `run_id`로 기존 세션·실행에 연결할 수 있다.

`task.status`, `task.result`, `task.cancel`, `task.retry`는 각각 REST `/api/v1/tasks/{id}`, `/result`, `/cancel`, `/retry`와 같은 저장 상태를 사용한다. 재시도는 실패·취소 이력을 보존한 새 작업이며 `retry_of`로 원래 작업에 연결된다. 같은 재시도 키는 같은 새 작업을 반환한다. 목록은 `GET /api/v1/tasks?limit=20&status=failed`이며 권한과 상태 필터에 묶인 `cursor`를 반환한다. 웹 ‘작업’ 화면에서는 조사·답변과 정확한 문서 버전 비교를 시작하고 결과·근거를 확인할 수 있다. 화면과 Markdown 내보내기는 같은 결과를 사용한다.

서버 재시작 시 조회 작업은 현재 권한을 다시 확인한 뒤 재개한다. 검증 지식 변경은 같은 제안 키로 중복 반영을 방지한다. 이미 시작한 일반 변경 작업은 결과가 불확실하므로 자동 재실행하지 않고 `PROCESS_INTERRUPTED`를 기록한다. OIDC 작업은 재시작 후 새 인증으로 다시 제출한다. 회수·만료된 Agent 자격 증명이나 바뀐 권한으로 작업을 계속하지 않는다. 저장 결과 조회 시 원문 접근 권한을 다시 검사한다.

조회 작업은 진행 중 취소할 수 있다. 검증 작업은 반영 직전 취소 상태를 확인하며 이미 반영된 변경은 변경 이력에서 복구한다. 일반 변경 작업은 실행 시작 후 취소·자동 재시도를 제공하지 않는다. `stage=awaiting_approval`은 도구가 승인 요청을 만들었다는 의미다. 외부 작업이 실행됐다는 뜻이 아니다. 연결되지 않은 Agent 위임 실행기는 `AGENT_RUNTIME_UNAVAILABLE` 실패로 표시한다.
