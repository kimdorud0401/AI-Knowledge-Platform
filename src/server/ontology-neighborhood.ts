import type { EffectiveScope } from '../shared/types.js';
import { AuthorizationService } from './authz.js';
import { prepareRead } from './db.js';
import { entityVisible, evidenceVisible, relationVisible } from './knowledge-visibility.js';
import { getReadOnlyOntology, getOntologyPack, OntologyError, type OntologyState } from './ontology.js';
import { structuredEvidenceIds } from './structured-knowledge.js';

type Node = { id: string; name: string; type: string };
export type NeighborhoodRelation = {
  id: string; source_id: string; target_id: string; type: string; confidence: number;
  evidence_id: string; evidence_ids: string[]; valid_from: string | null; valid_to: string | null;
};

export function intersectValidity(rows: { valid_from?: unknown; valid_to?: unknown }[]) {
  let valid_from: string | null = null, valid_to: string | null = null;
  for (const row of rows) {
    const start = row.valid_from ? String(row.valid_from) : null;
    const end = row.valid_to ? String(row.valid_to) : null;
    if (start && (!valid_from || Date.parse(start) > Date.parse(valid_from))) valid_from = start;
    if (end && (!valid_to || Date.parse(end) < Date.parse(valid_to))) valid_to = end;
  }
  return { valid_from, valid_to };
}

function current(row: Record<string, unknown>, at: number) {
  return (row.valid_from == null || Date.parse(String(row.valid_from)) <= at)
    && (row.valid_to == null || Date.parse(String(row.valid_to)) > at)
    && (row.published_at == null || Date.parse(String(row.published_at)) <= at);
}

export function readablePackCollection(scope: EffectiveScope, packageId?: string) {
  const { tenantId } = scope;
  const pack = packageId ? getOntologyPack(tenantId, packageId) : undefined;
  const collectionId = pack?.collection_id ? String(pack.collection_id) : undefined;
  if (packageId && (pack?.status !== 'active' || collectionId && !AuthorizationService.canRead(scope,
    { tenantId, collectionId, securityLabel: scope.pushdown.securityLabelMax })))
    throw new OntologyError(404, 'ONTOLOGY_PACK_NOT_FOUND', '현재 범위에서 지식팩을 찾을 수 없습니다.');
  return collectionId;
}

export function loadOntologyNeighborhood(scope: EffectiveScope, entityId: string, options: {
  packageId?: string; depth?: number; direction?: 'outgoing' | 'both';
  /** Include selected incoming assertions at the root without following them backwards. */
  incomingAtRoot?: (ontology: OntologyState) => ReadonlySet<string>;
  /** The first hop includes every visible edge. Restrict which types can extend a path. */
  followTypes?: (ontology: OntologyState) => ReadonlySet<string>;
} = {}) {
  const { tenantId } = scope, at = Date.now();
  const collectionId = readablePackCollection(scope, options.packageId);

  function available(evidenceId: string) {
    const source = prepareRead(`SELECT d.collection_id, p.valid_from, p.valid_to, p.published_at
      FROM evidence e JOIN documents d ON d.tenant_id=e.tenant_id AND d.id=e.document_id
      JOIN fragments f ON f.tenant_id=e.tenant_id AND f.id=e.fragment_id AND f.document_id=d.id
      JOIN document_versions v ON v.tenant_id=d.tenant_id AND v.id=f.version_id AND v.document_id=d.id AND v.version=d.current_version
      LEFT JOIN source_provenance p ON p.tenant_id=v.tenant_id AND p.version_id=v.id
      WHERE e.tenant_id=? AND e.id=?`).get(tenantId, evidenceId);
    if (source && (!collectionId || source.collection_id === collectionId) && current(source, at) && evidenceVisible(scope, evidenceId))
      return source;
  }

  function node(id: string): Node | undefined {
    const row = prepareRead('SELECT * FROM entities WHERE tenant_id=? AND id=?').get(tenantId, id);
    if (!row || !entityVisible(scope, row) || row.evidence_id && !available(String(row.evidence_id))) return;
    if (collectionId) {
      if (row.type === 'Document') {
        if (!prepareRead('SELECT 1 FROM documents WHERE tenant_id=? AND id=? AND collection_id=?')
          .get(tenantId, String(row.external_id), collectionId)) return;
      } else if (!row.evidence_id) return;
    }
    return { id, type: String(row.type), name: String(row.name) };
  }

  const root = node(entityId);
  if (!root) throw new OntologyError(404, 'ENTITY_NOT_FOUND', '개체를 찾을 수 없습니다.');
  const ontology = getReadOnlyOntology(tenantId, options.packageId);
  const followTypes = options.followTypes?.(ontology);
  const entities = new Map([[entityId, root]]);
  const relations: NeighborhoodRelation[] = [];
  const depth = Math.min(8, Math.max(1, options.depth ?? 1));
  const adjacent = prepareRead(`SELECT * FROM relations WHERE tenant_id=? AND source_id=? AND superseded=0
    ${options.direction === 'both' ? 'UNION SELECT * FROM relations WHERE tenant_id=? AND target_id=? AND superseded=0' : ''}
    ORDER BY id`);
  const incoming = options.incomingAtRoot?.(ontology);
  function* edges(id: string) {
    const args = options.direction === 'both' ? [tenantId, id, tenantId, id] : [tenantId, id];
    yield* adjacent.iterate(...args);
    if (id === entityId && incoming?.size && options.direction !== 'both') {
      const rows = prepareRead('SELECT * FROM relations WHERE tenant_id=? AND target_id=? AND superseded=0 ORDER BY id');
      for (const row of rows.iterate(tenantId, id)) if (incoming.has(String(row.type).toUpperCase())) yield row;
    }
  }
  const seen = new Set<string>(), expanded = new Set([entityId]);
  const queue = [{ id: entityId, level: 0 }];
  for (const { id, level } of queue) {
    for (const row of edges(id)) {
      const type = String(row.type).toUpperCase(), relationId = String(row.id);
      const follow = (options.direction === 'both' || row.source_id === id) && (!followTypes || followTypes.has(type));
      if (level && !follow || seen.has(relationId) || !row.evidence_id || !current(row, at) || !relationVisible(scope, row)) continue;
      const evidence_ids = structuredEvidenceIds(row);
      const sources = evidence_ids.map(available).filter(source => source !== undefined);
      if (!sources.length || sources.length !== evidence_ids.length) continue;
      const neighbor = String(row.source_id === id ? row.target_id : row.source_id);
      const endpoint = entities.get(neighbor) ?? node(neighbor);
      if (!endpoint) continue;
      // Only a visible, eligible edge may signal that the search budget was exceeded.
      if (level >= depth || relations.length >= 512 || !entities.has(neighbor) && entities.size >= 128)
        return { root, entities, relations, ontology, truncated: true };
      seen.add(relationId);
      entities.set(neighbor, endpoint);
      relations.push({ id: relationId, source_id: String(row.source_id), target_id: String(row.target_id), type,
        confidence: Number(row.confidence), evidence_id: String(row.evidence_id), evidence_ids,
        ...intersectValidity([row, ...sources]) });
      if (follow && !expanded.has(neighbor)) {
        expanded.add(neighbor);
        queue.push({ id: neighbor, level: level + 1 });
      }
    }
  }
  return { root, entities, relations, ontology, truncated: false };
}
