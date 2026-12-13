import { getDb, prepareRead } from './db.js';
import { AUTOMATIC_KNOWLEDGE_EXTRACTOR } from './automatic-knowledge.js';
import { referencePacks } from '../shared/reference-packs.js';
import { entityVisible, relationVisible } from './knowledge-visibility.js';
import type { EffectiveScope, GraphEdge, GraphNode,ImpactOptions,ImpactResult,ImpactStep } from '../shared/types.js';
import {entityIdentityKind} from '../shared/entity-identity.js';
import {structuredEvidenceIds} from './structured-knowledge.js';

interface GraphOptions {
  rootId?: string;
  rootIds?: string[];
  depth?: number;
  relationTypes?: string[];
  nodeTypes?: string[];
  maxNodes?: number;
  direction?: 'in' | 'out' | 'both';
  asOf?: string;
}

interface ReadTime { instant: number; explicit: boolean }

function readTime(asOf?: string): ReadTime {
  return { instant: asOf === undefined ? Date.now() : Date.parse(asOf), explicit: asOf !== undefined };
}

function relationInWindow(row: Row, { instant, explicit }: ReadTime): boolean {
  if (!Number.isFinite(instant)) return false;
  if (Number(row.superseded || 0) !== 0) {
    if (!explicit || !row.superseded_at) return false;
    const supersededAt = Date.parse(String(row.superseded_at));
    if (!Number.isFinite(supersededAt) || instant >= supersededAt) return false;
  }
  const from = row.valid_from ? Date.parse(String(row.valid_from)) : Number.NEGATIVE_INFINITY;
  const to = row.valid_to ? Date.parse(String(row.valid_to)) : Number.POSITIVE_INFINITY;
  // Historical structured facts store a single verified instant in both columns.
  // relationVisible still authenticates the payload, evidence and current access.
  if (instant === from && from === to && row.extractor_version === 'structured-fact@1.0.0' && row.verification_json) {
    try { return JSON.parse(String(row.verification_json)).as_of === row.valid_from; }
    catch { return false; }
  }
  return instant >= from && instant < to;
}

type Row = Record<string, unknown>;
function graphNode(row: Row): GraphNode {
  return { id: String(row.id), type: String(row.type), label: String(row.name), identityKind:entityIdentityKind(row),summary: String(row.summary), securityLabel: row.security_label as GraphNode['securityLabel'] };
}
function graphEdge(row: Row): GraphEdge {
  return { id: String(row.id), source: String(row.source_id), target: String(row.target_id), type: String(row.type), label: String(row.label), confidence: Number(row.confidence), status: row.status as GraphEdge['status'], evidenceId: row.evidence_id ? String(row.evidence_id) : undefined };
}
function visibleNode(scope: EffectiveScope, id: string): Row | undefined {
  const row = getDb().prepare('SELECT * FROM entities WHERE tenant_id = ? AND id = ?').get(scope.tenantId, id) as Row | undefined;
  return row && entityVisible(scope, row) ? row : undefined;
}
function adjacent(scope: EffectiveScope, nodeId: string, direction = 'both') {
  if (direction === 'both') return getDb().prepare(`SELECT * FROM relations INDEXED BY idx_relations_source WHERE tenant_id=? AND source_id=?
    UNION SELECT * FROM relations INDEXED BY idx_relations_target WHERE tenant_id=? AND target_id=? ORDER BY id`)
    .iterate(scope.tenantId, nodeId, scope.tenantId, nodeId);
  const clause = direction === 'in' ? 'target_id = ?' : direction === 'out' ? 'source_id = ?' : '(source_id = ? OR target_id = ?)';
  return getDb().prepare(`SELECT * FROM relations WHERE tenant_id = ? AND ${clause} ORDER BY id`).iterate(scope.tenantId, nodeId, ...(direction === 'both' ? [nodeId] : []));
}
const sharedMetadata = new Map<string, string>([
  ['DocumentKeyword', 'HAS_KEYWORD'],
  ['ReferenceSource', 'CITES_REFERENCE_SOURCE'],
  ['PhilosophicalConcept', 'DISCUSSES_PHILOSOPHICAL_CONCEPT'],
  ...referencePacks.map(pack => [pack.concept, 'DISCUSSES_REFERENCE_CONCEPT'] as const),
]);

/** Keep document ownership on disk. Only group readable author-declared values within this graph. */
function metadataProjection(scope: EffectiveScope, limit: number, readable: (row: Row) => boolean) {
  let truncated = false;
  const representatives = new Map<string, Row>();
  const members = new Map<string, string[]>();
  const resolve = (id: string) => String(representatives.get(id)?.id ?? id);
  function include(node: Row, requested = false): Row {
    const id = String(node.id);
    const predicate = sharedMetadata.get(String(node.type));
    if (!predicate || !String(node.external_id).startsWith('document-knowledge:')) return node;
    const known = representatives.get(id);
    if (known) return known;
    const matches = (onlyCurrent: boolean) => prepareRead(`SELECT r.* FROM entities n
      JOIN evidence e ON e.tenant_id=n.tenant_id AND e.id=n.evidence_id
      JOIN documents d ON d.tenant_id=e.tenant_id AND d.id=e.document_id AND d.project_id IS n.project_id
      JOIN fragments f ON f.tenant_id=e.tenant_id AND f.id=e.fragment_id AND f.document_id=d.id
      JOIN document_versions v ON v.tenant_id=f.tenant_id AND v.id=f.version_id AND v.document_id=d.id AND v.version=d.current_version
      JOIN relations r ON r.tenant_id=n.tenant_id AND r.target_id=n.id AND r.evidence_id=e.id
      WHERE n.tenant_id=? AND n.type=? AND n.name=? AND n.project_id IS ?
        AND n.external_id GLOB 'document-knowledge:*'
        AND n.external_id='document-knowledge:' || d.id || ':' || n.type || ':' || n.name
        AND d.collection_id=(SELECT doc.collection_id FROM evidence anchor JOIN documents doc
          ON doc.tenant_id=anchor.tenant_id AND doc.id=anchor.document_id WHERE anchor.tenant_id=? AND anchor.id=?)
        AND r.extractor_version=? AND r.type=? AND r.superseded=0
        ${onlyCurrent ? 'AND n.id=?' : ''} ORDER BY n.id`)
      .iterate(scope.tenantId, String(node.type), String(node.name), node.project_id == null ? null : String(node.project_id),
        scope.tenantId, String(node.evidence_id), AUTOMATIC_KNOWLEDGE_EXTRACTOR, predicate, ...(onlyCurrent ? [id] : []));
    const ids: string[] = [];
    for (const row of matches(false)) {
      if (!readable(row)) continue;
      if (ids.length === limit) {
        // Do not count hidden occurrences or omit the anchor when it sorts after the page.
        if (!ids.includes(id)) {
          if (![...matches(true)].some(readable)) return node;
          ids[limit - 1] = id;
        }
        truncated = true;
        break;
      }
      ids.push(String(row.target_id));
    }
    if (ids.length < 2 || !ids.includes(id)) return node;
    const existing = representatives.get(ids[0]);
    if (existing) {
      representatives.set(id, existing);
      return existing;
    }
    // Keep explicitly requested IDs usable. Otherwise choose the same visible mention from either document.
    const representative = requested || ids[0] === id ? node : visibleNode(scope, ids[0]) ?? node;
    for (const member of ids) representatives.set(member, representative);
    members.set(String(representative.id), ids);
    return representative;
  }
  function* relations(id: string, direction: string) {
    for (const member of members.get(id) ?? [id]) yield* adjacent(scope, member, direction);
  }
  function edge(row: Row): GraphEdge {
    return { ...graphEdge(row), source: resolve(String(row.source_id)), target: resolve(String(row.target_id)) };
  }
  return { include, resolve, relations, edge, get truncated() { return truncated; } };
}

export function getGraph(scope: EffectiveScope, options: GraphOptions = {}): { nodes: GraphNode[]; edges: GraphEdge[]; truncated: boolean } {
  return graphAt(scope, options, readTime(options.asOf));
}

function graphAt(scope: EffectiveScope, options: GraphOptions, time: ReadTime) {
  const maxNodes = Number.isFinite(options.maxNodes) ? Math.min(Math.max(Math.trunc(options.maxNodes!), 1), 120) : 40;
  const depth = Number.isFinite(options.depth) ? Math.min(Math.max(Math.trunc(options.depth!), 1), 8) : 2;
  const requestedRoots = [...new Set([...(options.rootIds || []), ...(options.rootId ? [options.rootId] : [])])];
  const readable = (row: Row) => relationInWindow(row, time) && relationVisible(scope, row);
  const projection = metadataProjection(scope, maxNodes, readable);
  const nodes = new Map<string, Row>();
  let truncated = false;
  const add = (row: Row, requested = false) => {
    const representative = projection.include(row, requested);
    const id = String(representative.id);
    if (nodes.has(id)) return;
    if (nodes.size >= maxNodes) { truncated = true; return; }
    nodes.set(id, representative);
    return id;
  };
  if (requestedRoots.length) {
    for (const id of requestedRoots) { const row = visibleNode(scope, id); if (row) add(row, true); }
    let frontier = [...nodes.keys()];
    for (let level = 0; level < depth && frontier.length && !truncated; level += 1) {
      const next: string[] = [];
      for (const nodeId of frontier) {
        for (const relation of projection.relations(nodeId, options.direction || 'both')) {
          if (options.relationTypes?.length && !options.relationTypes.includes(String(relation.type))) continue;
          if (!readable(relation)) continue;
          const edge = projection.edge(relation);
          const neighbor = edge.source === nodeId ? edge.target : edge.source;
          if (nodes.has(neighbor)) continue;
          const row = visibleNode(scope, neighbor);
          const added = row && add(row);
          if (added) next.push(added);
          if (truncated) break;
        }
        if (truncated) break;
      }
      frontier = next;
    }
  } else {
    for (const row of getDb().prepare('SELECT * FROM entities WHERE tenant_id = ? ORDER BY id').iterate(scope.tenantId)) {
      if (!entityVisible(scope, row)) continue;
      add(row); if (truncated) break;
    }
  }
  const visible = [...nodes.values()].filter((row) => !options.nodeTypes?.length || options.nodeTypes.includes(String(row.type)));
  const ids = new Set(visible.map((row) => String(row.id)));
  const edges = new Map<string, GraphEdge>();
  for (const id of ids) {
    for (const row of projection.relations(id, 'out')) {
      if (!ids.has(projection.resolve(String(row.target_id))) || (options.relationTypes?.length && !options.relationTypes.includes(String(row.type)))) continue;
      if (readable(row)) edges.set(String(row.id), projection.edge(row));
    }
  }
  return { nodes: visible.map(graphNode), edges: [...edges.values()], truncated: truncated || projection.truncated };
}

export function analyzeImpact(scope: EffectiveScope, rootId: string, depth = 4,options:ImpactOptions={}):ImpactResult|null {
  const mode=options.mode??'related',maxNodes=options.maxNodes??100, time=readTime(options.asOf);
  if(!['related','dependency'].includes(mode)||!Number.isSafeInteger(depth)||depth<1||depth>8||!Number.isSafeInteger(maxNodes)||maxNodes<1||maxNodes>120||!Number.isFinite(time.instant))
    throw new RangeError('모드·깊이(1~8)·노드 한도(1~120)·기준 시점을 확인하세요.');
  if(mode==='dependency')return dependencyImpact(scope,rootId,depth,maxNodes,time);
  const graph = graphAt(scope, { rootId, depth, maxNodes }, time);
  const root = graph.nodes.find((node) => node.id === rootId);
  if (!root) return null;
  const depthById = new Map<string, number>([[rootId, 0]]);
  const pathById = new Map<string, string[]>([[rootId, [rootId]]]);
  let frontier = [rootId];
  for (let level = 1; level <= depth; level += 1) {
    const next: string[] = [];
    for (const entityId of frontier) {
      for (const edge of graph.edges) {
        const neighbor = edge.source === entityId ? edge.target : edge.target === entityId ? edge.source : undefined;
        if (neighbor && !depthById.has(neighbor)) {
          depthById.set(neighbor, level);
          pathById.set(neighbor, [...(pathById.get(entityId) || []), neighbor]);
          next.push(neighbor);
        }
      }
    }
    frontier = next;
  }
  const impacted = graph.nodes
    .filter((node) => node.id !== rootId && depthById.has(node.id))
    .map((node) => ({ ...node, depth: depthById.get(node.id)!, path: pathById.get(node.id)! }))
    .sort((a, b) => a.depth - b.depth);
  return { root, impacted, edges: graph.edges, truncated: graph.truncated,mode,direction:'both',relationTypes:[],asOf:new Date(time.instant).toISOString(),truncationReasons:graph.truncated?['node_limit']:[] };
}

/** DEPENDS_ON encodes dependent → dependency; potential effects travel in the reverse direction. */
function dependencyImpact(scope:EffectiveScope,rootId:string,depth:number,maxNodes:number,time:ReadTime):ImpactResult|null {
  const root=visibleNode(scope,rootId);if(!root)return null;
  const result:ImpactResult={root:graphNode(root),mode:'dependency',direction:'in',relationTypes:['DEPENDS_ON'],asOf:new Date(time.instant).toISOString(),impacted:[],edges:[],truncated:false,truncationReasons:[]};
  if(entityIdentityKind(root)!=='instance')return {...result,eligibilityReason:'REGISTERED_INSTANCE_REQUIRED'};
  const queue=[{node:root,path:[rootId],steps:[] as ImpactStep[]}],seen=new Set([rootId]),edges=new Map<string,GraphEdge>(),reasons=new Set<string>();
  let scanned=0,stopped=false;
  for(let cursor=0;cursor<queue.length&&!stopped;cursor++) {
    const current=queue[cursor];
    const incoming=getDb().prepare("SELECT * FROM relations WHERE tenant_id=? AND target_id=? AND type='DEPENDS_ON' ORDER BY id").iterate(scope.tenantId,String(current.node.id));
    for(const relation of incoming) {
      if(++scanned>5000){reasons.add('relation_scan_limit');stopped=true;break;}
      if(!relation.verification_json||!relationInWindow(relation,time)||!relationVisible(scope,relation))continue;
      const neighbor=visibleNode(scope,String(relation.source_id));if(!neighbor||entityIdentityKind(neighbor)!=='instance')continue;
      if(current.steps.length>=depth){if(!seen.has(String(neighbor.id)))reasons.add('depth_limit');continue;}
      if(!seen.has(String(neighbor.id))&&seen.size>=maxNodes){reasons.add('node_limit');stopped=true;break;}
      edges.set(String(relation.id),graphEdge(relation));
      if(seen.has(String(neighbor.id)))continue;
      const evidence=structuredEvidenceIds(relation).map(evidenceId=>{
        const row=getDb().prepare(`SELECT e.document_id,v.version,v.content_hash FROM evidence e JOIN fragments f ON f.tenant_id=e.tenant_id AND f.id=e.fragment_id
          JOIN document_versions v ON v.tenant_id=f.tenant_id AND v.id=f.version_id WHERE e.tenant_id=? AND e.id=?`).get(scope.tenantId,evidenceId)!;
        return {evidenceId,documentId:String(row.document_id),documentVersion:Number(row.version),contentHash:String(row.content_hash)};
      });
      const step:ImpactStep={relationId:String(relation.id),source:String(relation.source_id),target:String(relation.target_id),type:'DEPENDS_ON',from:String(current.node.id),to:String(neighbor.id),direction:'in',
        validFrom:relation.valid_from?String(relation.valid_from):null,validTo:relation.valid_to?String(relation.valid_to):null,observedAt:relation.observed_at?String(relation.observed_at):null,evidence};
      const path=[...current.path,String(neighbor.id)],steps=[...current.steps,step];
      seen.add(String(neighbor.id));queue.push({node:neighbor,path,steps});
      result.impacted.push({...graphNode(neighbor),depth:steps.length,path,steps});
    }
  }
  return {...result,edges:[...edges.values()],truncated:reasons.size>0,truncationReasons:[...reasons]};
}

export interface PathOptions { asOf?: string; maxNodes?: number; maxRelations?: number }

export class PathLimitError extends Error {
  constructor(readonly reason: 'node_limit' | 'relation_scan_limit' | 'traversal_limit') { super(reason); }
}

export function findPath(scope: EffectiveScope, sourceId: string, targetId: string, maxDepth = 5, options: PathOptions = {}): { nodes: GraphNode[]; edges: GraphEdge[] } | null {
  const time = readTime(options.asOf);
  if (!Number.isFinite(time.instant)) throw new RangeError('기준 시점을 확인하세요.');
  const maxNodes = options.maxNodes ?? 1024;
  if (!Number.isSafeInteger(maxNodes) || maxNodes < 1 || maxNodes > 1024) throw new RangeError('노드 한도는 1~1024입니다.');
  const maxRelations = options.maxRelations ?? 5000;
  if (!Number.isSafeInteger(maxRelations) || maxRelations < 1 || maxRelations > 5000) throw new RangeError('관계 검사 한도는 1~5000입니다.');
  let candidates = 0, inspected = 0;
  function readable(row: Row) {
    // Bound work before ACL checks too, without exposing skipped rows or their counts.
    if (++candidates > 20_000) throw new PathLimitError('traversal_limit');
    if (!relationInWindow(row, time) || !relationVisible(scope, row)) return false;
    if (++inspected > maxRelations) throw new PathLimitError('relation_scan_limit');
    return true;
  }
  const source = visibleNode(scope, sourceId);
  const target = visibleNode(scope, targetId);
  if (!source || !target) return null;
  if (sourceId === targetId) return { nodes: [graphNode(source)], edges: [] };
  const projection = metadataProjection(scope, maxRelations, readable);
  projection.include(source, true);
  const destination = String(projection.include(target, true).id);
  maxDepth = Number.isFinite(maxDepth) ? Math.max(0, Math.min(64, Math.trunc(maxDepth))) : 5;
  const queue = [{ id: sourceId, nodes: [graphNode(source)], edges: [] as GraphEdge[] }];
  const seen = new Set([sourceId]);
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const current = queue[cursor];
    if (current.id === destination) return { nodes: current.nodes, edges: current.edges };
    if (current.edges.length >= maxDepth) continue;
    for (const row of projection.relations(current.id, 'both')) {
      if (!readable(row)) continue;
      const edge = projection.edge(row);
      const nextId = edge.source === current.id ? edge.target : edge.source;
      if (seen.has(nextId)) continue;
      const next = visibleNode(scope, nextId); if (!next) continue;
      const representative = projection.include(next);
      const id = String(representative.id);
      if (seen.has(id)) continue;
      if (seen.size >= maxNodes) throw new PathLimitError('node_limit');
      const path = { nodes: [...current.nodes, graphNode(representative)], edges: [...current.edges, projection.edge(row)] };
      if (id === destination) return path;
      seen.add(id);
      queue.push({ id, ...path });
    }
  }
  return null;
}
