import { getDb } from './db.js';
import { id, nowIso, stableId } from './id.js';
import { assertOntologyEntity, assertOntologyRelation, assertOntologyState, type OntologyState } from './ontology.js';

export const WORLD_HISTORY_ONTOLOGY_ID = 'ontology_world_history_v1';
export const WORLD_HISTORY_CURATED_EXTRACTOR_VERSION = 'world-history-curation@1.0.0';

const state: OntologyState = {
  classes: [
    { name: 'HistoricalTopic', label: '역사 주제', aliases: ['세계사 주제', 'historical topic', 'history topic'], description: '세계사 Wiki에서 다루는 사건·제도·문명 등 학습 주제.' },
    { name: 'HistoricalPeriod', label: '역사 시기', aliases: ['역사 시대', '시대 구분', 'historical period', 'chronology'], description: '역사 주제를 설명하는 시간 범위 또는 시대.' },
    { name: 'HistoricalRegion', label: '역사 지역', aliases: ['역사 공간', '세계사 지역', 'historical region', 'historical geography'], description: '역사 주제와 연결된 지리적 범위.' },
    { name: 'HistoricalPerson', label: '역사 인물', aliases: ['역사적 인물', 'historical figure', 'historical person'], description: '역사 자료에서 다루는 인물.' },
    { name: 'HistoricalEvent', label: '역사 사건', aliases: ['역사적 사건', '역사 사건', 'historical event'], description: '근거 자료로 설명되는 역사적 사건과 과정.' },
    { name: 'Civilization', label: '문명', aliases: ['문명권', 'civilisation', 'civilization'], description: '지역과 시대에 걸쳐 형성된 사회·문화적 전통.' },
    { name: 'HistoricalConcept', label: '역사 개념', aliases: ['역사 용어', '역사 제도', 'historical concept'], description: '역사 해석에 사용하는 개념·제도·기술·사상.' },
    { name: 'HistoricalSource', label: '역사 사료', aliases: ['사료', '역사 자료', 'primary source', 'historical source'], description: '역사 서술을 검증하거나 보완하는 기록과 자료.' },
  ],
  properties: [
    { name: 'period', label: '시기', domain: 'HistoricalTopic', range: 'HistoricalPeriod', value_type: 'string', description: '문서에서 정리한 시기 범위.' },
    { name: 'region', label: '공간', domain: 'HistoricalTopic', range: 'HistoricalRegion', value_type: 'string', description: '문서에서 정리한 지역 범위.' },
    { name: 'keywords', label: '주제어', domain: 'HistoricalTopic', value_type: 'string[]', description: '문서 팩의 편집자가 지정한 검색어.' },
  ],
  relation_types: [
    { name: 'DOCUMENTED_BY', label: '문서로 설명됨', aliases: ['documented by', 'described by'], domain: ['HistoricalTopic'], range: ['Document'], description: '역사 주제를 설명하는 근거 문서.' },
    { name: 'LOCATED_IN', label: '지역에 걸침', aliases: ['located in', '공간 범위'], domain: ['HistoricalTopic'], range: ['HistoricalRegion'], description: '편집된 지역 메타데이터에 근거한 주제와 지역의 연결.' },
    { name: 'DURING', label: '시기에 해당', aliases: ['during', 'time period'], domain: ['HistoricalTopic'], range: ['HistoricalPeriod'], description: '편집된 시기 메타데이터에 근거한 주제와 시기의 연결.' },
    { name: 'REFERENCES_TOPIC', label: '관련 주제를 참조', aliases: ['references topic', '연결해서 보기', '관련 주제'], domain: ['HistoricalTopic'], range: ['HistoricalTopic'], description: 'Wiki 본문에 명시된 내부 문서 링크.' },
  ],
  constraints: [],
  tool_aliases: {},
};

export function ensureWorldHistoryOntology(tenantId: string, collectionId: string): void {
  assertOntologyState(state);
  const db = getDb();
  const current = db.prepare('SELECT * FROM ontology_packs WHERE tenant_id = ? AND id = ?')
    .get(tenantId, WORLD_HISTORY_ONTOLOGY_ID) as Record<string, unknown> | undefined;
  if (current) return; // A user-managed baseline pack is never overwritten on restart.

  const timestamp = nowIso();
  const stateJson = JSON.stringify(state);
  db.prepare(`INSERT INTO ontology_packs
    (id, tenant_id, name, description, collection_id, version, status, state_json, created_by, created_at, updated_at)
    VALUES (?, ?, '세계사 온톨로지', '세계사 위키의 역사 주제·시기·지역과 근거 그래프를 관리합니다.', ?, '1.0.0', 'active', ?, 'system:world-history', ?, ?)`)
    .run(WORLD_HISTORY_ONTOLOGY_ID, tenantId, collectionId, stateJson, timestamp, timestamp);
  db.prepare(`INSERT INTO ontology_pack_versions
    (id, tenant_id, package_id, version, compatibility_grade, change_kind, changelog_json, state_json,
     is_current, created_by, created_at)
    VALUES (?, ?, ?, '1.0.0', 'minor', 'baseline', ?, ?, 1, 'system:world-history', ?)`)
    .run(id('opv'), tenantId, WORLD_HISTORY_ONTOLOGY_ID,
      JSON.stringify([{ summary: '세계사 검색·분류와 근거 그래프를 위한 기본 어휘를 등록했습니다.' }]), stateJson, timestamp);
}

function documentMetadata(markdown: string): { period: string; region: string; keywords: string[]; summary: string } {
  const frontmatter = markdown.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/u)?.[1] || '';
  const field = (key: string) => frontmatter.match(new RegExp(`^${key}:\\s*["']?([^\\r\\n"']+)`, 'mu'))?.[1]?.trim() || '';
  const keywordLine = markdown.match(/^\s*[-*]\s+\*\*주제어\*\*:\s*(.+)$/mu)?.[1] || '';
  const historySection = markdown.match(/^##\s+역사적 맥락\s*\r?\n([\s\S]*?)(?=\r?\n##\s|$)/mu)?.[1] || '';
  const summary = historySection.replace(/\s+/gu, ' ').trim().slice(0, 1000);
  return {
    period: field('period'), region: field('region'),
    keywords: [...new Set(keywordLine.split(/[·,、]/u).map((value) => value.replaceAll('**', '').trim()).filter(Boolean))],
    summary,
  };
}

function upsertCuratedEntity(input: {
  tenantId: string; type: string; key: string; name: string; aliases: string[];
  summary: string; evidenceId: string; packageId: string;
}): string {
  const db = getDb();
  const entityId = stableId('ent', `${input.tenantId}:world-history:${input.type}:${input.key}`);
  assertOntologyEntity(input.tenantId, { type: input.type, name: input.name, aliases: input.aliases }, input.packageId);
  const timestamp = nowIso();
  db.prepare(`INSERT INTO entities
    (id, tenant_id, type, name, aliases_json, external_id, status, summary, project_id, security_label, evidence_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'published', ?, NULL, 'public', ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET name = excluded.name, aliases_json = excluded.aliases_json,
      external_id = excluded.external_id, status = 'published', summary = excluded.summary,
      security_label = 'public', evidence_id = excluded.evidence_id, updated_at = excluded.updated_at`)
    .run(entityId, input.tenantId, input.type, input.name, JSON.stringify(input.aliases),
      `world-history:${input.type}:${input.key}`, input.summary, input.evidenceId, timestamp, timestamp);
  db.prepare('DELETE FROM entity_aliases WHERE tenant_id = ? AND entity_id = ?').run(input.tenantId, entityId);
  for (const alias of new Set([input.name, ...input.aliases])) {
    db.prepare('INSERT OR IGNORE INTO entity_aliases (tenant_id, entity_id, alias, normalized_alias) VALUES (?, ?, ?, ?)')
      .run(input.tenantId, entityId, alias, alias.normalize('NFKC').toLocaleLowerCase().replace(/\s+/gu, ''));
  }
  return entityId;
}

function addCuratedRelation(input: {
  tenantId: string; packageId: string; sourceId: string; targetId: string; type: string; label: string; evidenceId: string;
}): string {
  assertOntologyRelation(input.tenantId, { source_id: input.sourceId, target_id: input.targetId, type: input.type }, input.packageId);
  const relationId = stableId('rel', `${input.tenantId}:world-history:${input.type}:${input.sourceId}:${input.targetId}:${input.evidenceId}`);
  getDb().prepare(`INSERT INTO relations
    (id, tenant_id, source_id, target_id, type, label, confidence, status, extractor_version, evidence_id, security_label, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, 'approved', ?, ?, 'public', ?)
    ON CONFLICT(id) DO UPDATE SET label = excluded.label, confidence = excluded.confidence, status = 'approved',
      evidence_id = excluded.evidence_id, security_label = 'public', superseded = 0,
      superseded_at = NULL, superseded_by = NULL, valid_to = NULL`)
    .run(relationId, input.tenantId, input.sourceId, input.targetId, input.type, input.label,
      WORLD_HISTORY_CURATED_EXTRACTOR_VERSION, input.evidenceId, nowIso());
  return relationId;
}

function retireMissingCuratedRelations(tenantId: string, relationTypes: string[], expectedIds: Set<string>, sourceIds?: string[]): void {
  if (!relationTypes.length) return;
  const typePlaceholders = relationTypes.map(() => '?').join(',');
  const sourceClause = sourceIds?.length ? `AND source_id IN (${sourceIds.map(() => '?').join(',')})` : '';
  const keepClause = expectedIds.size ? `AND id NOT IN (${[...expectedIds].map(() => '?').join(',')})` : '';
  getDb().prepare(`UPDATE relations SET status = 'deprecated', superseded = 1,
      superseded_at = COALESCE(superseded_at, ?), valid_to = COALESCE(valid_to, ?)
    WHERE tenant_id = ? AND extractor_version = ?
      AND type IN (${typePlaceholders}) ${sourceClause} ${keepClause}`)
    .run(nowIso(), nowIso(), tenantId, WORLD_HISTORY_CURATED_EXTRACTOR_VERSION,
      ...relationTypes, ...(sourceIds || []), ...expectedIds);
}

export function seedWorldHistoryTopic(input: {
  tenantId: string; collectionId: string; topicKey: string; title: string; markdown: string; documentId: string; evidenceId: string;
}): void {
  const metadata = documentMetadata(input.markdown);
  const topicId = upsertCuratedEntity({ tenantId: input.tenantId,
    type: 'HistoricalTopic', key: input.topicKey, name: input.title, aliases: metadata.keywords,
    summary: metadata.summary, evidenceId: input.evidenceId, packageId: WORLD_HISTORY_ONTOLOGY_ID });
  const expectedRelationIds = new Set<string>();
  const document = getDb().prepare("SELECT id FROM entities WHERE tenant_id = ? AND type = 'Document' AND external_id = ?")
    .get(input.tenantId, input.documentId) as { id: string } | undefined;
  if (!document) throw new Error(`세계사 주제의 문서 그래프 노드가 없습니다: ${input.topicKey}`);
  expectedRelationIds.add(addCuratedRelation({ tenantId: input.tenantId, packageId: WORLD_HISTORY_ONTOLOGY_ID,
    sourceId: topicId, targetId: document.id, type: 'DOCUMENTED_BY', label: '근거 문서', evidenceId: input.evidenceId }));

  if (metadata.region) {
    const regionId = upsertCuratedEntity({ tenantId: input.tenantId,
      type: 'HistoricalRegion', key: metadata.region, name: metadata.region, aliases: [],
      summary: '세계사 문서팩의 편집 메타데이터에서 연결한 지리적 범위.', evidenceId: input.evidenceId,
      packageId: WORLD_HISTORY_ONTOLOGY_ID });
    expectedRelationIds.add(addCuratedRelation({ tenantId: input.tenantId, packageId: WORLD_HISTORY_ONTOLOGY_ID,
      sourceId: topicId, targetId: regionId, type: 'LOCATED_IN', label: '지역 범위', evidenceId: input.evidenceId }));
  }
  if (metadata.period) {
    const periodId = upsertCuratedEntity({ tenantId: input.tenantId,
      type: 'HistoricalPeriod', key: metadata.period, name: metadata.period, aliases: [],
      summary: '세계사 문서팩의 편집 메타데이터에서 연결한 시간 범위.', evidenceId: input.evidenceId,
      packageId: WORLD_HISTORY_ONTOLOGY_ID });
    expectedRelationIds.add(addCuratedRelation({ tenantId: input.tenantId, packageId: WORLD_HISTORY_ONTOLOGY_ID,
      sourceId: topicId, targetId: periodId, type: 'DURING', label: '시기 범위', evidenceId: input.evidenceId }));
  }
  retireMissingCuratedRelations(input.tenantId, ['DOCUMENTED_BY', 'LOCATED_IN', 'DURING'], expectedRelationIds, [topicId]);
}

/** Mirrors explicit Wiki document links onto topic nodes so graph clients can navigate domain knowledge. */
export function connectWorldHistoryTopics(tenantId: string, topicKeysByDocumentId: Map<string, string>): void {
  const documentIds = [...topicKeysByDocumentId.keys()];
  if (!documentIds.length) return;
  const placeholders = documentIds.map(() => '?').join(',');
  const rows = getDb().prepare(`SELECT r.source_id, r.target_id, r.evidence_id, s.external_id AS source_document,
      t.external_id AS target_document
    FROM relations r JOIN entities s ON s.tenant_id = r.tenant_id AND s.id = r.source_id AND s.type = 'Document'
    JOIN entities t ON t.tenant_id = r.tenant_id AND t.id = r.target_id AND t.type = 'Document'
    JOIN evidence ev ON ev.tenant_id = r.tenant_id AND ev.id = r.evidence_id AND ev.document_id = s.external_id
    JOIN fragments f ON f.tenant_id = ev.tenant_id AND f.id = ev.fragment_id
    JOIN documents d ON d.tenant_id = f.tenant_id AND d.id = f.document_id
    JOIN document_versions dv ON dv.tenant_id = d.tenant_id AND dv.id = f.version_id
      AND dv.document_id = d.id AND dv.version = d.current_version
    WHERE r.tenant_id = ? AND r.type = 'REFERENCES' AND r.status IN ('approved','published','validated')
      AND s.external_id IN (${placeholders}) AND t.external_id IN (${placeholders})
      AND instr(f.content, 'pkp://document/' || t.external_id) > 0`)
    .all(tenantId, ...documentIds, ...documentIds) as Array<{ source_id: string; target_id: string; evidence_id: string; source_document: string; target_document: string }>;
  const expectedRelationIds = new Set<string>();
  for (const row of rows) {
    const sourceKey = topicKeysByDocumentId.get(row.source_document);
    const targetKey = topicKeysByDocumentId.get(row.target_document);
    if (!sourceKey || !targetKey) continue;
    const source = getDb().prepare("SELECT id FROM entities WHERE tenant_id = ? AND type = 'HistoricalTopic' AND external_id = ?")
      .get(tenantId, `world-history:HistoricalTopic:${sourceKey}`) as { id: string } | undefined;
    const target = getDb().prepare("SELECT id FROM entities WHERE tenant_id = ? AND type = 'HistoricalTopic' AND external_id = ?")
      .get(tenantId, `world-history:HistoricalTopic:${targetKey}`) as { id: string } | undefined;
    if (!source || !target || !row.evidence_id) continue;
    expectedRelationIds.add(addCuratedRelation({ tenantId, packageId: WORLD_HISTORY_ONTOLOGY_ID,
      sourceId: source.id, targetId: target.id, type: 'REFERENCES_TOPIC', label: 'Wiki 내부 주제 링크', evidenceId: row.evidence_id }));
  }
  const topicIds = getDb().prepare("SELECT id FROM entities WHERE tenant_id = ? AND type = 'HistoricalTopic' AND external_id LIKE 'world-history:HistoricalTopic:%'")
    .all(tenantId).map((row) => String((row as { id: string }).id));
  retireMissingCuratedRelations(tenantId, ['REFERENCES_TOPIC'], expectedRelationIds, topicIds);
}
