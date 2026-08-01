# Portable AI Knowledge Platform

문서를 넣으면 권한이 적용된 검색·근거 답변·Knowledge Graph·Wiki/FAQ·Agent Context Pack으로 이어지는 단일 노드 기업 지식 플랫폼이다. 설계 기준선 v1.1의 M1–M3 흐름을 실행 가능한 제품으로 구현했다.

## 바로 실행

```powershell
npm.cmd install
npm.cmd run check
npm.cmd run coverage
npm.cmd run build
npm.cmd start
```

브라우저에서 `http://localhost:4310`을 연다. 최초 시작 시 한국어 정책·프로젝트·운영 문서가 들어 있는 시연 Dataset이 자동 생성된다. 기본은 폐쇄망·demo 인증 모드다. 실제 배포에서는 `.env.example`의 OIDC 설정을 채우고 `PAIKP_AUTH_MODE=oidc`를 사용한다.

## 구현 범위

- PDF/DOCX/XLSX/PPTX/HTML/Markdown/TXT/EML/이미지/JSON/CSV 업로드, 보안 검사, SHA-256 불변 보관, 구조 Chunk와 Job checkpoint
- 한국어 형태소-lite + 문자 2–3gram 이중 FTS, 로컬 의미 Vector, Metadata·Graph를 RRF로 융합
- 단일 AuthorizationService의 ACL pushdown·후검증·fingerprint와 S1–S12 누출 방지 구조
- 문장별 Citation, supported/partial/insufficient 상태, Knowledge gap, Evidence 역추적
- Entity/Relation/Statement Provenance, Graph 탐색·영향 분석, Wiki/FAQ/Project/Person/Process View
- Context Pack 1.1.0 JSON Schema 검증, Token budget·잘림·ACL 결합
- MCP 2025-11-25 initialize/tools/resources/prompts와 57개 MVP Tool handler
- OIDC/OAuth Token 검증 Adapter, Session 한도, R0–R5 Tool 가시성, RFC 9457 오류
- SQLite WAL, append-only hash-chain Audit, 검증 백업·restore smoke, Stage latency 계측
- Collection·Model·Agent Registry, 실패 Job 재시도, 검증 가능한 오프라인 업데이트 Bundle
- React Portal: Evidence spine, 문서 수집, Graph Explorer, Agent Gateway, 운영 Console

**P2 Growth 및 Enterprise:** 요청 원문·대상·diff에 결합된 Approval Center와 이중 통제, plan·simulate·execute·verify·handoff 및 역순 compensation을 포함한 Workflow DSL, Tenant별 workspace 격리·기본 egress deny·변경 전 preview diff를 구현했다. MCP 비동기 task와 agent run, Hermes profile, Principal/Tenant/Tool/Model/Connector quota·비용 계측·batch 성능 격리, 수집 민감도 분류·삭제 전파·선택 OCR·증분 재처리, conformance kit를 갖춘 Connector SPI와 permission sync를 제공한다. Ontology 확장 versioning·review·시간 유효성 timeline, 검색 explainability·feedback·export·subscription, Prompt Registry·feature flag·webhook·dataset governance, online evaluation experiment와 judge calibration도 포함한다. 보안·관리 범위는 incident response endpoint와 policy simulation, Tenant 관리·암호화·retention·legal hold, WORM Audit export·SBOM·secret broker·전용 deployment channel까지 확장되며, Knowledge Package export/import와 Model·Vector Index·Graph Store·Object Store·Agent Runtime adapter seam으로 배포와 저장 계층을 교체할 수 있다.

## 구조

```text
src/server/   core, ingest, search, authorization, graph, MCP, operations
src/web/      Portal UI
src/shared/   public TypeScript contracts
spec/v1.1/    requirements, MCP catalog, JSON Schema, OpenAPI
docs/         design baseline, development plan, runbook
deploy/       offline deployment profile
```

API 계약은 `GET /api/v1/openapi.json`, MCP endpoint는 `POST /mcp`다. 운영 절차는 [docs/RUNBOOK.md](docs/RUNBOOK.md), Enterprise HA·DR·확장 배포 기준은 [deploy/enterprise-profile.md](deploy/enterprise-profile.md), 원본 개발계획은 [docs/DEVELOPMENT_PLAN.md](docs/DEVELOPMENT_PLAN.md)를 참고한다.

용량 게이트는 `npm.cmd run benchmark:full`, 수집 처리량은 `npm.cmd run benchmark:ingest`로 재현한다. 60개 다국어 Golden query와 UAT-01~08은 `npm.cmd run check`에 포함된다.
