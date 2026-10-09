import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GraphEdge, GraphNode } from '../../shared/types';
import { api } from '../api';
import { GitFork, Network, Search, ShieldCheck, X } from '../components/icons';
import { Badge, Empty, ErrorNotice, Loading, PageHeading, RefreshButton } from '../components/ui';
import { typeLabels } from '../labels';
import type { Json } from '../types';
import {entityIdentityLabels,entityIdentityLabel} from '../../shared/entity-identity';

export function GraphView({ initialRootId = '' }: { initialRootId?: string } = {}) {
  const [graph, setGraph] = useState<{ nodes: GraphNode[]; edges: GraphEdge[]; truncated?: boolean } | null>(null);
  const [entities, setEntities] = useState<Json[]>([]);
  const [root, setRoot] = useState(initialRootId);
  const [depth, setDepth] = useState(2);
  const [pathTarget, setPathTarget] = useState('');
  const [pathResult, setPathResult] = useState<Json | null>(null);
  const [pathBusy, setPathBusy] = useState(false);
  const [selected, setSelected] = useState<GraphNode | null>(null);
  const [impact, setImpact] = useState<Json | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const request = useRef(0);
  const graphSnapshot = useRef('');
  const impactRequest = useRef(0);
  const pathRequest = useRef(0);
  useEffect(() => { ++pathRequest.current; setPathResult(null); setPathBusy(false); }, [root, depth, pathTarget]);
  const controller = useRef<AbortController | null>(null);
  const load = useCallback(async () => {
    const current = ++request.current; setLoading(true);
    controller.current?.abort();
    const abort = new AbortController(); controller.current = abort;
    try {
      const [graphData, entityData] = await Promise.all([
        api<{ nodes: GraphNode[]; edges: GraphEdge[] }>(`/api/v1/graph?root=${encodeURIComponent(root)}&depth=${depth}`, { signal: abort.signal }),
        api<Json>('/api/v1/entities', { signal: abort.signal }),
      ]);
      if (current !== request.current) return;
      if (entityData.entities.length && !entityData.entities.some((entity: Json) => entity.id === root)) {
        setRoot(String(entityData.entities[0].id));
      }
      setGraph(graphData); setEntities(entityData.entities); setError('');
      const snapshot = JSON.stringify(graphData);
      if (graphSnapshot.current !== snapshot) { ++impactRequest.current; setSelected(null); setImpact(null); }
      graphSnapshot.current = snapshot;
    } catch (value) {
      if (current === request.current && !abort.signal.aborted) setError(value instanceof Error ? value.message : '그래프를 불러오지 못했습니다.');
    } finally { if (current === request.current) setLoading(false); }
  }, [root, depth]);
  useEffect(() => {
    void load();
    const refresh = () => { if (document.visibilityState !== 'hidden') void load(); };
    const timer = window.setInterval(refresh, 15000);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      ++request.current; ++impactRequest.current; controller.current?.abort(); window.clearInterval(timer);
      window.removeEventListener('focus', refresh); document.removeEventListener('visibilitychange', refresh);
    };
  }, [load]);
  const positions = useMemo(() => layoutGraph(graph?.nodes || [], graph?.edges || [], root), [graph, root]);
  const inspectImpact = async (node: GraphNode) => {
    const current = ++impactRequest.current; setSelected(node); setImpact(null);
    try { const result = await api<Json>(`/api/v1/impact/${node.id}?depth=4`); if (current === impactRequest.current) setImpact(result); }
    catch (value) { if (current === impactRequest.current) { setError(value instanceof Error ? value.message : '영향 경로를 불러오지 못했습니다.'); setSelected(null); } }
  };
  return <div className="page graph-page">
    <PageHeading eyebrow="Connected knowledge" title="연결 지식" actions={<RefreshButton onClick={load} loading={loading} restartable />} description="시작 항목과 탐색 깊이를 선택해 접근 가능한 사람, 프로젝트, 문서의 연결을 확인합니다." />
    <section className="graph-toolbar"><label><Search size={15} /><select aria-label="그래프 시작 Entity" value={root} onChange={(event) => setRoot(event.target.value)}>{entities.map((entity) => <option value={entity.id} key={entity.id}>{entity.name} · {typeLabels[entity.type] || entity.type} · {entityIdentityLabel(entity.identity_kind)}</option>)}</select></label><div className="depth-control"><span>탐색 깊이</span>{[1, 2, 3, 4].map((value) => <button type="button" aria-label={`탐색 깊이 ${value}`} aria-pressed={depth === value} className={depth === value ? 'active' : ''} onClick={() => setDepth(value)} key={value}>{value}</button>)}</div><div className="graph-legend"><span><i className="node-project" aria-hidden="true" /> 프로젝트</span><span><i className="node-person" aria-hidden="true" /> 사람</span><span><i className="node-rule" aria-hidden="true" /> 규정·결정</span><span><i className="node-system" aria-hidden="true" /> 시스템</span></div></section>
    {error && <ErrorNotice message={error} onRetry={load} />}
    <section className="management-actions"><label>연결 경로 대상 <select aria-label="연결 경로 대상" value={pathTarget} onChange={(event) => { setPathTarget(event.target.value); setPathResult(null); }}><option value="">대상 선택</option>{entities.map((entity) => <option key={entity.id} value={entity.id}>{entity.name}</option>)}</select></label>
      <button type="button" className="outline-button" disabled={pathBusy || !root || !pathTarget} onClick={async () => {
        const pathId = ++pathRequest.current; setPathBusy(true); setError(''); setPathResult(null);
        try { const result = await api<Json>(`/api/v1/graph/path?source=${encodeURIComponent(root)}&target=${encodeURIComponent(pathTarget)}&depth=${depth}`); if (pathId === pathRequest.current) setPathResult(result); }
        catch (value) { if (pathId === pathRequest.current) setError((value as Error).message); } finally { if (pathId === pathRequest.current) setPathBusy(false); }
      }}>{pathBusy ? '경로 확인 중…' : '전체 연결에서 경로 찾기'}</button>
      {pathResult && <p role="status">{pathResult.path ? pathResult.path.nodes.map((node: Json) => node.label).join(' → ') : `선택한 ${pathResult.max_depth}단계 이내에 접근 가능한 경로가 없습니다.`}</p>}
    </section>
    {graph?.truncated && <p role="status">일부 연결만 표시하고 있습니다. 시작 항목을 바꾸거나 탐색 깊이를 줄여 확인하세요.</p>}
    {!graph ? !error && <Loading label="접근 가능한 연결을 불러오고 있습니다" /> : !graph.nodes.length ? <Empty icon={Network} title="표시할 연결 지식이 없습니다" body="문서를 수집하거나 접근 가능한 다른 시작 항목을 선택하세요." /> : <section className="graph-workspace"><div className="graph-canvas"><div className="graph-grid" />
      <svg viewBox="0 0 1000 620" role="group" aria-label="대화형 지식 그래프">{graph.edges.map((edge) => { const source = positions.get(edge.source); const target = positions.get(edge.target); if (!source || !target) return null; const mx = (source.x + target.x) / 2; const my = (source.y + target.y) / 2; return <g key={edge.id} aria-hidden="true"><line x1={source.x} y1={source.y} x2={target.x} y2={target.y} className="graph-edge" /><rect x={mx - 38} y={my - 10} width="76" height="20" rx="10" className="edge-label-bg" /><text x={mx} y={my + 4} className="edge-label">{edge.label}</text></g>; })}{graph.nodes.map((node) => { const point = positions.get(node.id)!; const isRoot = node.id === root; return <g key={node.id} className={`graph-node graph-type-${node.type.toLocaleLowerCase()} ${isRoot ? 'root' : ''} ${selected?.id === node.id ? 'selected' : ''}`} aria-label={`${node.label}, ${typeLabels[node.type] || node.type} 노드 자세히 보기`} onClick={() => inspectImpact(node)} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); void inspectImpact(node); } }} role="button" tabIndex={0}><circle cx={point.x} cy={point.y} r={isRoot ? 43 : 32} /><circle cx={point.x} cy={point.y} r={isRoot ? 47 : 36} className="node-ring" /><text x={point.x} y={point.y + 4}>{node.label.length > 12 ? `${node.label.slice(0, 11)}…` : node.label}</text><text x={point.x} y={point.y + (isRoot ? 68 : 56)} className="node-type-label">{typeLabels[node.type] || node.type} · {entityIdentityLabel(node.identityKind)}</text></g>; })}</svg>
      <div className="graph-count"><Network size={15} /> {graph.nodes.length} nodes · {graph.edges.length} relations</div></div>
      <aside className="graph-inspector">{selected ? <><div className="inspector-top"><Badge tone="violet">{typeLabels[selected.type] || selected.type}</Badge><button type="button" aria-label="그래프 상세 닫기" onClick={() => { ++impactRequest.current; setSelected(null); setImpact(null); }}><X size={16} /></button></div><h2>{selected.label}</h2><p>대상 구분: {entityIdentityLabels[selected.identityKind || 'unspecified']}</p><p>{selected.summary}</p><div className="relation-stat"><span><GitFork size={17} /> 연결</span><b>{graph.edges.filter((edge) => edge.source === selected.id || edge.target === selected.id).length}</b></div><div className="relation-stat"><span><ShieldCheck size={17} /> 상태</span><b>ACL 검증됨</b></div><h3>영향 경로</h3>{impact?.truncated && <p role="status">노드 제한으로 영향 일부만 표시합니다. 두 항목의 연결은 경로 찾기로 확인하세요.</p>}{(impact?.impacted.length || 0) > 8 && <p>{impact?.impacted.length}개 중 가까운 8개 표시</p>}{!impact ? <Loading label="영향을 계산하고 있습니다" /> : impact.impacted.length ? <div className="impact-list" role="list">{impact.impacted.slice(0, 8).map((item: Json) => <div role="listitem" key={item.id}><span>{item.depth}</span><div><b>{item.label}</b><small>{typeLabels[item.type] || item.type} · {item.path.length - 1} hop</small></div></div>)}</div> : <p className="muted">접근 가능한 하위 영향 대상이 없습니다.</p>}</> : <Empty icon={Network} title="노드를 선택하세요" body="노드의 근거와 최대 4단계 영향 경로를 확인할 수 있습니다." />}</aside>
    </section>}
  </div>;
}

function layoutGraph(nodes: GraphNode[], edges: GraphEdge[], rootId: string): Map<string, { x: number; y: number }> {
  const map = new Map<string, { x: number; y: number }>();
  const root = nodes.find((node) => node.id === rootId) || nodes[0];
  if (!root) return map;
  map.set(root.id, { x: 500, y: 300 });
  const neighbors = nodes.filter((node) => node.id !== root.id);
  neighbors.forEach((node, index) => {
    const angle = (Math.PI * 2 * index) / Math.max(neighbors.length, 1) - Math.PI / 2;
    const related = edges.some((edge) => (edge.source === root.id && edge.target === node.id) || (edge.target === root.id && edge.source === node.id));
    const radiusX = related ? 260 : 390;
    const radiusY = related ? 190 : 245;
    map.set(node.id, { x: 500 + Math.cos(angle) * radiusX, y: 300 + Math.sin(angle) * radiusY });
  });
  return map;
}
