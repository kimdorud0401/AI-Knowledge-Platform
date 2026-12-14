# PAIKP 문서 안내

v1.1 · 2026-12-14 · [프로젝트 홈](../README.md) · [설치부터 첫 검색까지](INSTALL.md) · [HTML 통합 매뉴얼](USER_MANUAL.html) · [설치·연결 검증 결과](VALIDATION.md)

## 설치와 운영

| 할 일 | 읽을 문서 |
|---|---|
| 외부 모델 없이 시작 | [Node.js 시연](INSTALL.md#nodejs-시연) |
| 가입·승인·OIDC 설정 | [자체 계정](INSTALL.md#자체-계정) · [운영 전 확인](RUNBOOK.md#운영-배포-전-확인) |
| 백업·업데이트·복구 | [운영 매뉴얼](RUNBOOK.md) · [실제 배포 절차](../deploy/PRODUCTION_RUNBOOK.ko.md) |
| HTTPS·키·서비스 확장 | [배포 보안](../deploy/README.md) · [기업용 배포 설계](../deploy/enterprise-profile.md) |
| 개발과 회귀 검사 | [프로젝트 구조](PROJECT_STRUCTURE.md) · [검사 명령과 한계](VALIDATION.md#회귀-검사) |

## MCP와 모델

| 할 일 | 읽을 문서 |
|---|---|
| 내 자료를 외부 앱에 연결 | [Pi·Cursor·VS Code·Codex 설정](AGENT_INTEGRATION.md#화면에서-외부-agent-연결하기) |
| 토큰 만료·무기한·교체·회수 | [운영자 안내](RUNBOOK.md#mcp-연결과-토큰-관리) · [인증 API](AGENT_INTEGRATION.md#연결-정보) |
| Pi에서 로컬 모델로 검색 | [Pi 직접 호출과 문제 해결](AGENT_INTEGRATION.md#pi에서-로컬-모델로-검색하기) |
| 조직의 답변·임베딩 모델 선택 | [로컬 모델](AGENT_INTEGRATION.md#지식-서버의-로컬-모델-연결) · [Codex](CODEX_LUNA.md) · [색인과 검증](RUNBOOK.md#모델-교체와-색인-상태) |
| 도구·작업 위임·업무 흐름 | [Agent 연동 매뉴얼](AGENT_INTEGRATION.md) · [REST 계약](../spec/v1.1/paikp_openapi_3.1.1.json) |

## 자료와 지식 관리

- [작업 공간·연구·검토함·알림](WORKSPACE_CONVENIENCE.md) · [Wiki 카테고리](WIKI_CATEGORIES.md) · [AI 문서 팩과 일괄 등록](DOCUMENT_PACKS.md)
- [참고 자료 27개 팩 685편](wiki/REFERENCE_PACKS.md) · [Solaris 및 Oracle 운영 자료](wiki/solaris112-oracle11g/IMPORT_PLAN.md)
- [온톨로지 편집](ONTOLOGY_EDITOR.md) · [수집과 검색 동작](ONTOLOGY_AND_SEARCH.md) · [의미 무결성](ONTOLOGY_SEMANTIC_INTEGRITY_SPEC.md)
- [관계 근거와 추론 설명](ontology/explanations.md) · [JSON-LD 내보내기](ontology/export.md) · [가져오기](ontology/import.md) · [로컬 OWL 추론](ontology/reasoner.md)
- [단계별 온톨로지 설계와 평가](ontology/README.md)

## 과거 계획과 검증 기록

아래 문서는 작성 당시의 결과를 보존한다. 현재 설치와 운영은 위 매뉴얼을 기준으로 한다. 과거 보고서의 `output/` 경로는 당시 로컬 시험 산출물이다.

- 설계와 범위 · [개발 계획](DEVELOPMENT_PLAN.md) · [설계 검토](DESIGN_REVIEW.md) · [개선 제안](improvements/README.md) · [초기 시험](VERIFICATION_REPORT.md)
- 9월 · [코드 검토](CODEBASE_REVIEW_2026-09-23.md) · [후속 구현](COMPLETION_2026-09-23.md) · [화면 검토](FULL_REVIEW_AND_GUI_2026_09_24.md) · [기능 검토](FEATURE_REVIEW_2026_09_24.md) · [감사](PROJECT_AUDIT_2026_09_25.md) · [조치](REMEDIATION_2026_09_25.md)
- 10월 · [기능 검토와 개선 인터뷰](FEATURE_REVIEW_2026_10_08.md) · [구현·출시 기록](IMPLEMENTATION_RELEASE_2026_10_08.md) · [출시 조건](RELEASE_READINESS_PLAN_2026_10_16.md) · [실행 기록](reviews/)
- 주제별 · [문서 생명주기 검토](DOCUMENT_LIFECYCLE_REVIEW.md) · [구현 계획](DOCUMENT_LIFECYCLE_IMPLEMENTATION_PLAN.md) · [LLM·Wiki·그래프](LLM_WIKI_GRAPH_REVIEW.md)

문서를 수정할 때는 화면과 API의 지원 범위를 구분한다. 검사 결과에는 대상 버전과 실행일, 명령, 실패와 재실행 내역을 남긴다.
