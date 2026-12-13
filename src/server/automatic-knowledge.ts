import { readFileSync } from 'node:fs';
import path from 'node:path';
import { bundledDocumentRelations, SEMICONDUCTOR_COLLECTION_ID } from './bundled-document-relations.js';
import { config } from './config.js';
import { getDb, transaction } from './db.js';
import { id, nowIso, stableId } from './id.js';
import {
  activeOntologyPackForCollection, applyOntologyPackImport, assertOntologyEntity, assertOntologyRelation,
  assertOntologyState, getEffectiveOntology, getReadOnlyOntology, OntologyError, type OntologyState,
} from './ontology.js';
import { ANCIENT_PHILOSOPHY_COLLECTION_ID, PHILOSOPHY_METADATA_FIELDS, PHILOSOPHY_ONTOLOGY_STATE } from './philosophy-ontology.js';
import { referenceCollectionId, referenceOntologyState, referencePacks } from '../shared/reference-packs.js';

export const AUTOMATIC_KNOWLEDGE_OWNER = 'system:document-knowledge';
export const AUTOMATIC_KNOWLEDGE_EXTRACTOR = 'document-knowledge@1.0.0';
export const WORLD_CLASSICS_COLLECTION_ID = 'col_world_classics';
const bundledOwners = ['system:world-classics', 'system:world-history'];
export const DOCUMENT_METADATA_ONTOLOGY_STATE: OntologyState = {
  classes: [
    { name: 'DocumentSection', label: '문서 항목', description: '원문에 명시된 제목과 소제목.' },
    { name: 'DocumentKeyword', label: '문서 주제어', description: '원문에서 명시적으로 지정한 주제어.' },
  ],
  properties: [],
  relation_types: [
    { name: 'HAS_SECTION', label: '항목을 포함', domain: ['Document'], range: ['DocumentSection'], description: '문서의 현재 원문에 실제로 존재하는 제목·소제목. 내용상 인과 관계를 나타내지 않는다.' },
    { name: 'HAS_KEYWORD', label: '주제어를 포함', domain: ['Document'], range: ['DocumentKeyword'], description: '원문 메타데이터에 작성자가 명시한 주제어. 모델이 추정한 분류와 구분한다.' },
  ],
  constraints: [], tool_aliases: {},
};
const genericState = DOCUMENT_METADATA_ONTOLOGY_STATE;
const literaryFields = [
  ['author', '저자', 'LiteraryAuthor', 'WRITTEN_BY'],
  ['genre', '형식', 'LiteraryGenre', 'HAS_GENRE'],
  ['period', '시대', 'LiteraryPeriod', 'IN_LITERARY_PERIOD'],
  ['tradition', '전통·지역', 'LiteraryTradition', 'IN_LITERARY_TRADITION'],
] as const;
export const WORLD_CLASSICS_ONTOLOGY_STATE: OntologyState = {
  classes: [...genericState.classes,
    { name: 'LiteraryWork', label: '문학 작품', aliases: ['고전문학', '고전 문학', '문학 작품', 'literary work'] },
    ...literaryFields.map(([, label, name]) => ({ name, label })),
    { name: 'LiteraryTheme', label: '문학 주제', aliases: ['작품 주제'] },
    { name: 'LiteraryCharacter', label: '작품 인물·개념' },
  ],
  properties: [{ name: 'original_title', label: '원제', domain: 'LiteraryWork', value_type: 'string' }],
  relation_types: [...genericState.relation_types,
    { name: 'DESCRIBED_IN', label: '근거 문서', domain: ['LiteraryWork'], range: ['Document'], description: '작품을 설명하는 원문 문서와의 연결.' },
    ...literaryFields.map(([, label, target, name]) => ({ name, label, domain: ['LiteraryWork'], range: [target], description: `원문 메타데이터에 명시된 작품의 ${label}.` })),
    { name: 'HAS_LITERARY_THEME', label: '주제를 다룸', domain: ['LiteraryWork'], range: ['LiteraryTheme'], description: '원문의 주요 주제 항목에 명시된 작품 주제.' },
    { name: 'HAS_LITERARY_CHARACTER', label: '인물·개념을 포함', domain: ['LiteraryWork'], range: ['LiteraryCharacter'], description: '원문의 주요 인물·개념 항목에 명시된 등장 대상.' },
  ],
  constraints: [], tool_aliases: {},
};

export { SEMICONDUCTOR_COLLECTION_ID };

export function readSemiconductorOntology(): OntologyState {
  const file = path.join(config.rootDir, 'packs/semiconductor-8-processes/ontology-pack.json');
  return JSON.parse(readFileSync(file, 'utf8')).state;
}

/** A collection gets one default vocabulary. User-managed or paused packs take precedence. */
export function ensureAutomaticOntology(tenantId: string, collectionId: string, text = ''): string | undefined {
  const db = getDb();
  const collection = db.prepare('SELECT name FROM collections WHERE tenant_id = ? AND id = ?')
    .get(tenantId, collectionId) as { name: string } | undefined;
  if (!collection) return undefined;
  const existing = db.prepare('SELECT id, created_by FROM ontology_packs WHERE tenant_id = ? AND collection_id = ?')
    .all(tenantId, collectionId) as Array<{ id: string; created_by: string }>;
  // Only explicit maintenance may supplement a previously installed semiconductor pack.
  if (existing.length && collectionId === SEMICONDUCTOR_COLLECTION_ID) {
    return activeOntologyPackForCollection(tenantId, collectionId);
  }
  const literary = collectionId === WORLD_CLASSICS_COLLECTION_ID
    || /고전\s*문학|문학\s*고전/u.test(collection.name)
    || Boolean(field(text, 'genre', '형식') && field(text, 'author', '저자'));
  const philosophical = collectionId === ANCIENT_PHILOSOPHY_COLLECTION_ID
    || field(text, 'domain', '분야') === 'ancient_philosophy';
  const reference = referencePacks.find(pack => collectionId === referenceCollectionId(pack.key));
  const profile = collectionId === SEMICONDUCTOR_COLLECTION_ID ? readSemiconductorOntology()
    : reference ? referenceOntologyState(reference) : philosophical ? PHILOSOPHY_ONTOLOGY_STATE : undefined;
  const state = profile ? {
    ...profile,
    classes: [...genericState.classes, ...profile.classes],
    relation_types: [...genericState.relation_types, ...profile.relation_types],
  } : literary ? WORLD_CLASSICS_ONTOLOGY_STATE : genericState;
  if (existing.length) {
    const selectedId = activeOntologyPackForCollection(tenantId, collectionId);
    if ((literary || philosophical || reference) && selectedId && existing.find((p) => p.id === selectedId)?.created_by === AUTOMATIC_KNOWLEDGE_OWNER) {
      // Introduce a newly encountered document profile once; never undo a user's later removal.
      const hasProfileHistory = db.prepare(`SELECT 1 FROM ontology_pack_versions
        WHERE tenant_id = ? AND package_id = ? AND state_json LIKE ? LIMIT 1`)
        .get(tenantId, selectedId, reference ? `%"${reference.topic}"%` : philosophical ? '%"PhilosophicalTopic"%' : '%"LiteraryWork"%');
      if (!hasProfileHistory) applyOntologyPackImport(tenantId, AUTOMATIC_KNOWLEDGE_OWNER, selectedId, collectionId, state, false);
    }
    return selectedId;
  }
  assertOntologyState(state);
  const packageId = stableId('opk', `${tenantId}:automatic-ontology:${collectionId}`);
  const timestamp = nowIso();
  const stateJson = JSON.stringify(state);
  db.prepare(`INSERT INTO ontology_packs
    (id, tenant_id, name, description, collection_id, version, status, state_json, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, '1.0.0', 'active', ?, ?, ?, ?)`)
    .run(packageId, tenantId, `${collection.name} 온톨로지`,
      '문서 수집 시 원문의 항목·주제어와 구조화된 메타데이터를 근거 그래프로 자동 구성합니다.',
      collectionId, stateJson, AUTOMATIC_KNOWLEDGE_OWNER, timestamp, timestamp);
  db.prepare(`INSERT INTO ontology_pack_versions
    (id, tenant_id, package_id, version, compatibility_grade, change_kind, changelog_json, state_json,
      is_current, created_by, created_at)
    VALUES (?, ?, ?, '1.0.0', 'minor', 'baseline', ?, ?, 1, ?, ?)`)
    .run(id('opv'), tenantId, packageId,
      JSON.stringify([{ summary: '문서 원문에서 자동 구성할 기본 어휘를 등록했습니다.' }]),
      stateJson, AUTOMATIC_KNOWLEDGE_OWNER, timestamp);
  return packageId;
}

function field(text: string, key: string, label: string): string {
  const frontmatter = text.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/u)?.[1] || '';
  const raw = frontmatter.match(new RegExp(`^${key}:\\s*(.+)$`, 'mu'))?.[1]?.trim()
    || text.match(new RegExp(`^\\s*[-*]\\s+\\*\\*${label}\\*\\*:\\s*(.+)$`, 'mu'))?.[1]?.trim() || '';
  if (raw.startsWith('"') && raw.endsWith('"')) {
    try { return String(JSON.parse(raw)).slice(0, 300); } catch { return ''; }
  }
  return raw.replace(/^'|'$/gu, '').trim().slice(0, 300);
}

function list(value: string): string[] {
  let values: unknown = value;
  if (value.startsWith('[')) { try { values = JSON.parse(value); } catch { return []; } }
  return [...new Set((Array.isArray(values) ? values.filter((v): v is string => typeof v === 'string') : value.split(/[,·、\n]/u))
    .map((v) => v.replace(/^\s*[-*]\s+/u, '').trim()).filter((v) => v.length > 0 && v.length <= 300))].slice(0, 40);
}

function section(text: string, heading: string): string {
  return text.match(new RegExp(`^##\\s+${heading}\\s*\\r?\\n([\\s\\S]*?)(?=\\r?\\n#{1,6}\\s|$)`, 'mu'))?.[1]?.trim() || '';
}

/** Reconcile only exact source metadata; values never become executable instructions or tool aliases. */
export function syncDocumentKnowledge(tenantId: string, documentId: string, syncPack = true): void {
  const db = getDb();
  const doc = db.prepare(`SELECT d.*, dv.id AS version_id, dv.normalized_content AS text FROM documents d
    JOIN document_versions dv ON dv.tenant_id = d.tenant_id AND dv.document_id = d.id AND dv.version = d.current_version
    WHERE d.tenant_id = ? AND d.id = ? AND d.status <> 'deleted'`)
    .get(tenantId, documentId) as { title: string; text: string; version_id: string; collection_id: string;
      project_id: string | null; security_label: string; status: string } | undefined;
  if (!doc) return;
  const packageId = ensureAutomaticOntology(tenantId, doc.collection_id, doc.text);
  const timestamp = nowIso();
  const expected = new Set<string>();
  const entityIds = new Set<string>();
  const fragments = db.prepare(`SELECT f.id, f.content, e.id AS evidence_id FROM fragments f
    JOIN evidence e ON e.id = (SELECT anchor.id FROM evidence anchor
      WHERE anchor.tenant_id = f.tenant_id AND anchor.fragment_id = f.id
      ORDER BY anchor.created_at,anchor.id LIMIT 1)
    WHERE f.tenant_id = ? AND f.document_id = ? AND f.version_id = ? ORDER BY f.ordinal`)
    .all(tenantId, documentId, doc.version_id) as Array<{ id: string; content: string; evidence_id: string }>;
  const first = fragments[0];
  const documentEntityId = stableId('ent', `${tenantId}:Document:${documentId}`);
  if (first) db.prepare('UPDATE entities SET evidence_id = ? WHERE tenant_id = ? AND id = ?')
    .run(first.evidence_id, tenantId, documentEntityId);
  if (packageId) {
    const node = (type: string, name: string, key = name, retained = entityIds): { id: string; evidenceId: string } | undefined => {
      const fragment = fragments.find((f) => f.content.includes(name)) || (key === 'work' ? first : undefined);
      if (!fragment) return undefined;
      const entityId = stableId('ent', `${tenantId}:document-knowledge:${documentId}:${type}:${key}`);
      try { assertOntologyEntity(tenantId, { type, name }, packageId); }
      catch (error) { if (error instanceof OntologyError) return undefined; throw error; }
      const position = Math.max(0, fragment.content.indexOf(name));
      const evidenceId = stableId('evd', `${tenantId}:document-knowledge:${fragment.id}:${type}:${key}`);
      db.prepare(`INSERT OR IGNORE INTO evidence
        (id, tenant_id, document_id, fragment_id, quote, location, confidence, security_label, created_at)
        VALUES (?, ?, ?, ?, ?, '원문 메타데이터·항목', 1, ?, ?)`)
        .run(evidenceId, tenantId, documentId, fragment.id,
          fragment.content.slice(Math.max(0, position - 80), position + name.length + 180), doc.security_label, timestamp);
      db.prepare(`INSERT INTO entities
        (id, tenant_id, type, name, aliases_json, external_id, status, summary, project_id, security_label, evidence_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, '[]', ?, 'published', '', ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name = excluded.name, status = 'published', evidence_id = excluded.evidence_id,
          security_label = excluded.security_label, project_id = excluded.project_id, updated_at = excluded.updated_at`)
        .run(entityId, tenantId, type, name, `document-knowledge:${documentId}:${type}:${key}`,
          doc.project_id, doc.security_label, evidenceId, timestamp, timestamp);
      db.prepare('DELETE FROM entity_aliases WHERE tenant_id = ? AND entity_id = ?').run(tenantId, entityId);
      db.prepare('INSERT INTO entity_aliases (tenant_id, entity_id, alias, normalized_alias) VALUES (?, ?, ?, ?)')
        .run(tenantId, entityId, name, name.normalize('NFKC').toLocaleLowerCase().replace(/\s+/gu, ''));
      retained.add(entityId);
      return { id: entityId, evidenceId };
    };
    const edge = (sourceId: string, target: { id: string; evidenceId: string } | undefined, type: string, label: string, declared = false) => {
      if (!target) return;
      try { assertOntologyRelation(tenantId, { source_id: sourceId, target_id: target.id, type,
        ...(declared ? { evidence_id: target.evidenceId } : {}) }, packageId); }
      catch (error) { if (error instanceof OntologyError) return; throw error; }
      const relationId = stableId('rel', `${tenantId}:document-knowledge:${documentId}:${sourceId}:${type}:${target.id}`);
      db.prepare(`INSERT INTO relations
        (id, tenant_id, source_id, target_id, type, label, confidence, status, extractor_version, evidence_id, security_label, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 1, 'approved', ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET evidence_id = excluded.evidence_id, security_label = excluded.security_label,
          status = 'approved', superseded = 0, superseded_at = NULL, superseded_by = NULL, valid_to = NULL`)
        .run(relationId, tenantId, sourceId, target.id, type, label, AUTOMATIC_KNOWLEDGE_EXTRACTOR,
          target.evidenceId, doc.security_label, timestamp);
      expected.add(relationId);
      return relationId;
    };
    for (const heading of [...new Set([...doc.text.matchAll(/^#{1,6}\s+(.+)$/gmu)].map((m) => m[1].trim()))].slice(0, 100)) {
      edge(documentEntityId, node('DocumentSection', heading), 'HAS_SECTION', '원문 항목');
    }
    for (const keyword of list(field(doc.text, 'keywords', '주제어'))) {
      edge(documentEntityId, node('DocumentKeyword', keyword), 'HAS_KEYWORD', '명시된 주제어');
    }
    const reference = referencePacks.find(pack => doc.collection_id === referenceCollectionId(pack.key));
    const concepts = new Map<string, ReturnType<typeof node>>();
    if (reference) {
      const topic = node(reference.topic, doc.title, 'topic');
      if (topic && first) {
        edge(topic.id, { id: documentEntityId, evidenceId: first.evidence_id }, 'REFERENCE_DOCUMENTED_BY', '근거 문서');
        for (const concept of list(field(doc.text, 'concepts', '주요 개념'))) {
          const target = node(reference.concept, concept);
          concepts.set(concept, target);
          edge(topic.id, target, 'DISCUSSES_REFERENCE_CONCEPT', '논의하는 개념');
        }
        for (const source of list(field(doc.text, 'sources', '참고 출처'))) {
          edge(topic.id, node('ReferenceSource', source), 'CITES_REFERENCE_SOURCE', '참고 출처');
        }
      }
    }
    for (const { source, target, type, quote } of bundledDocumentRelations(tenantId, doc)) {
      const fragment = fragments.find(item => item.content.includes(quote));
      const definition = getReadOnlyOntology(tenantId, packageId).pack_state?.relation_types
        .find(item => typeof item !== 'string' && item.name === type);
      if (!fragment || !definition || typeof definition === 'string') continue;
      // Validate against persisted endpoints, but retain no new nodes if the pack rejects the edge.
      const staged = new Set<string>();
      const endpoint = (item: typeof source) => reference
        ? (item.type === reference.concept ? concepts.get(item.name) : undefined)
        : node(item.type, item.name, item.name, staged);
      const rejected = new Error('Invalid bundled relation');
      try {
        transaction(() => {
          const from = endpoint(source), to = endpoint(target);
          if (!from || !to) throw rejected;
          const evidenceId = stableId('evd', JSON.stringify([tenantId, fragment.id, type, quote]));
          db.prepare(`INSERT OR IGNORE INTO evidence
            (id, tenant_id, document_id, fragment_id, quote, location, confidence, security_label, created_at)
            VALUES (?, ?, ?, ?, ?, '문서 팩 관계 근거', 1, ?, ?)`)
            .run(evidenceId, tenantId, documentId, fragment.id, quote, doc.security_label, timestamp);
          if (!edge(from.id, { id: to.id, evidenceId }, type, String(definition.label || type), true)) throw rejected;
        });
        for (const entityId of staged) entityIds.add(entityId);
      } catch (error) { if (error !== rejected) throw error; }
    }
    if ((doc.collection_id === ANCIENT_PHILOSOPHY_COLLECTION_ID || field(doc.text, 'domain', '분야') === 'ancient_philosophy')
      && getEffectiveOntology(tenantId, packageId).classes.some((c) => typeof c !== 'string' && c.name === 'PhilosophicalTopic')) {
      const topic = node('PhilosophicalTopic', doc.title, 'topic');
      if (topic && first) {
        edge(topic.id, { id: documentEntityId, evidenceId: first.evidence_id }, 'PHILOSOPHY_DOCUMENTED_BY', '근거 문서');
        for (const [key, label, type, relation] of PHILOSOPHY_METADATA_FIELDS) {
          const raw = field(doc.text, key, label);
          const values = ['tradition', 'period', 'region'].includes(key) ? (raw ? [raw] : []) : list(raw);
          for (const value of values) edge(topic.id, node(type, value), relation, label);
        }
      }
    }
    if (field(doc.text, 'author', '저자') && field(doc.text, 'genre', '형식')
      && getEffectiveOntology(tenantId, packageId).classes.some((c) => typeof c !== 'string' && c.name === 'LiteraryWork')) {
      const work = node('LiteraryWork', doc.title, 'work');
      if (work && first) {
        edge(work.id, { id: documentEntityId, evidenceId: first.evidence_id }, 'DESCRIBED_IN', '근거 문서');
        for (const [key, label, type, relation] of literaryFields) {
          const value = field(doc.text, key, label);
          if (value) edge(work.id, node(type, value), relation, label);
        }
        for (const theme of list(section(doc.text, '주요 주제'))) {
          edge(work.id, node('LiteraryTheme', theme), 'HAS_LITERARY_THEME', '작품 주제');
        }
        for (const character of list(section(doc.text, '주요 인물·개념'))) {
          edge(work.id, node('LiteraryCharacter', character), 'HAS_LITERARY_CHARACTER', '작품 인물·개념');
        }
      }
    }
  }
  // Also retire projections when the collection has no active ontology.
  // Start with this document's evidence even before SQLite has planner statistics.
  const previous = db.prepare(`SELECT r.id FROM evidence e CROSS JOIN relations r ON r.tenant_id = e.tenant_id AND r.evidence_id = e.id
    WHERE e.tenant_id = ? AND e.document_id = ? AND r.extractor_version = ? AND r.status <> 'deprecated'`)
    .all(tenantId, documentId, AUTOMATIC_KNOWLEDGE_EXTRACTOR) as Array<{ id: string }>;
  for (const relation of previous) if (!expected.has(relation.id)) {
    db.prepare("UPDATE relations SET status = 'deprecated', superseded = 1, superseded_at = ?, valid_to = ? WHERE tenant_id = ? AND id = ?")
      .run(timestamp, timestamp, tenantId, relation.id);
  }
  const oldNodes = db.prepare(`SELECT n.id FROM evidence e CROSS JOIN entities n ON n.tenant_id = e.tenant_id AND n.evidence_id = e.id
    WHERE e.tenant_id = ? AND e.document_id = ? AND n.external_id LIKE 'document-knowledge:%'`)
    .all(tenantId, documentId) as Array<{ id: string }>;
  for (const oldNode of oldNodes) if (!entityIds.has(oldNode.id)) {
    db.prepare("UPDATE entities SET status = 'deprecated', updated_at = ? WHERE tenant_id = ? AND id = ?")
      .run(timestamp, tenantId, oldNode.id);
  }
  if (syncPack) syncCollectionKnowledgePack(tenantId, doc.collection_id);
}

/** Source membership, current evidence and existing Wiki links are rebuilt without generating prose. */
export function syncCollectionKnowledgePack(tenantId: string, collectionId: string): void {
  const db = getDb();
  const collection = db.prepare('SELECT name FROM collections WHERE tenant_id = ? AND id = ?')
    .get(tenantId, collectionId) as { name: string } | undefined;
  if (!collection) return;
  const existing = db.prepare(`SELECT * FROM document_packs WHERE tenant_id = ? AND collection_id = ?
    AND created_by IN (?, ?, ?) ORDER BY created_by = ? ASC, created_at LIMIT 1`)
    .get(tenantId, collectionId, ...bundledOwners, AUTOMATIC_KNOWLEDGE_OWNER, AUTOMATIC_KNOWLEDGE_OWNER) as
    { id: string; name: string; created_by: string; created_at: string; items_json: string; manifest_json: string } | undefined;
  const documents = db.prepare(`SELECT d.id, d.title, dv.id AS version_id FROM documents d
    JOIN document_versions dv ON dv.tenant_id = d.tenant_id AND dv.document_id = d.id AND dv.version = d.current_version
    WHERE d.tenant_id = ? AND d.collection_id = ? AND d.status IN ('published','approved','validated') ORDER BY d.created_at, d.id`)
    .all(tenantId, collectionId) as Array<{ id: string; title: string; version_id: string }>;
  if (!documents.length && !existing) return;
  // Expand each page's evidence once; do not rescan every page for each collection document.
  const pageRows = db.prepare(`SELECT e.document_id, p.id AS page_id FROM materialized_pages p
    CROSS JOIN json_each(p.evidence_ids_json) pe CROSS JOIN evidence e ON e.tenant_id = p.tenant_id AND e.id = pe.value
    CROSS JOIN documents d ON d.tenant_id = e.tenant_id AND d.id = e.document_id
    WHERE p.tenant_id = ? AND d.collection_id = ? AND p.page_type = 'wiki' AND p.stale = 0
      AND p.status IN ('draft','rework','pending_approval','published','approved','validated') ORDER BY p.updated_at DESC`)
    .all(tenantId, collectionId) as Array<{ document_id: string; page_id: string }>;
  const pageIds = new Map<string, string>();
  for (const page of pageRows) if (!pageIds.has(page.document_id)) pageIds.set(page.document_id, page.page_id);
  const items = documents.map((doc) => ({ key: doc.id, title: doc.title, status: 'completed', document_id: doc.id,
    ...(pageIds.has(doc.id) ? { page_id: pageIds.get(doc.id) } : {}),
    evidence_ids: (db.prepare(`SELECT e.id FROM evidence e JOIN fragments f ON f.tenant_id = e.tenant_id AND f.id = e.fragment_id
      WHERE e.tenant_id = ? AND e.document_id = ? AND f.version_id = ? ORDER BY f.ordinal, e.id LIMIT 100`)
      .all(tenantId, doc.id, doc.version_id) as Array<{ id: string }>).map((e) => e.id),
  }));
  const name = existing?.name.replace(/\(\d+(편|개 주제)\)/u, `(${documents.length}$1)`) || `${collection.name} 지식팩`;
  const manifest = { format: 'collection-knowledge-pack@1', mode: 'import', automatic: true, name,
    collection_id: collectionId, security_label: 'public', documents: items.map(({ key, title }) => ({ key, title })) };
  const itemsJson = JSON.stringify(items);
  const manifestJson = JSON.stringify(manifest);
  if (existing?.items_json === itemsJson && existing.manifest_json === manifestJson) return;
  const timestamp = nowIso();
  db.prepare(`INSERT INTO document_packs
    (id, tenant_id, created_by, collection_id, security_label, name, status, manifest_json, items_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'public', ?, 'completed', ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET name = excluded.name, security_label = 'public', status = 'completed', manifest_json = excluded.manifest_json,
      items_json = excluded.items_json, updated_at = excluded.updated_at`)
    .run(existing?.id || stableId('dpack', `${tenantId}:automatic-knowledge:${collectionId}`), tenantId,
      existing?.created_by || AUTOMATIC_KNOWLEDGE_OWNER, collectionId, name, manifestJson, itemsJson,
      existing?.created_at || timestamp, timestamp);
}

/** Refresh page links for every collection referenced by a Wiki edit. */
export function syncKnowledgePacksForEvidence(tenantId: string, evidenceIds: string[]): void {
  const ids = [...new Set(evidenceIds)];
  if (!ids.length) return;
  const collections = getDb().prepare(`SELECT DISTINCT d.collection_id FROM evidence e
    JOIN documents d ON d.tenant_id = e.tenant_id AND d.id = e.document_id
    WHERE e.tenant_id = ? AND e.id IN (${ids.map(() => '?').join(',')})`)
    .all(tenantId, ...ids) as Array<{ collection_id: string }>;
  for (const { collection_id: collectionId } of collections) syncCollectionKnowledgePack(tenantId, collectionId);
}

export function backfillAutomaticKnowledge(tenantId?: string): void {
  const db = getDb();
  const documents = db.prepare(`SELECT d.id, d.tenant_id, d.collection_id FROM documents d
    JOIN tenants t ON t.id = d.tenant_id AND t.status = 'active'
    WHERE d.status IN ('published','approved','validated') ${tenantId ? 'AND d.tenant_id = ?' : ''}`)
    .all(...(tenantId ? [tenantId] : [])) as Array<{ id: string; tenant_id: string; collection_id: string }>;
  const collections = new Map<string, { tenantId: string; collectionId: string }>();
  for (const doc of documents) {
    transaction(() => syncDocumentKnowledge(doc.tenant_id, doc.id, false));
    collections.set(`${doc.tenant_id}:${doc.collection_id}`, { tenantId: doc.tenant_id, collectionId: doc.collection_id });
  }
  for (const col of collections.values()) transaction(() => syncCollectionKnowledgePack(col.tenantId, col.collectionId));
}
