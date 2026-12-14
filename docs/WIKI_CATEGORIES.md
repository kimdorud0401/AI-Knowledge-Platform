# Wiki 카테고리

Wiki 카테고리는 제품 문서, 운영 절차, 정책처럼 주제별 지식 묶음을 만들고, 원문 업로드·검수·게시·검색·열람에 연결한다. Wiki와 FAQ의 문서 유형은 유지하며 카테고리는 Wiki에만 적용한다.

## 카테고리 관리

**지식 관리 → Wiki 카테고리**에서 검수자와 관리자는 카테고리를 만들고 이름과 설명을 수정할 수 있다. 같은 이름은 중복 등록할 수 없다. Wiki가 연결된 카테고리는 먼저 각 Wiki의 카테고리를 변경해야 삭제할 수 있다. 사용자가 읽을 수 있는 게시 Wiki가 하나도 없는 카테고리는 일반 검색·열람자에게 표시하지 않는다.

## 업로드와 편집

**지식 관리 → Wiki·FAQ**에서 PDF, Word, PowerPoint, Excel, Markdown 등 문서를 일괄 가져올 때 카테고리를 지정한다. 문서는 기존과 같이 선택한 Collection에 색인되고 원문 Evidence에 연결된 Wiki 초안으로 생성된다. 생성된 초안은 편집 화면에서 분류를 다시 지정할 수 있으며, 게시 검토와 승인 절차는 그대로 적용된다. 카테고리를 고르지 않으면 미분류 Wiki로 저장된다.

## Wiki 찾아보기와 검색

**Wiki와 맥락 → Wiki** 탭에서 카테고리와 제목·요약 검색으로 게시된 Wiki를 좁힐 수 있다. 통합 검색에서 결과 유형으로 Wiki를 고른 뒤 카테고리를 추가로 선택할 수 있다. 검색 결과와 카테고리 목록은 기존 접근 권한 검사를 그대로 따른다.

## 외부 앱에서 결과 확인

먼저 **Wiki와 맥락**에서 해당 페이지가 게시되어 현재 계정에 보이는지 확인한다. [MCP 연결](AGENT_INTEGRATION.md#화면에서-외부-agent-연결하기)에서 원문 컬렉션과 필요한 프로젝트에 읽기 범위를 지정한다. 같은 문구로 검색한 뒤 카테고리 ID를 추가해 비교한다. 카테고리 필터가 연결의 자료 권한을 확장하지 않는다.

## API

- `GET /api/v1/wiki-categories`: 현재 접근 범위의 카테고리와 게시 Wiki 수를 조회한다.
- `POST /api/v1/wiki-categories`: 카테고리를 만든다.
- `PATCH /api/v1/wiki-categories/{id}`: 이름이나 설명을 수정한다.
- `DELETE /api/v1/wiki-categories/{id}`: 사용 중이 아닌 카테고리를 삭제한다.
- 문서 가져오기와 `/api/v1/page-management`의 생성·수정 요청에 `category_id`를 전달해 Wiki 분류를 지정한다.
- `GET /api/v1/pages?type=wiki&category_id={id}`는 해당 분류를 열람한다. `category_id=uncategorized`는 미분류 문서를 뜻한다.
- `GET /api/v1/search?q=...&wiki_category_id={id}`는 선택한 분류의 Wiki 결과만 반환한다. 미분류는 `wiki_category_id=uncategorized`를 사용한다.
- `knowledge.search` MCP Tool은 `filters.wiki_category_id`로 같은 검색 범위를 지정할 수 있다.

카테고리 생성·수정·삭제와 Wiki 분류 변경은 감사 로그에 남는다. 카테고리 정보는 테넌트별로 분리되며 Wiki 본문의 보안 등급과 원문 Collection 권한이 검색·열람을 제한한다.
Knowledge Package에는 카테고리 정의와 페이지 연결이 포함된다. 다른 테넌트로 가져올 때 전역 ID가 겹치는 카테고리나 페이지는 새 ID로 매핑해 연결을 보존한다.
