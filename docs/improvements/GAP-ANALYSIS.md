# 요구사항 갭 분석 — 신규 요구사항 제안 및 정합성 지적

- 대상: DOC-02 (SRS 164건), requirements_catalog.json, mcp_tool_catalog_84.json
- 상태: Proposed
- 방법: 사용자 시나리오(DOC-01 §4.1)·Abuse Case(DOC-08 §1.2)·운영 Runbook(DOC-09 §9.1)을 요구사항 목록과 교차 대조하여, 설계 문서에는 언급되지만 요구사항으로 승격되지 않았거나 어느 문서에도 없는 항목을 식별.

## 1. 신규 요구사항 제안 (12건)

CR-002/003/004에서 제안된 4건(SRCH-023, SEC-017, SEC-018, NFR-031)을 포함해 총 12건. 나머지 8건은 아래와 같다.

### SRCH-024 — 답변 언어 정책 (Should, MVP/M2)

> 시스템은 답변 언어를 질의 언어, 사용자 Locale, 명시적 요청의 우선순위 규칙으로 결정하고, Evidence 원문 언어와 답변 언어가 다른 경우 번역된 인용임을 표시해야 한다.

- 근거: NFR-016(i18n)은 UI·분석기를 다루고 SRCH-016은 질의 언어를 다루지만, **답변을 어떤 언어로 생성하는가**는 규정이 없다. 한국어 질문에 영어 문서 근거가 잡히는 경우가 Pilot에서 빈발할 패턴인데, 번역 인용은 Citation entailment 평가(문장이 근거로 지지되는가)에 직접 영향을 준다.

### SRCH-025 — Tool 응답 크기 계약 (Must, MVP/M2)

> Agent에 반환되는 Tool 결과와 Context Pack은 요청된 token/결과 수 상한을 초과하지 않아야 하며, 잘림이 발생한 경우 잘림 여부·기준·추가 조회 수단(cursor 또는 Resource URI)을 구조화 필드로 표시해야 한다.

- 근거: 공통 입력에 `max_results`, Context Pack에 token_budget이 있으나 **초과 시 동작(silent truncation 금지)** 이 계약화되어 있지 않다. Agent가 잘린 결과를 전체로 오인하는 것은 품질 사고(불완전한 근거로 확신)로 이어진다. DOC-05 §4.3의 "token budget 초과 시 diversity 보존" 원칙을 Tool 계약 수준으로 승격.

### ING-013 — 초기 대량 적재 모드 (Should, MVP/M1)

> 시스템은 Pilot 초기 적재를 위한 bulk ingest 모드를 제공해야 하며, 이 모드에서 처리량 우선 실행, 진행률·실패 목록 리포트, Interactive 검색 SLO 보호(스로틀 또는 시간창)를 지원해야 한다.

- 근거: NFR-006(10,000페이지/시간)과 NFR-021(성능 격리)이 있으나 초기 migration 시나리오(DOC-10 §8.2 "Pilot ingest")를 지원하는 운영 모드 요구사항이 없다. Pilot 첫날 경험을 좌우하는 경로다.

### EXP-013 — 지식 변경 구독 (Could, Growth)

> 사용자는 문서·Entity·주제 단위로 변경 알림을 구독할 수 있어야 하며, 구독 알림에는 변경 유형과 근거 링크가 포함되어야 한다.

- 근거: ADM-011(Webhook/Event)은 시스템 통합용이고, 사람 사용자용 구독("이 규정 바뀌면 알려줘")이 없다. DOC-01의 "규정 변경 영향 분석" 시나리오의 자연스러운 후속이며 재방문(Reuse/Adoption KPI)을 견인한다.

### EXP-014 — Zero-result·Gap 라우팅 (Should, MVP/M3)

> 검색 결과가 없거나 근거 부족으로 답변이 보류된 경우, 시스템은 Knowledge gap 기록을 생성하고 사용자에게 대안 행동(질의 수정 제안, 관련 Collection, 문서 Owner에게 질문 전달)을 제시해야 한다.

- 근거: SRCH-013은 "부족을 명시"까지만 요구한다. knowledge-gap-analysis Prompt와 FAQ gap 신호는 존재하므로(DOC-05 §7.3, DOC-06 §6.2) 이를 사용자 경험 요구사항으로 연결하면 no-answer가 지식 운영 개선 입력이 되는 루프가 완성된다. Quality Dashboard의 no-answer 지표(DOC-05 §9.3)와 짝을 이룬다.

### ADM-013 — 평가 Dataset 거버넌스 (Should, Growth)

> Golden/Red-team Dataset은 버전, Owner, 승인 이력, 요구사항·시험 연결과 함께 관리되어야 하며, Production feedback에서 Dataset으로의 승격은 개인정보 최소화 검토를 거쳐야 한다.

- 근거: Dataset이 Release Gate의 판정 기준(NFR-023)임에도 Dataset 자체의 lifecycle 요구사항이 없다. DOC-10 §1.1이 "feedback을 golden set으로 승격"을 언급하므로 승격 절차의 privacy 통제를 요구사항화한다.

### WFL-017 — 승인자 경험 (Should, Growth)

> 승인 요청은 승인자에게 알림 채널(Portal, Email 또는 Webhook)로 전달되어야 하며, 승인 대기 목록에서 요약·Diff·Risk·만료 시한을 확인하고 결정할 수 있어야 한다. 만료 임박 승인은 재알림한다.

- 근거: Approval 객체·API·바인딩은 정밀하게 설계됐지만(DOC-06 §7.2.7) **승인자가 요청을 어떻게 인지하는가**가 없다. 승인 만료(1800s 예시)가 잦으면 Agent 작업이 반복 실패하고, 이는 Agent Safe Completion KPI를 실행 품질과 무관하게 저하시킨다.

### MCP-017 — Session 동시성·수명 한계 (Should, MVP/M2)

> Agent Session과 동시 Tool Call 수, Session당 Context Pack 수는 Profile·Tenant 정책으로 제한되어야 하며, 한계 초과는 RATE_LIMITED와 구분되는 명시적 오류로 반환해야 한다.

- 근거: ADM-012(Rate limit/Quota)는 호출 빈도를 다루지만 **동시 세션·리소스 보유량**(세션 폭주, context pack 누적)의 한계가 없다. 오작동 Agent의 리소스 고갈 공격면(AC-11 유사)을 세션 축에서 닫는다.

## 2. 정합성 지적 (v1.1에서 수정 권고)

### F-01 — R5 등급 Tool의 부재

R0–R5 등급 체계가 전 문서에 걸쳐 정의되고 R5 정책(이중 승인, change window)이 상세하지만, **Tool Catalog 84종에 R5 Tool이 하나도 없다** (실측: R0:3, R1:45, R2:18, R3:11, R4:7). production deploy·bulk delete는 예시로만 언급된다.

- 권고: 의도라면 "R5 행위는 Core Tool로 노출하지 않고 승인형 Deployment Workflow(WFL-016)로만 수행한다"를 DOC-06 §3.4에 명문화하고, R5 행이 실행 경로 없이 남지 않도록 Workflow 정의 쪽 요구사항과 연결한다. Catalog에 R5를 추가할 계획이라면 Enterprise phase tool로 명시한다.

### F-02 — SRCH-007(Rerank)의 우선순위·게이트 불일치

SRCH-007은 Should인데 MVP 품질 게이트 NDCG@10 ≥ 0.75(DOC-10 §4.2)는 사실상 rerank 유무에 민감하다. Should 기능이 Must 게이트의 전제가 되면 우선순위 체계가 흔들린다.

- 권고: CR-004의 판정과 연동 — rerank 없이 게이트를 통과하면 Should 유지, 벤치마크에서 rerank가 필수로 판정되면 Must로 승격하고 stage budget(500ms)을 재배분한다.

### F-03 — memory.checkpoint(R3, MVP)와 승인 체계 시점 불일치

TOOL-065 memory.checkpoint는 approval `policy` 모드의 R3 Tool로 MVP에 배정되어 있으나, 승인 **결정**(approve/reject) API는 Growth다. MVP 시점에 policy가 승인을 요구하도록 설정되면 처리 경로가 없다.

- 권고: MVP에서는 해당 Tool의 정책 기본값을 "auto + 기록 강화"로 고정함을 Tool metadata에 명시하거나, MVP 범위의 R3 Tool에 한해 "정책상 승인 불요" 제약을 SRS에 주석으로 추가한다.

## 3. 반영 방법

- 신규 12건을 requirements_catalog.json/traceability.csv에 추가하면 총 176건이 된다 (Must 130 / Should 44 / Could 2 예상).
- 각 건은 기존 규칙대로 Test ID(T-{ID})를 부여하고 대표 설계문서를 연결한다: SRCH-024/025→05, ING-013→04/09, EXP-013/014→05, ADM-013→10, WFL-017→06/07, MCP-017→06.
- F-01~03은 Change Request 없이 v1.1 문서 수정(Minor)으로 처리 가능하되, F-01은 Security 검토 확인을 권고한다.
