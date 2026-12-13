import { RelationExplanation } from './relation-explanation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GraphEdge, GraphNode,ImpactMode } from '../../shared/types';
import { api } from '../api';
import { GitFork, Network, Search, ShieldCheck, X } from '../components/icons';
import { Badge, Empty, ErrorNotice, Loading, PageHeading, RefreshButton } from '../components/ui';
import { typeLabels } from '../labels';
import type { Json } from '../types';
import {entityIdentityLabels,entityIdentityLabel} from '../../shared/entity-identity';
import {ResourceDrawer,type ResourceTarget} from '../resource-drawer';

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
  const [impactMode,setImpactMode]=useState<ImpactMode>('dependency');
  const [source,setSource]=useState<ResourceTarget|null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const request = useRef(0);
  const graphSnapshot = useRef('');
  const impactRequest = useRef(0);
  const pathRequest = useRef(0);
  useEffect(() => { ++pathRequest.current; setPathResult(null); setPathBusy(false); }, [root, depth, pathTarget]);
  const controller = useRef<AbortController | null>(null);
  const resetInspector = useCallback(() => {
    ++impactRequest.current;
    setSelected(null);
    setImpact(null);
    setSource(null);
  }, []);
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
      if (graphSnapshot.current !== snapshot) resetInspector();
      graphSnapshot.current = snapshot;
    } catch (value) {
      if (current === request.current && !abort.signal.aborted) {
        resetInspector();
        setError(value instanceof Error ? value.message : '그래프를 불러오지 못했습니다.');
      }
    } finally { if (current === request.current) setLoading(false); }
  }, [root, depth, resetInspector]);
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
  const inspectImpact = async (node: GraphNode,mode:ImpactMode=impactMode) => {
    const current = ++impactRequest.current; setSelected(node); setImpact(null);setSource(null);
    try { const result = await api<Json>(`/api/v1/impact/${encodeURIComponent(node.id)}?depth=4&mode=${mode}`); if (current === impactRequest.current) setImpact(result); }
    catch (value) { if (current === impactRequest.current) { setError(value instanceof Error ? value.message : '영향 경로를 불러오지 못했습니다.'); resetInspector(); } }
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
      {pathResult && <p role="status">{pathResult.complete_within_depth === false ? '탐색 한도에 도달해 경로 유무를 확인하지 못했습니다. 시작 항목을 바꾸거나 탐색 깊이를 줄여 보세요.' : pathResult.path ? pathResult.path.nodes.map((node: Json) => node.label).join(' → ') : `선택한 ${pathResult.max_depth}단계 이내에 접근 가능한 경로가 없습니다.`}</p>}
    </section>
    {graph?.truncated && <p role="status">일부 연결만 표시하고 있습니다. 시작 항목을 바꾸거나 탐색 깊이를 줄여 확인하세요.</p>}
    {!graph ? !error && <Loading label="접근 가능한 연결을 불러오고 있습니다" /> : !graph.nodes.length ? <Empty icon={Network} title="표시할 연결 지식이 없습니다" body="문서를 수집하거나 접근 가능한 다른 시작 항목을 선택하세요." /> : <section className="graph-workspace"><div className="graph-canvas"><div className="graph-grid" />
      <svg viewBox="0 0 1000 620" role="group" aria-label="대화형 지식 그래프">{graph.edges.map((edge) => { const source = positions.get(edge.source); const target = positions.get(edge.target); if (!source || !target) return null; const mx = (source.x + target.x) / 2; const my = (source.y + target.y) / 2; return <g key={edge.id} aria-hidden="true"><line x1={source.x} y1={source.y} x2={target.x} y2={target.y} className="graph-edge" /><rect x={mx - 38} y={my - 10} width="76" height="20" rx="10" className="edge-label-bg" /><text x={mx} y={my + 4} className="edge-label">{edge.label}</text></g>; })}{graph.nodes.map((node) => { const point = positions.get(node.id)!; const isRoot = node.id === root; return <g key={node.id} className={`graph-node graph-type-${node.type.toLocaleLowerCase()} ${isRoot ? 'root' : ''} ${selected?.id === node.id ? 'selected' : ''}`} aria-label={`${node.label}, ${typeLabels[node.type] || node.type} 노드 자세히 보기`} onClick={() => inspectImpact(node)} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); void inspectImpact(node); } }} role="button" tabIndex={0}><circle cx={point.x} cy={point.y} r={isRoot ? 43 : 32} /><circle cx={point.x} cy={point.y} r={isRoot ? 47 : 36} className="node-ring" /><text x={point.x} y={point.y + 4}>{node.label.length > 12 ? `${node.label.slice(0, 11)}…` : node.label}</text><text x={point.x} y={point.y + (isRoot ? 68 : 56)} className="node-type-label">{typeLabels[node.type] || node.type} · {entityIdentityLabel(node.identityKind)}</text></g>; })}</svg>
      <div className="graph-count"><Network size={15} /> {graph.nodes.length} nodes · {graph.edges.length} relations</div></div>
      <aside className="graph-inspector"><label>분석 모드 <select aria-label="영향 분석 모드" value={impactMode} onChange={event=>{const mode=event.target.value as ImpactMode;setImpactMode(mode);if(selected)void inspectImpact(selected,mode);}}><option value="dependency">의존 영향</option><option value="related">관련 대상</option></select></label>
        {selected ? <><div className="inspector-top"><Badge tone="violet">{typeLabels[selected.type] || selected.type}</Badge><button type="button" aria-label="그래프 상세 닫기" onClick={resetInspector}><X size={16} /></button></div><h2>{selected.label}</h2><p>대상 구분: {entityIdentityLabels[selected.identityKind || 'unspecified']}</p><p>{selected.summary}</p><div className="relation-stat"><span><GitFork size={17} /> 연결</span><b>{graph.edges.filter((edge) => edge.source === selected.id || edge.target === selected.id).length}</b></div><div className="relation-stat"><span><ShieldCheck size={17} /> 상태</span><b>ACL 검증됨</b></div>
        <RelationExplanation key={selected.id} entityId={selected.id} revision={request.current} />
        <h3>{impactMode==='dependency'?'영향 가능성이 있는 의존 경로':'관련 대상'}</h3><p>{impactMode==='dependency'?'이 대상을 의존하는 쪽으로 검증된 DEPENDS_ON만 따라갑니다. 실제 장애 발생을 확정하지 않습니다.':'모든 접근 가능한 관계를 양방향으로 탐색합니다.'}</p>
        {impact?.asOf&&<p>기준 시점: {impact.asOf}</p>}
        {impact?.truncated&&<p role="status">{(impact.truncationReasons||['node_limit']).map((reason:string)=>({depth_limit:'깊이',node_limit:'노드 수',relation_scan_limit:'관계 검사량'}[reason]||'탐색')).join('·')} 제한으로 일부 경로만 표시합니다.</p>}
        {(impact?.impacted.length||0)>8&&<p>{impact?.impacted.length}개 중 가까운 8개 표시</p>}
        {!impact?<Loading label="영향을 계산하고 있습니다"/>:impact.eligibilityReason==='REGISTERED_INSTANCE_REQUIRED'?<p>의존 영향 분석에는 근거로 등록된 실제 개체가 필요합니다. 이 항목의 연결은 관련 대상 모드에서 확인하세요.</p>:impact.impacted.length?<div className="impact-list" role="list">{impact.impacted.slice(0,8).map((item:Json)=><div role="listitem" key={item.id}><span>{item.depth}</span><div><b>{item.label}</b><small>{typeLabels[item.type]||item.type} · {item.path.length-1} hop</small>
          {item.steps?.length>0&&<details><summary>단계별 관계와 근거</summary>{item.steps.map((step:Json)=><div key={step.relationId}><p>{[step.from,step.to].map(id=>[impact.root,...impact.impacted].find((node:Json)=>node.id===id)?.label||id).join(' → ')} · {step.type} 역방향</p><small>적용 기간: {step.validFrom||'시작 제한 없음'} ~ {step.validTo||'종료 제한 없음'}</small>
           {step.evidence.map((evidence:Json,index:number)=><button type="button" className="outline-button" key={evidence.evidenceId} onClick={async()=>{const current=impactRequest.current;try{const value=await api<Json>('/api/v1/evidence/'+encodeURIComponent(evidence.evidenceId));if(current===impactRequest.current)setSource({type:'document',id:value.document_id,fragmentId:value.fragment_id,title:value.document_title});}catch(value){if(current===impactRequest.current)setError((value as Error).message);}}}>근거 {index+1} · 원문 v{evidence.documentVersion}</button>)}
          </div>)}</details>}
        </div></div>)}</div>:<p className="muted">{impactMode==='dependency'?'현재 권한과 시점에서 확인되는 의존 영향 대상이 없습니다.':'접근 가능한 관련 대상이 없습니다.'}</p>}</>:<Empty icon={Network} title="노드를 선택하세요" body="노드의 근거와 최대 4단계 의존 경로 또는 관련 대상을 확인할 수 있습니다."/>}</aside>
    </section>}
    {source&&<ResourceDrawer target={source} onClose={()=>setSource(null)}/>}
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
