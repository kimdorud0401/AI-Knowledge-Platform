# 프로젝트 문서 안내

현재 기능을 사용하려면 아래 실행·사용 문서를 먼저 읽는다. 설계 요구사항과 과거 검증 결과는 현재 구현의 보증이 아니다.

| 목적 | 문서 |
|---|---|
| 2026-10-16 상용 서비스 보완 범위·구현·출시 조건 | [출시 보완 계획](RELEASE_READINESS_PLAN_2026_10_16.md) |
| 설치와 구현 범위 | [프로젝트 README](../README.md) |
| 화면 사용과 문제 해결 | [사용자 매뉴얼](USER_MANUAL.html) |
| 연구 공간·작업 결과 저장·검토함·구독 | [작업 공간 편의 기능](WORKSPACE_CONVENIENCE.md) |
| 운영·복구·API 예제 | [Runbook](RUNBOOK.md) |
| 코드 위치와 테스트 실행 | [프로젝트 구조](PROJECT_STRUCTURE.md) |
| 2026-10-08 기능 검토·Agent 도구 재현·개선 인터뷰 | [기능 검토와 개선 인터뷰](FEATURE_REVIEW_2026_10_08.md) |
| 2026-09-25 검수 결함 수정과 현재 제한 | [개선 결과](REMEDIATION_2026_09_25.md) |
| 2026-09-25 설계·구현 검수와 재현된 결함 | [프로젝트 설계·구현 검수](PROJECT_AUDIT_2026_09_25.md) |
| 외부 Agent 검색 연결 | [Agent 연결](AGENT_INTEGRATION.md) |
| AI 생성과 JSON 문서 팩 일괄 등록 | [AI 문서 팩](DOCUMENT_PACKS.md) |
| 기본 참고 자료 15개 팩·350편·출처·온톨로지 | [기본 참고 자료 안내](wiki/REFERENCE_PACKS.md) |
| 기존 Codex 로그인으로 Luna/high 사용 | [Codex Luna 연결](CODEX_LUNA.md) |
| 온톨로지와 검색 경로 | [온톨로지와 검색](ONTOLOGY_AND_SEARCH.md) |
| 온톨로지 평가 결함·개선 순서·완료 기준 | [온톨로지 기능 개선 계획](ONTOLOGY_IMPROVEMENT_PLAN.md) |
| 2026-10-10 현재 코드·고정 평가·새 문맥 사례 재점검 | [온톨로지 기능 재점검 결과](ONTOLOGY_RECHECK_2026_10_10.md) |
| JSON 없이 온톨로지 추가·수정·삭제 | [온톨로지 관리 안내](ONTOLOGY_EDITOR.md) |
| LLM·Wiki·그래프 범위 | [기능 검수](LLM_WIKI_GRAPH_REVIEW.md) |
| 모델·로그인 설정 및 남은 과제 완료 | [후속 구현 완료](COMPLETION_2026-09-23.md) |
| 2026-09-23 결함 보완·사용성·검증 | [이전 검수 기록](CODEBASE_REVIEW_2026-09-23.md) |
| 2026-09-24 전체 기능·GUI 일관성·실제 화면 검증 | [전체 기능 및 GUI 검수](FULL_REVIEW_AND_GUI_2026_09_24.md) |
| Solaris 11.2·Oracle 11gR2 RAC/ASM 운영 지식 | [Wiki 수집 묶음과 분류 안내](wiki/solaris112-oracle11g/IMPORT_PLAN.md) |

`DEVELOPMENT_PLAN.md`, `DESIGN_REVIEW.md`, `improvements/`와 `spec/`는 설계·요구사항의 이력이다. `VERIFICATION_REPORT.md`는 2026-07-19 시험 기록이며, Agent·문서 생명주기 보고서의 실행 수치도 각각 표시된 날짜 기준이다.

문서를 수정할 때는 화면 기능과 API 기능을 구분하고, 실제 연결된 모델과 확장 인터페이스를 구분한다. 테스트 수에는 실행일과 명령을 함께 기록하며 실제로 실행하지 않은 성능·배포·외부 연결 성공을 기재하지 않는다.
