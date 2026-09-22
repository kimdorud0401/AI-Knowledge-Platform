import { getDb } from './db.js';
import { entityVisible, relationVisible } from './knowledge-visibility.js';
import type { EffectiveScope, GraphEdge, GraphNode } from '../shared/types.js';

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

export function getGraph(scope: EffectiveScope, options: GraphOptions = {}): { nodes: GraphNode[]; edges: GraphEdge[]; truncated: boolean } {
  const db = getDb();
  const maxNodes = Number.isFinite(options.maxNodes) ? Math.min(Math.max(Math.trunc(options.maxNodes!), 1), 120) : 40;
  const depth = Number.isFinite(options.depth) ? Math.min(Math.max(Math.trunc(options.depth!), 1), 8) : 2;
  const direction = options.direction || 'both';
  const visibleEntities = (db.prepare('SELECT * FROM entities WHERE tenant_id = ?').all(scope.tenantId) as Array<Record<string, unknown>>)
    .filter((row) => entityVisible(scope, row));
  const visibleEntityIds = new Set(visibleEntities.map((row) => String(row.id)));
  const requestedRoots = [...new Set([...(options.rootIds || []), ...(options.rootId ? [options.rootId] : [])].filter(Boolean))];
  const roots = requestedRoots.filter((rootId) => visibleEntityIds.has(rootId));
  if (requestedRoots.length && !roots.length) return { nodes: [], edges: [], truncated: false };
  const allRelations = (db.prepare('SELECT * FROM relations WHERE tenant_id = ?').all(scope.tenantId) as Array<Record<string, unknown>>)
    .filter((row) => relationVisible(scope, row))
    .filter((row) => !options.relationTypes?.length || options.relationTypes.includes(String(row.type)))
    .filter((row) => relationInWindow(row, options.asOf));
  let includedIds = new Set<string>();
  let truncated = false;
  if (roots.length) {
    roots.forEach((rootId) => includedIds.add(rootId));
    let frontier = new Set(roots);
    for (let level = 0; level < depth && frontier.size; level += 1) {
      const next = new Set<string>();
      for (const relation of allRelations) {
        const source = String(relation.source_id);
        const target = String(relation.target_id);
        if (direction !== 'in' && frontier.has(source) && visibleEntityIds.has(target) && !includedIds.has(target)) next.add(target);
        if (direction !== 'out' && frontier.has(target) && visibleEntityIds.has(source) && !includedIds.has(source)) next.add(source);
      }
      for (const value of next) {
        if (includedIds.size >= maxNodes) { truncated = true; break; }
        includedIds.add(value);
      }
      frontier = new Set([...next].filter((value) => includedIds.has(value)));
      if (truncated) break;
    }
  } else {
    visibleEntities.slice(0, maxNodes).forEach((row) => includedIds.add(String(row.id)));
    truncated = visibleEntities.length > maxNodes;
  }
  if (options.nodeTypes?.length) {
    includedIds = new Set([...includedIds].filter((entityId) => options.nodeTypes!.includes(String(visibleEntities.find((row) => row.id === entityId)?.type))));
  }
  const ids = [...includedIds].slice(0, maxNodes);
  const idSet = new Set(ids);
  const nodes: GraphNode[] = visibleEntities
    .filter((row) => idSet.has(String(row.id)))
    .map((row) => ({
      id: String(row.id), type: String(row.type), label: String(row.name), summary: String(row.summary),
      securityLabel: String(row.security_label) as GraphNode['securityLabel'],
    }));
  const edges = allRelations
    .filter((row) => idSet.has(String(row.source_id)) && idSet.has(String(row.target_id)))
    .map((row): GraphEdge => ({
      id: String(row.id), source: String(row.source_id), target: String(row.target_id), type: String(row.type), label: String(row.label),
      confidence: Number(row.confidence), status: String(row.status) as GraphEdge['status'], evidenceId: row.evidence_id ? String(row.evidence_id) : undefined,
    }));
  return { nodes, edges, truncated: truncated || includedIds.size > ids.length };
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
  // Path queries must not inherit the visualization's 120-node display limit.
  const db = getDb();
  const nodes = (db.prepare('SELECT * FROM entities WHERE tenant_id = ?').all(scope.tenantId) as Array<Record<string, unknown>>)
    .filter((row) => entityVisible(scope, row)).map((row): GraphNode => ({
      id: String(row.id), type: String(row.type), label: String(row.name), summary: String(row.summary),
      securityLabel: row.security_label as GraphNode['securityLabel'],
    }));
  const edges = (db.prepare('SELECT * FROM relations WHERE tenant_id = ?').all(scope.tenantId) as Array<Record<string, unknown>>)
    .filter((row) => relationVisible(scope, row) && relationInWindow(row)).map((row): GraphEdge => ({
      id: String(row.id), source: String(row.source_id), target: String(row.target_id), type: String(row.type),
      label: String(row.label), confidence: Number(row.confidence), status: row.status as GraphEdge['status'],
      evidenceId: row.evidence_id ? String(row.evidence_id) : undefined,
    }));
  const graph = { nodes, edges };
  maxDepth = Number.isFinite(maxDepth) ? Math.max(0, Math.min(64, Math.trunc(maxDepth))) : 5;
  const adjacency = new Map<string, string[]>();
  for (const edge of edges) {
    if (!adjacency.has(edge.source)) adjacency.set(edge.source, []);
    if (!adjacency.has(edge.target)) adjacency.set(edge.target, []);
    adjacency.get(edge.source)!.push(edge.target);
    adjacency.get(edge.target)!.push(edge.source);
  }
  if (![sourceId, targetId].every((id) => graph.nodes.some((node) => node.id === id))) return null;
  const queue: string[][] = [[sourceId]];
  const visited = new Set([sourceId]);
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const path = queue[cursor];
    const current = path[path.length - 1];
    if (current === targetId) {
      return {
        nodes: path.map((nodeId) => graph.nodes.find((node) => node.id === nodeId)!),
        edges: path.slice(0, -1).map((nodeId, index) => graph.edges.find((edge) =>
          (edge.source === nodeId && edge.target === path[index + 1]) || (edge.target === nodeId && edge.source === path[index + 1])))
          .filter(Boolean) as GraphEdge[],
      };
    }
    if (path.length > maxDepth) continue;
    for (const next of adjacency.get(current) || []) {
      if (next && !visited.has(next)) {
        visited.add(next);
        queue.push([...path, next]);
      }
    }
  }
  return null;
}
