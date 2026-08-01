import { getDb } from './db.js';
import { AuthorizationService } from './authz.js';
import type { EffectiveScope, GraphEdge, GraphNode } from '../shared/types.js';

interface GraphOptions {
  rootId?: string;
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

function entityVisible(scope: EffectiveScope, row: Record<string, unknown>): boolean {
  return AuthorizationService.canRead(scope, {
    tenantId: String(row.tenant_id), projectId: row.project_id ? String(row.project_id) : null,
    securityLabel: String(row.security_label), status: String(row.status),
  });
}

export function getGraph(scope: EffectiveScope, options: GraphOptions = {}): { nodes: GraphNode[]; edges: GraphEdge[]; truncated: boolean } {
  const db = getDb();
  const maxNodes = Math.min(Math.max(options.maxNodes || 40, 1), 120);
  const depth = Math.min(Math.max(options.depth || 2, 1), 5);
  const direction = options.direction || 'both';
  const visibleEntities = (db.prepare('SELECT * FROM entities WHERE tenant_id = ?').all(scope.tenantId) as Array<Record<string, unknown>>)
    .filter((row) => entityVisible(scope, row));
  const visibleEntityIds = new Set(visibleEntities.map((row) => String(row.id)));
  let includedIds = new Set<string>();
  if (options.rootId && visibleEntityIds.has(options.rootId)) {
    includedIds.add(options.rootId);
    let frontier = new Set([options.rootId]);
    for (let level = 0; level < depth && frontier.size; level += 1) {
      const next = new Set<string>();
      const allRelations = db.prepare('SELECT * FROM relations WHERE tenant_id = ?').all(scope.tenantId) as Array<Record<string, unknown>>;
      for (const relation of allRelations) {
        if (!AuthorizationService.canRead(scope, { tenantId: String(relation.tenant_id), securityLabel: String(relation.security_label) })) continue;
        if (options.relationTypes?.length && !options.relationTypes.includes(String(relation.type))) continue;
        if (!relationInWindow(relation, options.asOf)) continue;
        const source = String(relation.source_id);
        const target = String(relation.target_id);
        if (direction !== 'in' && frontier.has(source) && visibleEntityIds.has(target)) next.add(target);
        if (direction !== 'out' && frontier.has(target) && visibleEntityIds.has(source)) next.add(source);
      }
      next.forEach((value) => includedIds.add(value));
      frontier = next;
      if (includedIds.size >= maxNodes) break;
    }
  } else {
    visibleEntities.slice(0, maxNodes).forEach((row) => includedIds.add(String(row.id)));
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
  const edges = (db.prepare('SELECT * FROM relations WHERE tenant_id = ?').all(scope.tenantId) as Array<Record<string, unknown>>)
    .filter((row) => idSet.has(String(row.source_id)) && idSet.has(String(row.target_id)))
    .filter((row) => AuthorizationService.canRead(scope, { tenantId: String(row.tenant_id), securityLabel: String(row.security_label) }))
    .filter((row) => !options.relationTypes?.length || options.relationTypes.includes(String(row.type)))
    .filter((row) => relationInWindow(row, options.asOf))
    .map((row): GraphEdge => ({
      id: String(row.id), source: String(row.source_id), target: String(row.target_id), type: String(row.type), label: String(row.label),
      confidence: Number(row.confidence), status: String(row.status) as GraphEdge['status'], evidenceId: row.evidence_id ? String(row.evidence_id) : undefined,
    }));
  return { nodes, edges, truncated: includedIds.size > ids.length || visibleEntities.length > maxNodes };
}

export function analyzeImpact(scope: EffectiveScope, rootId: string, depth = 4): { root: GraphNode; impacted: Array<GraphNode & { depth: number; path: string[] }>; edges: GraphEdge[] } | null {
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
  return { root, impacted, edges: graph.edges };
}

export function findPath(scope: EffectiveScope, sourceId: string, targetId: string, maxDepth = 5): { nodes: GraphNode[]; edges: GraphEdge[] } | null {
  const graph = getGraph(scope, { rootId: sourceId, depth: maxDepth, maxNodes: 120 });
  const queue: string[][] = [[sourceId]];
  const visited = new Set([sourceId]);
  while (queue.length) {
    const path = queue.shift()!;
    const current = path[path.length - 1];
    if (current === targetId) {
      const nodeIds = new Set(path);
      return {
        nodes: graph.nodes.filter((node) => nodeIds.has(node.id)),
        edges: path.slice(0, -1).map((nodeId, index) => graph.edges.find((edge) =>
          (edge.source === nodeId && edge.target === path[index + 1]) || (edge.target === nodeId && edge.source === path[index + 1])))
          .filter(Boolean) as GraphEdge[],
      };
    }
    if (path.length > maxDepth) continue;
    for (const edge of graph.edges) {
      const next = edge.source === current ? edge.target : edge.target === current ? edge.source : undefined;
      if (next && !visited.has(next)) {
        visited.add(next);
        queue.push([...path, next]);
      }
    }
  }
  return null;
}
