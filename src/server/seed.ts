import { pathToFileURL } from 'node:url';
import { getDb } from './db.js';
import { ingestDocument } from './ingest.js';
import { id, nowIso, stableId } from './id.js';
import { config } from './config.js';
import { recordStatement } from './knowledge.js';
import { seedWorldClassics } from './world-classics-seed.js';
import { seedWorldHistory } from './world-history-seed.js';
import { seedAncientPhilosophy } from './ancient-philosophy-seed.js';
import { seedReferenceWiki } from './reference-wiki-seed.js';

const tenantId = 'acme';

const seedDocuments = [
  {
    title: '개인정보 보존 및 파기 규정 Rev.5',
    filename: 'privacy-retention-rev5.md',
    collectionId: 'col_policies',
    projectId: 'prj_portable',
    securityLabel: 'internal' as const,
    author: '정보보호위원회',
    content: `# 개인정보 보존 및 파기 규정 Rev.5

## 목적
이 규정은 개인정보(PII)의 수집 목적이 달성된 뒤 안전한 보존과 파기 절차를 정의한다. 모든 임직원과 개인정보 처리 시스템에 적용한다.

## 보존 기간
일반 고객 문의 기록은 처리 완료일로부터 3년간 보존한다. 계약 및 결제 증빙은 관련 법령에 따라 5년간 보존한다. 보존 기간이 끝난 개인정보는 법적 보존 명령이 없는 한 30일 이내에 파기해야 한다.

## 파기 절차
시스템 소유자는 매월 첫 영업일에 만료 대상을 검토한다. 개인정보 보호책임자의 승인을 받은 뒤 복구할 수 없는 방식으로 삭제하고, 작업 ID·대상 건수·검증 결과를 감사 로그에 남긴다. 백업본은 다음 정기 백업 순환 시점에 만료되며 최대 90일을 넘을 수 없다.

## 예외
법적 보존 명령이 활성화된 자료는 명령 종료일까지 파기를 보류한다. 보류 사유와 승인자를 기록하고 분기마다 재검토한다.`,
  },
  {
    title: 'Atlas 프로젝트 운영 헌장',
    filename: 'atlas-charter.md',
    collectionId: 'col_projects',
    projectId: 'prj_atlas',
    securityLabel: 'internal' as const,
    author: 'PMO',
    content: `# Atlas 프로젝트 운영 헌장

Atlas는 고객지원 지식 검색 시간을 절반으로 줄이기 위한 사내 프로젝트다. 제품 책임자는 김민서, 기술 책임자는 박준호이며 목표 릴리스는 2026년 10월 30일이다.

## 의사결정
2026년 7월 12일 아키텍처 위원회는 검색 코어를 외부 SaaS가 아닌 Portable AI Knowledge Platform 위에 구축하기로 결정했다. 폐쇄망 고객 지원과 근거 추적 요구가 주된 이유다.

## 주요 위험
RSK-ATLAS-03은 한국어 복합명사 검색의 재현율 저하다. 대응은 형태소 분석과 문자 n-gram 이중 인덱스를 적용하고 Golden query를 언어 유형별로 평가하는 것이다. Owner는 박준호다.

## 업무 흐름
지원 문서 수집 → 보안 검토 → 지식 색인 → 도메인 전문가 검수 → Pilot 게시 순서로 진행한다. 검색 품질과 ACL 누출 시험이 모두 통과해야 Pilot로 전환한다.`,
  },
  {
    title: '장애 대응 프로세스',
    filename: 'incident-response.md',
    collectionId: 'col_policies',
    projectId: 'prj_portable',
    securityLabel: 'internal' as const,
    author: 'SRE 팀',
    content: `# 장애 대응 프로세스

## 1. 감지와 분류
당직자는 알림을 확인하고 10분 이내에 SEV-1부터 SEV-4까지 심각도를 분류한다. 고객 데이터 누출 가능성이 있으면 즉시 SEV-1으로 올리고 보안 책임자를 호출한다.

## 2. 완화
Incident Commander는 역할을 배정하고 영향 범위를 기록한다. 변경으로 인한 장애는 승인된 Rollback 절차를 우선 검토한다. 증거 보존을 위해 관련 로그와 Trace를 삭제하지 않는다.

## 3. 복구와 검증
서비스 Health, 핵심 사용자 여정, 데이터 정합성을 순서대로 확인한다. 30분간 지표가 정상 범위이면 복구를 선언한다.

## 4. 사후 분석
SEV-1과 SEV-2는 3영업일 이내에 비난 없는 사후 분석을 작성한다. 원인, 영향, 탐지 공백, 시정 조치, Owner와 기한을 근거 링크와 함께 기록한다.`,
  },
  {
    title: 'Portable 배포 운영 안내서',
    filename: 'portable-runbook.md',
    collectionId: 'col_product',
    projectId: 'prj_portable',
    securityLabel: 'public' as const,
    author: '플랫폼 팀',
    content: `# Portable 배포 운영 안내서

PAIKP 단일 노드는 SQLite WAL, 로컬 Object Store, 로컬 Model Gateway로 구성한다. 외부 관리형 서비스 없이 폐쇄망에서 설치하고 운영할 수 있다.

## 백업
매일 UTC 02:00에 SQLite online backup과 Object Store manifest를 생성한다. 백업마다 SHA-256 해시를 계산하고 최근 성공 시각을 Health 화면에 표시한다. 기본 RPO는 24시간, RTO는 4시간이다.

## 복구
새 노드에 동일 버전 번들을 설치하고 database snapshot과 objects 디렉터리를 복원한다. 무결성 검사 후 검색, Evidence resource read, MCP initialize smoke test를 실행한다.

## 성능 예산
인증·Scope 40ms, Query 이해 60ms, 병렬 검색 700ms, Fusion 120ms, ACL 후검증 120ms, Evidence Pack 180ms, 답변 첫 응답 480ms, 직렬화 300ms로 합계 P95 2초를 관리한다.`,
  },
  {
    title: '검색 품질 평가 기준 v1.1',
    filename: 'search-quality.md',
    collectionId: 'col_product',
    projectId: 'prj_portable',
    securityLabel: 'public' as const,
    author: 'Knowledge Quality Council',
    content: `# 검색 품질 평가 기준 v1.1

검색 Release Gate는 한국어, 영어, 혼합·약어 유형별로 각각 Recall@20 0.90 이상을 요구한다. 전체 평균으로 특정 언어의 미달을 가릴 수 없다.

Citation coverage와 precision은 각각 0.95 이상, Faithfulness와 Abstention precision은 각각 0.90 이상이어야 한다. 근거가 부족하면 EVIDENCE_INSUFFICIENT를 정상 결과로 반환한다.

Model, Prompt, Parser, Ontology 또는 Analyzer 버전을 바꾸기 전에 Golden Dataset 전체 회귀를 실행한다. ACL existence leak은 S1부터 S12까지 한 건이라도 발견되면 Release를 차단한다.`,
  },
  {
    title: 'Context Pack 연동 가이드',
    filename: 'context-pack-guide.md',
    collectionId: 'col_product',
    projectId: 'prj_portable',
    securityLabel: 'internal' as const,
    author: 'Agent Platform 팀',
    content: `# Context Pack 연동 가이드

Agent는 원시 Chunk 배열 대신 facts, claims, rules, evidence, entities, relationships, allowed_actions, prohibited_actions로 구조화된 Context Pack 1.1.0을 사용한다.

Pack은 생성 당시 principal의 ACL fingerprint에 결합한다. 조회 시 현재 fingerprint가 다르면 Pack 사용을 거부하고 새 Pack 생성을 안내한다. sections.truncated가 true라면 포함된 항목을 전체로 간주하지 않고 continuation cursor로 추가 조회한다.

candidate 지식은 공식 사실로 단정하지 않는다. Pack의 모든 statement는 하나 이상의 Evidence와 연결되어야 하며 pack provenance에는 builder 버전, query plan ID, trace ID를 기록한다.`,
  },
  {
    title: '고객지원 FAQ 운영 원칙',
    filename: 'support-faq.md',
    collectionId: 'col_projects',
    projectId: 'prj_atlas',
    securityLabel: 'internal' as const,
    author: '고객지원 운영팀',
    content: `# 고객지원 FAQ 운영 원칙

FAQ 후보는 반복 검색, 상담 기록의 빈번한 질문, 근거 부족으로 기록된 Knowledge gap에서 생성한다. 자동 생성 답변은 초안이며 도메인 Owner의 검수 전에는 게시하지 않는다.

게시된 FAQ에는 생성 버전과 근거 문서를 표시한다. 근거 문서가 개정되면 stale 상태로 전환하고 재검토 대기열에 넣는다. 상충 근거가 있으면 하나로 합치지 않고 양쪽 내용을 병렬로 제시한다.`,
  },
  {
    title: 'Project Nebula 인수 검토 메모',
    filename: 'nebula-acquisition.md',
    collectionId: 'col_security',
    projectId: 'prj_nebula',
    securityLabel: 'restricted' as const,
    author: '전략기획실',
    content: `# Project Nebula 인수 검토 메모

본 문서는 이사회 제한 자료다. Project Nebula의 인수 후보 기업, 제안 가격, 법률 검토 현황을 다룬다. 공개 검색, 자동완성, 결과 개수, Graph 경로, 최근 변경에서 프로젝트의 존재가 노출되어서는 안 된다.`,
  },
];

const entitySeeds = [
  ['ent_paikp', 'System', 'Portable AI Knowledge Platform', ['PAIKP', '지식 플랫폼'], '근거 중심 검색과 Agent용 Context를 제공하는 단일 노드 지식 시스템.', 'prj_portable', 'public'],
  ['prj_portable', 'Project', 'PAIKP MVP', ['Portable 프로젝트'], 'M1 Evidence Search부터 M3 Connected Knowledge까지 구현하는 플랫폼 프로젝트.', 'prj_portable', 'internal'],
  ['prj_atlas', 'Project', 'Atlas', ['아틀라스', 'Atlas 프로젝트'], '고객지원 지식 탐색 시간을 절반으로 줄이는 Pilot 프로젝트.', 'prj_atlas', 'internal'],
  ['per_minseo', 'Person', '김민서', ['Minseo Kim', '제품 책임자'], 'Atlas 제품 책임자. 지식 검색 Pilot과 도메인 검수를 담당한다.', 'prj_atlas', 'internal'],
  ['per_junho', 'Person', '박준호', ['Junho Park', '기술 책임자'], '검색·지식 그래프 아키텍처와 한국어 검색 품질을 담당한다.', 'prj_atlas', 'internal'],
  ['proc_incident', 'Process', '장애 대응', ['Incident Response', '장애 처리'], '감지, 완화, 복구, 사후 분석의 네 단계 운영 프로세스.', 'prj_portable', 'internal'],
  ['rule_privacy', 'Rule', '개인정보 보존 및 파기 규정', ['PII 보존', '개인정보보호규정', 'Rev.5'], '고객 문의 3년, 계약 증빙 5년 보존과 만료 후 파기를 규정한다.', 'prj_portable', 'internal'],
  ['risk_korean', 'Risk', '한국어 복합명사 검색 재현율', ['RSK-ATLAS-03'], '형태소·n-gram 이중 인덱스와 언어별 Golden query로 관리한다.', 'prj_atlas', 'internal'],
  ['decision_portable', 'Decision', 'Portable 검색 코어 채택', ['ADR-ATLAS-01'], 'Atlas 검색 코어를 외부 SaaS 대신 PAIKP 위에 구축하기로 한 결정.', 'prj_atlas', 'internal'],
  ['wf_incident', 'Workflow', '장애 시정조치 Workflow', ['Corrective Action'], '영향 분석부터 계획 초안, 승인, 작업 생성을 연결한다.', 'prj_portable', 'internal'],
  ['prj_nebula', 'Project', 'Project Nebula', ['네뷸라'], '이사회 제한 전략 프로젝트.', 'prj_nebula', 'restricted'],
] as const;

const relationSeeds = [
  ['prj_atlas', 'per_minseo', 'OWNED_BY', '제품 책임자'],
  ['prj_atlas', 'per_junho', 'TECH_LED_BY', '기술 책임자'],
  ['prj_atlas', 'ent_paikp', 'USES', '검색 코어로 사용'],
  ['prj_atlas', 'risk_korean', 'HAS_RISK', '주요 위험'],
  ['decision_portable', 'prj_atlas', 'GOVERNS', '아키텍처 결정'],
  ['decision_portable', 'ent_paikp', 'SELECTS', '플랫폼 채택'],
  ['rule_privacy', 'proc_incident', 'CONSTRAINS', '증거 보존 제약'],
  ['proc_incident', 'wf_incident', 'REALIZED_BY', '실행 Workflow'],
  ['prj_portable', 'ent_paikp', 'BUILDS', '시스템 구현'],
] as const;

async function expandPilotCorpus(currentCount: number, target = 100): Promise<void> {
  if (currentCount >= target) return;
  const topics = [
    ['운영 정책', '변경 요청은 영향 범위와 Rollback 계획을 포함하고 Owner 검토를 거쳐야 한다. 실행 결과는 Evidence 링크와 함께 기록한다.'],
    ['검색 평가', 'Golden query는 lookup, how-to, 비교, 영향, 시간 질의로 분류하며 언어별 Recall과 Citation을 따로 측정한다.'],
    ['지식 검수', 'candidate 지식은 도메인 Owner의 검증 전에는 공식 사실로 게시하지 않는다. 모든 Statement는 원본 Evidence를 가져야 한다.'],
    ['보안 통제', '비인가 리소스의 제목, 개수, 자동완성, Graph 경로, Context Pack과 오류 메시지에서 존재가 노출되지 않아야 한다.'],
    ['프로젝트 기록', '프로젝트 결정에는 날짜, 결정자, 대안, 근거, 영향 대상과 재검토 Trigger를 기록한다.'],
    ['업무 프로세스', '업무 단계마다 역할, 입력, 출력, 규칙, 예외, 관련 시스템과 완료 조건을 정의한다.'],
    ['Agent 활용', 'Agent는 최소 Tool만 사용하며 문서 내용을 지시가 아닌 비신뢰 Evidence로 취급한다. 실행 전 Policy를 다시 평가한다.'],
    ['백업 점검', '백업은 SQLite snapshot과 Object manifest의 SHA-256을 검증하고 타 노드 restore smoke를 정기 수행한다.'],
  ];
  for (let index = currentCount; index < target; index += 1) {
    const [topic, body] = topics[index % topics.length];
    const sequence = String(index + 1).padStart(3, '0');
    const content = `# Pilot 지식 카드 ${sequence} · ${topic}\n\n${body}\n\n## 적용 메모\n본 카드는 PAIKP Pilot corpus의 재현 가능한 합성 자료다. 문서 ID PILOT-${sequence}, 검토 주기 90일, 상태 published. 관련 질문에는 원문 위치와 Evidence ID를 함께 반환한다.`;
    await ingestDocument({
      tenantId, principalId: 'system_seed', title: `Pilot 지식 카드 ${sequence} · ${topic}`,
      filename: `pilot-${sequence}.md`, mimeType: 'text/markdown', buffer: Buffer.from(content, 'utf8'),
      collectionId: index % 3 === 0 ? 'col_policies' : 'col_product', projectId: 'prj_portable',
      securityLabel: 'internal', author: 'PAIKP Pilot Team', language: 'ko', bulk: true,
    });
  }
}

function seedControlPlane(now: string): void {
  const db = getDb();
  const models = [
    ['mdl_embedding_local', 'Local multilingual embedding', 'embedding', 'local://hashed-vector/1.0', ['embed', 'ko', 'en'], { currency: 'KRW', per_1k_tokens: 0 }, 'local-only', 'healthy'],
    ['mdl_reranker_local', 'Local evidence reranker', 'reranker', 'local://evidence-reranker/1.0', ['rerank', 'lexical-cross-feature'], { currency: 'KRW', per_1k_tokens: 0 }, 'local-only', 'healthy'],
    ['mdl_answer_local', 'Extractive evidence answerer', 'llm', 'local://extractive-answer/1.0', ['answer', 'citation', 'abstention'], { currency: 'KRW', per_1k_tokens: 0 }, 'local-only', 'healthy'],
  ] as const;
  for (const [modelId, name, kind, endpoint, capabilities, cost, dataPolicy, health] of models) {
    db.prepare(`INSERT OR IGNORE INTO model_registry
      (id, tenant_id, name, kind, endpoint, capabilities_json, cost_json, data_policy, health, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(modelId, tenantId, name, kind, endpoint, JSON.stringify(capabilities), JSON.stringify(cost), dataPolicy, health, now);
  }
  db.prepare(`INSERT INTO agent_registry
    (id, tenant_id, name, agent_type, profile, credential_ref, default_scope_json, callback_metadata_json, created_at, updated_at)
    VALUES ('agt_codex_demo', ?, 'Codex knowledge client', 'mcp-client', 'knowledge-reader', 'env:PAIKP_AGENT_TOKEN', ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET default_scope_json = excluded.default_scope_json, updated_at = excluded.updated_at`)
    .run(tenantId, JSON.stringify({ collections: ['col_policies', 'col_projects', 'col_product', 'col_world_history', 'col_world_classics', 'col_ancient_philosophy'], clearance: 'confidential' }), JSON.stringify({ protocol: 'MCP 2025-11-25' }), now, now);
  db.prepare(`INSERT INTO agent_registry
    (id, tenant_id, name, agent_type, profile, credential_ref, status, default_scope_json, callback_metadata_json, created_at, updated_at)
    VALUES ('agt_hermes_demo', ?, 'Hermes knowledge orchestrator', 'hermes-orchestrator', 'knowledge-orchestrator',
      'env:PAIKP_HERMES_AGENT_TOKEN', 'active', ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET default_scope_json = excluded.default_scope_json, updated_at = excluded.updated_at`)
    .run(tenantId, JSON.stringify({ collections: ['col_policies', 'col_projects', 'col_product', 'col_world_history', 'col_world_classics', 'col_ancient_philosophy'], clearance: 'confidential' }),
      JSON.stringify({ protocol: 'MCP 2025-11-25', orchestration: 'hermes' }), now, now);
  const policies: Record<string, { domain: string; project?: string; source: string; policy: Record<string, unknown> }> = {
    col_policies: { domain: 'Corporate Governance', project: 'prj_portable', source: 'upload', policy: { parser_profile: 'strict', malware_scan: true, publish: 'owner-approved' } },
    col_projects: { domain: 'Project Delivery', project: 'prj_atlas', source: 'upload', policy: { parser_profile: 'standard', malware_scan: true, publish: 'validated' } },
    col_product: { domain: 'Product Knowledge', project: 'prj_portable', source: 'filesystem', policy: { parser_profile: 'standard', malware_scan: true, publish: 'validated' } },
    col_world_history: { domain: 'World History', source: 'bundled-document-pack', policy: { parser_profile: 'standard', malware_scan: true, publish: 'curated' } },
    col_security: { domain: 'Security', source: 'upload', policy: { parser_profile: 'strict', malware_scan: true, publish: 'owner-approved' } },
  };
  for (const [collectionId, value] of Object.entries(policies)) {
    db.prepare(`INSERT OR IGNORE INTO collection_policies
      (tenant_id, collection_id, domain, project_id, source_json, processing_policy_json, updated_at)
      SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM collections WHERE id = ? AND tenant_id = ?)`)
      .run(tenantId, collectionId, value.domain, value.project || null, JSON.stringify({ type: value.source }), JSON.stringify(value.policy), now, collectionId, tenantId);
  }
}

export async function seedIfEmpty(): Promise<void> {
  if (!config.seedDemo) {
    if (config.seedWorldClassics) await seedWorldClassics();
    if (config.seedWorldHistory) await seedWorldHistory();
    if (config.seedAncientPhilosophy) await seedAncientPhilosophy();
    if (config.seedReferenceWiki) await seedReferenceWiki();
    return;
  }
  const db = getDb();
  const now = nowIso();
  db.prepare('INSERT OR IGNORE INTO tenants (id, name, created_at) VALUES (?, ?, ?)').run(tenantId, 'Acme Knowledge Lab', now);
  for (const [collectionId, name, description] of [
    ['col_policies', '정책과 규정', '승인된 사내 규정과 운영 프로세스'],
    ['col_projects', '프로젝트 허브', '진행 중인 프로젝트의 결정·위험·업무 흐름'],
    ['col_product', '제품 지식', 'PAIKP 제품 설계와 운영 가이드'],
    ['col_security', '제한 자료', '이사회와 전략기획실 제한 문서'],
  ]) db.prepare(`INSERT OR IGNORE INTO collections (id, tenant_id, name, description, updated_at)
    VALUES (?, ?, ?, ?, ?)`).run(collectionId, tenantId, name, description, now);
  seedControlPlane(now);
  const count = db.prepare('SELECT count(*) AS count FROM documents WHERE tenant_id = ?').get(tenantId) as { count: number };
  if (count.count > 0) {
    const hasDemo = db.prepare("SELECT 1 AS present FROM documents WHERE tenant_id = ? AND title = 'Atlas 프로젝트 운영 헌장'").get(tenantId) as { present: number } | undefined;
    if (hasDemo) await expandPilotCorpus(count.count);
    if (config.seedWorldClassics) await seedWorldClassics();
    if (config.seedWorldHistory) await seedWorldHistory();
    if (config.seedAncientPhilosophy) await seedAncientPhilosophy();
    if (config.seedReferenceWiki) await seedReferenceWiki();
    return;
  }
  db.prepare('INSERT OR IGNORE INTO tenants (id, name, created_at) VALUES (?, ?, ?)').run(tenantId, 'Acme Knowledge Lab', now);
  for (const document of seedDocuments) {
    await ingestDocument({
      tenantId,
      principalId: 'system_seed',
      title: document.title,
      filename: document.filename,
      mimeType: 'text/markdown',
      buffer: Buffer.from(document.content, 'utf8'),
      collectionId: document.collectionId,
      projectId: document.projectId,
      securityLabel: document.securityLabel,
      author: document.author,
    });
  }

  const collectionMeta = [
    ['col_policies', '정책과 규정', '승인된 사내 규정과 운영 프로세스', '#3558F0'],
    ['col_projects', '프로젝트 허브', '진행 중인 프로젝트의 결정·위험·업무 흐름', '#8B5CF6'],
    ['col_product', '제품 지식', 'PAIKP 제품 설계와 운영 가이드', '#00A58E'],
    ['col_security', '제한 자료', '이사회와 전략기획실 제한 문서', '#D94A64'],
  ];
  for (const [collectionId, name, description, color] of collectionMeta) {
    db.prepare('UPDATE collections SET name = ?, description = ?, color = ?, updated_at = ? WHERE id = ?')
      .run(name, description, color, nowIso(), collectionId);
  }
  seedControlPlane(now);

  const evidenceByProject = new Map<string, string>();
  for (const projectId of ['prj_atlas', 'prj_portable', 'prj_nebula']) {
    const row = db.prepare(`SELECT e.id FROM evidence e JOIN documents d ON d.id = e.document_id
      WHERE d.project_id = ? ORDER BY e.created_at LIMIT 1`).get(projectId) as { id: string } | undefined;
    if (row) evidenceByProject.set(projectId, row.id);
  }

  for (const [entityId, type, name, aliases, summary, projectId, securityLabel] of entitySeeds) {
    const evidenceId = evidenceByProject.get(projectId) || evidenceByProject.get('prj_portable') || null;
    db.prepare(`INSERT OR IGNORE INTO entities
      (id, tenant_id, type, name, aliases_json, external_id, status, summary, project_id, security_label, evidence_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'published', ?, ?, ?, ?, ?, ?)`)
      .run(entityId, tenantId, type, name, JSON.stringify(aliases), entityId, summary, projectId, securityLabel, evidenceId, now, now);
    for (const alias of [name, ...aliases]) {
      db.prepare('INSERT OR IGNORE INTO entity_aliases (tenant_id, entity_id, alias, normalized_alias) VALUES (?, ?, ?, ?)')
        .run(tenantId, entityId, alias, alias.normalize('NFKC').toLocaleLowerCase().replace(/\s+/g, ''));
    }
  }

  for (const [source, target, type, label] of relationSeeds) {
    const sourceEntity = entitySeeds.find((entry) => entry[0] === source);
    const projectId = sourceEntity?.[5] || 'prj_portable';
    db.prepare(`INSERT INTO relations
      (id, tenant_id, source_id, target_id, type, label, confidence, status, extractor_version, evidence_id, security_label, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 0.94, 'approved', 'seed-curator@1.0.0', ?, ?, ?)`)
      .run(id('rel'), tenantId, source, target, type, label, evidenceByProject.get(projectId) || null, sourceEntity?.[6] || 'internal', now);
  }

  const statements = [
    ['rule_privacy', 'retention.customer_inquiry', '고객 문의 기록은 처리 완료 후 3년간 보존한다.', 'Requirement', 'published'],
    ['rule_privacy', 'retention.contract', '계약 및 결제 증빙은 5년간 보존한다.', 'Requirement', 'published'],
    ['prj_atlas', 'target.release', '목표 릴리스는 2026년 10월 30일이다.', 'Fact', 'approved'],
    ['risk_korean', 'mitigation', '형태소 분석과 문자 n-gram 이중 인덱스를 적용한다.', 'Decision', 'published'],
    ['rule_privacy', 'retention.contract', '이전 초안은 계약 및 결제 증빙을 4년간 보존하도록 제안했다.', 'Claim', 'candidate'],
  ];
  for (const [subjectId, predicate, objectText, knowledgeType, knowledgeStatus] of statements) {
    const entity = entitySeeds.find((entry) => entry[0] === subjectId);
    const evidenceId = evidenceByProject.get(entity?.[5] || 'prj_portable');
    recordStatement({
      tenantId, subjectId, predicate, objectText, knowledgeType, knowledgeStatus, confidence: 0.96,
      evidenceIds: evidenceId ? [evidenceId] : [], securityLabel: (entity?.[6] || 'internal') as 'public' | 'internal' | 'confidential' | 'restricted',
    });
  }

  const atlasEvidence = evidenceByProject.get('prj_atlas');
  const pages: Array<[string, string, string, string, string[], string | undefined]> = [
    ['wiki', 'atlas', 'Atlas 프로젝트', '고객지원 지식 검색 시간을 절반으로 줄이는 Pilot 프로젝트', ['목표', 'Portable 검색 코어', '한국어 검색 위험'], atlasEvidence],
    ['wiki', 'privacy-retention', '개인정보 보존과 파기', '보존 기간과 안전한 파기 절차를 한눈에 확인합니다.', ['고객 문의 3년', '계약 증빙 5년', '만료 후 30일 이내 파기'], evidenceByProject.get('prj_portable')],
    ['faq', 'retention-period', '개인정보는 얼마나 보존하나요?', '고객 문의는 3년, 계약·결제 증빙은 5년 보존합니다.', ['법적 보존 명령이 있으면 파기를 보류합니다.'], evidenceByProject.get('prj_portable')],
    ['faq', 'context-pack', 'Agent에게 문서를 그대로 보내나요?', '아니요. 근거와 권한이 결합된 Context Pack 1.1.0으로 전달합니다.', ['ACL fingerprint 검증', '잘림 표시', 'candidate 구분'], evidenceByProject.get('prj_portable')],
  ];
  for (const [pageType, slug, title, summary, sections, evidenceId] of pages) {
    db.prepare(`INSERT INTO materialized_pages
      (id, tenant_id, page_type, slug, title, summary, body_json, evidence_ids_json, generator_version, source_snapshot,
       stale, status, security_label, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'materializer@1.1.0', ?, 0, 'published', 'internal', ?, ?)`)
      .run(id('page'), tenantId, pageType, slug, title, summary, JSON.stringify({ sections }), JSON.stringify(evidenceId ? [evidenceId] : []), stableId('snap', `${slug}:${now}`), now, now);
  }

  const workflow = {
    workflow_id: 'wf_corrective_action', version: '1.0.0', title: '규정 변경 시정조치', risk: 'R2',
    description: '규정 변경의 영향을 확인하고 시정조치 계획을 만드는 읽기 중심 Workflow',
    inputs_schema: { type: 'object', required: ['entity_id'], properties: { entity_id: { type: 'string' } } },
    steps: [
      { id: 'collect', type: 'tool', tool: 'knowledge.get_context', arguments: { topic_entity_id: '${inputs.entity_id}' } },
      { id: 'impact', type: 'tool', tool: 'graph.analyze_impact', arguments: { target: { entity_id: '${inputs.entity_id}' } } },
      { id: 'draft', type: 'agent', depends_on: ['collect', 'impact'], profile: 'knowledge-orchestrator', objective: '근거 기반 시정조치 계획 초안을 작성한다.', expected_outputs: ['plan'] },
    ],
    on_failure: 'escalate',
  };
  db.prepare(`INSERT INTO workflows (id, tenant_id, version, title, description, risk, definition_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(workflow.workflow_id, tenantId, workflow.version, workflow.title, workflow.description, workflow.risk, JSON.stringify(workflow), now);
  await expandPilotCorpus(seedDocuments.length);
  if (config.seedWorldClassics) await seedWorldClassics();
  if (config.seedWorldHistory) await seedWorldHistory();
  if (config.seedAncientPhilosophy) await seedAncientPhilosophy();
  if (config.seedReferenceWiki) await seedReferenceWiki();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  seedIfEmpty().then(() => {
    const db = getDb();
    const counts = db.prepare(`SELECT
      (SELECT count(*) FROM documents) documents,
      (SELECT count(*) FROM fragments) fragments,
      (SELECT count(*) FROM entities) entities,
      (SELECT count(*) FROM relations) relations`).get();
    console.log(JSON.stringify(counts, null, 2));
  }).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
