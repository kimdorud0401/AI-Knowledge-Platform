import type { EffectiveScope } from '../shared/types.js';
import type { KnowledgePackConnection, KnowledgePackGraph, KnowledgePackNode } from '../shared/knowledge-pack-graph.js';
import { referencePacks } from '../shared/reference-packs.js';
import { AuthorizationService } from './authz.js';
import { prepareRead } from './db.js';
import { stableId } from './id.js';
import { withKnowledgeSnapshot } from './knowledge-read.js';
import { documentVisible, prefetchEvidenceVisibility, relationVisible } from './knowledge-visibility.js';
import { GraphifyError } from './ontology-graphify.js';

type Row = Record<string, any>;
type Mention = { label: string; document: Row };
const conceptTypes = new Set<string>(['PhilosophicalTopic', 'PhilosophicalConcept', 'HistoricalTopic', 'HistoricalConcept', 'LiteraryTheme',
  ...referencePacks.flatMap(pack => [pack.topic, pack.concept])]);
const normalizeName = (name: string) => name.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
const compare = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;

/** Connections describe visible source references and shared names, never inferred entity identity. */
export function buildKnowledgePackGraph(scope: EffectiveScope): KnowledgePackGraph {
  return withKnowledgeSnapshot(scope.tenantId, () => buildGraph(scope), () => undefined);
}

function buildGraph(scope: EffectiveScope): KnowledgePackGraph {
  const collections = scope.pushdown.collectionIds;
  const packRows = prepareRead(`SELECT id,name,description,version,collection_id FROM ontology_packs
    WHERE tenant_id=? AND status='active' AND (collection_id IS NULL${collections.length ? ` OR collection_id IN (${collections.map(() => '?').join(',')})` : ''})
    ORDER BY id LIMIT 501`).all(scope.tenantId, ...collections) as Row[];
  if (packRows.length > 500) throw new GraphifyError(422, 'GRAPHIFY_NODE_LIMIT', '지식팩이 500개를 넘습니다. 접근할 자료함 범위를 줄이세요.');
  const packs: KnowledgePackNode[] = packRows.filter(pack => AuthorizationService.canRead(scope, {
    tenantId: scope.tenantId, collectionId: pack.collection_id, securityLabel: 'public',
  })).map(pack => ({ id: pack.id, name: pack.name, description: pack.description, version: pack.version,
    collection_id: pack.collection_id, document_count: 0 }));
  const packsByCollection = new Map<string, KnowledgePackNode[]>();
  for (const pack of packs) if (pack.collection_id) packsByCollection.set(pack.collection_id, [...(packsByCollection.get(pack.collection_id) || []), pack]);
  const selectedCollections = [...packsByCollection.keys()];
  if (!selectedCollections.length) return { packs, connections: [] };
  const documents = new Map<string, Row>();
  let cursor = '';
  for (;;) {
    const batch = prepareRead(`SELECT d.id,d.title,d.collection_id FROM documents d WHERE d.tenant_id=? AND d.id>?
      AND d.status IN ('approved','published','validated') AND d.collection_id IN (${selectedCollections.map(() => '?').join(',')})
      ORDER BY d.id LIMIT 256`).all(scope.tenantId, cursor, ...selectedCollections) as Row[];
    for (const document of batch) if (documentVisible(scope, document.id)) {
      documents.set(document.id, document);
      for (const pack of packsByCollection.get(document.collection_id)!) pack.document_count++;
    }
    if (batch.length < 256) break;
    cursor = batch.at(-1)!.id;
  }
  if (!documents.size) return { packs, connections: [] };

  const connections = new Map<string, KnowledgePackConnection>();
  const countedReferences = new Set<string>();
  const names = new Map<string, Map<string, Mention>>();
  const addConnection = (type: KnowledgePackConnection['type'], source: string, target: string, label: string, from: Row, to: Row) => {
    if (source === target) return;
    const key = JSON.stringify([type, source, target]);
    let connection = connections.get(key);
    if (!connection) {
      if (connections.size >= 5000) throw new GraphifyError(422, 'GRAPHIFY_EDGE_LIMIT', '지식팩 연결이 5,000개를 넘습니다. 접근할 자료함 범위를 줄이세요.');
      connection = { id: stableId('pkgrel', key), source, target, type, count: 0, examples: [] };
      connections.set(key, connection);
    }
    connection.count++;
    connection.examples.push({ label, source_document_id: from.id, source_document_title: from.title, target_document_id: to.id, target_document_title: to.title });
    connection.examples.sort((a, b) => compare(JSON.stringify([a.label, a.source_document_id, a.target_document_id]), JSON.stringify([b.label, b.source_document_id, b.target_document_id])));
    connection.examples.length = Math.min(5, connection.examples.length);
  };
  // A name that occurs in only one pack cannot contribute an edge. Visibility is
  // still checked below for every retained relation and both of its endpoints.
  const potentialNames = new Map<string, { ids: string[]; packs: Set<string> }>();
  for (const row of prepareRead(`SELECT n.id,n.name,e.document_id FROM entities n
    JOIN evidence e ON e.tenant_id=n.tenant_id AND e.id=n.evidence_id
    JOIN fragments f ON f.tenant_id=e.tenant_id AND f.id=e.fragment_id AND f.document_id=e.document_id
    JOIN documents d ON d.tenant_id=e.tenant_id AND d.id=e.document_id
    JOIN document_versions v ON v.tenant_id=f.tenant_id AND v.id=f.version_id AND v.document_id=d.id AND v.version=d.current_version
    WHERE n.tenant_id=? AND n.status IN ('approved','published','validated') AND n.type IN (${[...conceptTypes].map(() => '?').join(',')})`)
    .iterate(scope.tenantId, ...conceptTypes) as Iterable<Row>) {
    const document = documents.get(row.document_id), name = normalizeName(row.name);
    if (!document || !name) continue;
    const entry = potentialNames.get(name) || { ids: [], packs: new Set<string>() };
    entry.ids.push(row.id);
    for (const pack of packsByCollection.get(document.collection_id)!) entry.packs.add(pack.id);
    potentialNames.set(name, entry);
  }
  const candidateEntityIds = new Set([...potentialNames.values()].filter(entry => entry.packs.size > 1).flatMap(entry => entry.ids));
  const multiplePackCollections = [...packsByCollection].filter(([, items]) => items.length > 1).map(([collection]) => collection);
  const at = Date.now();
  const rows = prepareRead(`SELECT r.*,e.document_id AS proof_document_id FROM relations r
      JOIN evidence e ON e.tenant_id=r.tenant_id AND e.id=r.evidence_id
      JOIN fragments f ON f.tenant_id=e.tenant_id AND f.id=e.fragment_id AND f.document_id=e.document_id
      JOIN documents d ON d.tenant_id=e.tenant_id AND d.id=e.document_id
      JOIN document_versions v ON v.tenant_id=f.tenant_id AND v.id=f.version_id AND v.document_id=d.id AND v.version=d.current_version
      WHERE r.tenant_id=? AND r.status IN ('approved','published','validated') AND r.superseded=0
        AND ((r.extractor_version='explicit-document-link@1' AND r.type='REFERENCES'
          AND EXISTS (SELECT 1 FROM entities target JOIN documents td ON td.tenant_id=target.tenant_id AND td.id=target.external_id
            WHERE target.tenant_id=r.tenant_id AND target.id=r.target_id AND target.type='Document'
              AND (td.collection_id<>d.collection_id OR d.collection_id IN (SELECT value FROM json_each(?)))))
          OR (r.extractor_version IN ('document-knowledge@1.0.0','world-history-curation@1.0.0') AND r.type NOT IN ('HAS_SECTION','HAS_KEYWORD')
            AND (r.source_id IN (SELECT value FROM json_each(?)) OR r.target_id IN (SELECT value FROM json_each(?)))))
      ORDER BY r.id`).iterate(scope.tenantId, JSON.stringify(multiplePackCollections), JSON.stringify([...candidateEntityIds]), JSON.stringify([...candidateEntityIds])) as Iterable<Row>;
  const processBatch = (batch: Row[]) => {
    const candidates = batch.filter(row => documents.has(row.proof_document_id)
      && (!row.valid_from || Date.parse(row.valid_from) <= at) && (!row.valid_to || Date.parse(row.valid_to) > at));
    const ids = [...new Set<string>(candidates.flatMap(row => [row.source_id, row.target_id]))];
    const entities = new Map<string, Row>();
    if (ids.length) for (const row of prepareRead(`SELECT n.*,e.document_id AS proof_document_id FROM entities n
      JOIN evidence e ON e.tenant_id=n.tenant_id AND e.id=n.evidence_id
      JOIN fragments f ON f.tenant_id=e.tenant_id AND f.id=e.fragment_id AND f.document_id=e.document_id
      JOIN documents d ON d.tenant_id=e.tenant_id AND d.id=e.document_id
      JOIN document_versions v ON v.tenant_id=f.tenant_id AND v.id=f.version_id AND v.document_id=d.id AND v.version=d.current_version
      WHERE n.tenant_id=? AND n.id IN (${ids.map(() => '?').join(',')})`).all(scope.tenantId, ...ids) as Row[]) entities.set(row.id, row);
    prefetchEvidenceVisibility(scope, [...new Set<string>([...candidates.map(row => row.evidence_id), ...[...entities.values()].map(row => row.evidence_id)])]);
    for (const row of candidates) {
      const source = entities.get(row.source_id), target = entities.get(row.target_id);
      if (!source || !target || !relationVisible(scope, row)) continue;
      if (row.extractor_version === 'explicit-document-link@1') {
        if (source.type !== 'Document' || target.type !== 'Document' || source.external_id !== row.proof_document_id) continue;
        const from = documents.get(source.external_id), to = documents.get(target.external_id);
        if (!from || !to) continue;
        const reference = JSON.stringify([from.id, to.id]);
        if (countedReferences.has(reference)) continue;
        countedReferences.add(reference);
        for (const left of packsByCollection.get(from.collection_id)!) for (const right of packsByCollection.get(to.collection_id)!)
          addConnection('document_reference', left.id, right.id, `${from.title} → ${to.title}`, from, to);
      } else for (const entity of [source, target]) {
        if (!candidateEntityIds.has(entity.id) || entity.proof_document_id !== row.proof_document_id) continue;
        const document = documents.get(entity.proof_document_id), name = normalizeName(entity.name);
        if (!document || !name) continue;
        const mentions = names.get(name) || new Map<string, Mention>();
        for (const pack of packsByCollection.get(document.collection_id)!) {
          const previous = mentions.get(pack.id);
          if (!previous || compare(document.id, previous.document.id) < 0) mentions.set(pack.id, { label: entity.name, document });
        }
        names.set(name, mentions);
      }
    }
  };
  let batch: Row[] = [];
  for (const row of rows) { batch.push(row); if (batch.length === 128) { processBatch(batch); batch = []; } }
  if (batch.length) processBatch(batch);
  for (const [, mentions] of [...names].sort(([a], [b]) => compare(a, b))) {
    const entries = [...mentions].sort(([a], [b]) => compare(a, b));
    for (let i = 0; i < entries.length; i++) for (let j = i + 1; j < entries.length; j++) {
      const [left, source] = entries[i], [right, target] = entries[j];
      addConnection('shared_concept', left, right, source.label, source.document, target.document);
    }
  }
  return { packs, connections: [...connections.values()].sort((a, b) => compare(a.id, b.id)) };
}
