import { getDb } from './db.js';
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

function relationInWindow(row: Record<string, unknown>, asOf?: string): boolean {
  if (!asOf && Number(row.superseded || 0) !== 0 && !row.valid_to) return false;
  const instant = asOf ? Date.parse(asOf) : Date.now();
  if (!Number.isFinite(instant)) return false;
  const from = row.valid_from ? Date.parse(String(row.valid_from)) : Number.NEGATIVE_INFINITY;
  const to = row.valid_to ? Date.parse(String(row.valid_to)) : Number.POSITIVE_INFINITY;
  return instant >= from && instant <= to;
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
export function getGraph(scope: EffectiveScope, options: GraphOptions = {}): { nodes: GraphNode[]; edges: GraphEdge[]; truncated: boolean } {
  const maxNodes = Number.isFinite(options.maxNodes) ? Math.min(Math.max(Math.trunc(options.maxNodes!), 1), 120) : 40;
  const depth = Number.isFinite(options.depth) ? Math.min(Math.max(Math.trunc(options.depth!), 1), 8) : 2;
  const requestedRoots = [...new Set([...(options.rootIds || []), ...(options.rootId ? [options.rootId] : [])])];
  const nodes = new Map<string, Row>();
  let truncated = false;
  const add = (row: Row) => {
    if (nodes.has(String(row.id))) return;
    if (nodes.size >= maxNodes) { truncated = true; return; }
    nodes.set(String(row.id), row);
  };
  if (requestedRoots.length) {
    for (const id of requestedRoots) { const row = visibleNode(scope, id); if (row) add(row); }
    let frontier = [...nodes.keys()];
    for (let level = 0; level < depth && frontier.length && !truncated; level += 1) {
      const next: string[] = [];
      for (const nodeId of frontier) {
        for (const relation of adjacent(scope, nodeId, options.direction || 'both')) {
          if (options.relationTypes?.length && !options.relationTypes.includes(String(relation.type))) continue;
          if (!relationInWindow(relation, options.asOf) || !relationVisible(scope, relation)) continue;
          const neighbor = String(relation.source_id === nodeId ? relation.target_id : relation.source_id);
          if (nodes.has(neighbor)) continue;
          const row = visibleNode(scope, neighbor);
          if (row) { add(row); if (nodes.has(neighbor)) next.push(neighbor); }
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
    for (const row of adjacent(scope, id, 'out')) {
      if (!ids.has(String(row.target_id)) || (options.relationTypes?.length && !options.relationTypes.includes(String(row.type)))) continue;
      if (relationInWindow(row, options.asOf) && relationVisible(scope, row)) edges.set(String(row.id), graphEdge(row));
    }
  }
  return { nodes: visible.map(graphNode), edges: [...edges.values()], truncated };
}

export function analyzeImpact(scope: EffectiveScope, rootId: string, depth = 4,options:ImpactOptions={}):ImpactResult|null {
  const mode=options.mode??'related',maxNodes=options.maxNodes??100,asOf=options.asOf??new Date().toISOString();
  if(!['related','dependency'].includes(mode)||!Number.isSafeInteger(depth)||depth<1||depth>8||!Number.isSafeInteger(maxNodes)||maxNodes<1||maxNodes>120||!Number.isFinite(Date.parse(asOf)))
    throw new RangeError('모드·깊이(1~8)·노드 한도(1~120)·기준 시점을 확인하세요.');
  if(mode==='dependency')return dependencyImpact(scope,rootId,depth,maxNodes,new Date(asOf).toISOString());
  const graph = getGraph(scope, { rootId, depth, maxNodes,asOf:options.asOf });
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
  return { root, impacted, edges: graph.edges, truncated: graph.truncated,mode,direction:'both',relationTypes:[],asOf:new Date(asOf).toISOString(),truncationReasons:graph.truncated?['node_limit']:[] };
}

/** DEPENDS_ON encodes dependent → dependency; potential effects travel in the reverse direction. */
function dependencyImpact(scope:EffectiveScope,rootId:string,depth:number,maxNodes:number,asOf:string):ImpactResult|null {
  const root=visibleNode(scope,rootId);if(!root)return null;
  const result:ImpactResult={root:graphNode(root),mode:'dependency',direction:'in',relationTypes:['DEPENDS_ON'],asOf,impacted:[],edges:[],truncated:false,truncationReasons:[]};
  if(entityIdentityKind(root)!=='instance')return {...result,eligibilityReason:'REGISTERED_INSTANCE_REQUIRED'};
  const queue=[{node:root,path:[rootId],steps:[] as ImpactStep[]}],seen=new Set([rootId]),edges=new Map<string,GraphEdge>(),reasons=new Set<string>();
  let scanned=0,stopped=false;
  for(let cursor=0;cursor<queue.length&&!stopped;cursor++) {
    const current=queue[cursor];
    const incoming=getDb().prepare("SELECT * FROM relations WHERE tenant_id=? AND target_id=? AND type='DEPENDS_ON' ORDER BY id").iterate(scope.tenantId,String(current.node.id));
    for(const relation of incoming) {
      if(++scanned>5000){reasons.add('relation_scan_limit');stopped=true;break;}
      if(!relation.verification_json||(Number(relation.superseded||0)!==0&&!relation.valid_to)||!relationInWindow(relation,asOf)||!relationVisible(scope,relation))continue;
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

export function findPath(scope: EffectiveScope, sourceId: string, targetId: string, maxDepth = 5): { nodes: GraphNode[]; edges: GraphEdge[] } | null {
  const source = visibleNode(scope, sourceId);
  if (!source || !visibleNode(scope, targetId)) return null;
  maxDepth = Number.isFinite(maxDepth) ? Math.max(0, Math.min(64, Math.trunc(maxDepth))) : 5;
  const queue = [{ id: sourceId, nodes: [graphNode(source)], edges: [] as GraphEdge[] }];
  const seen = new Set([sourceId]);
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const current = queue[cursor];
    if (current.id === targetId) return { nodes: current.nodes, edges: current.edges };
    if (current.edges.length >= maxDepth) continue;
    for (const row of adjacent(scope, current.id)) {
      if (!relationInWindow(row) || !relationVisible(scope, row)) continue;
      const nextId = String(row.source_id === current.id ? row.target_id : row.source_id);
      if (seen.has(nextId)) continue;
      const next = visibleNode(scope, nextId); if (!next) continue;
      seen.add(nextId);
      queue.push({ id: nextId, nodes: [...current.nodes, graphNode(next)], edges: [...current.edges, graphEdge(row)] });
    }
  }
  return null;
}
