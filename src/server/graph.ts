import { getDb } from './db.js';
import { entityVisible, relationVisible } from './knowledge-visibility.js';
import type { EffectiveScope, GraphEdge, GraphNode } from '../shared/types.js';
import {entityIdentityKind} from '../shared/entity-identity.js';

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

export function analyzeImpact(scope: EffectiveScope, rootId: string, depth = 4): { root: GraphNode; impacted: Array<GraphNode & { depth: number; path: string[] }>; edges: GraphEdge[]; truncated: boolean } | null {
  const graph = getGraph(scope, { rootId, depth, maxNodes: 100 });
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
  return { root, impacted, edges: graph.edges, truncated: graph.truncated };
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
