import { useCallback, useMemo, useState } from 'react';
import { api } from '../api';
import { useResource } from '../use-resource';
import { definitionLabel, definitionName, listValue, type Definition, type Vocabulary } from '../ontology-editor-model';
import { Empty, ErrorNotice, Loading, PageHeading, RefreshButton } from '../components/ui';
import './ontology-graph.css';

type Pack = { id: string; name: string; version: string };
const sources = (item: Definition) => typeof item === 'string' ? [] : listValue(item.domain ?? item.source_types ?? item.source_type ?? item.entity_types ?? item.entity_type ?? item.class ?? item.class_name);
const targets = (item: Definition) => typeof item === 'string' ? [] : listValue(item.range ?? item.target_types ?? item.target_type);
const description = (item: Definition) => typeof item === 'string' ? '' : String(item.description ?? item.comment ?? '');

export function ontologyConnections(vocabulary: Vocabulary) {
  const names = new Set((vocabulary.classes || []).map(definitionName));
  const edges: Array<{ source: string; target: string; definition: Definition }> = [];
  for (const definition of vocabulary.relation_types || []) {
    for (const source of new Set(sources(definition))) for (const target of new Set(targets(definition))) {
      if (names.has(source) && names.has(target)) edges.push({ source, target, definition });
    }
  }
  return edges;
}

export function OntologyGraphView() {
  const [packId, setPackId] = useState('');
  const catalog = useResource(useCallback((signal: AbortSignal) => api<{ packs: Pack[] }>('/api/v1/ontology/packs?available=true', { signal }), []));
  const selectedPack = catalog.data?.packs.find(pack => pack.id === packId) || catalog.data?.packs[0];
  return <div className="page ontology-graph-page">
    <PageHeading eyebrow="Ontology atlas" title="온톨로지 그래프" description="지식의 종류와 관계 방향을 살펴보고, 각 종류에 정의된 속성을 확인하세요." />
    <div className="ontology-map-toolbar"><label>자료팩 <select aria-label="시각화할 자료팩" value={selectedPack?.id || ''} onChange={event => setPackId(event.target.value)} disabled={catalog.loading}>
      {!selectedPack && <option value="">자료팩 선택</option>}{catalog.data?.packs.map(pack => <option key={pack.id} value={pack.id}>{pack.name}</option>)}
    </select></label><a className="outline-button" href="#/graph">실제 개체 연결 탐색 →</a><RefreshButton onClick={catalog.reload} loading={catalog.loading} /></div>
    {catalog.error ? <ErrorNotice message={catalog.error} onRetry={catalog.reload} /> : catalog.loading ? <Loading label="접근 가능한 자료팩을 불러오고 있습니다" /> : selectedPack
      ? <OntologyMap key={`${selectedPack.id}:${selectedPack.version}`} pack={selectedPack} />
      : <Empty title="표시할 온톨로지가 없습니다" body="접근 가능한 활성 자료팩이 필요합니다. 온톨로지 관리에서 자료팩의 상태와 접근 권한을 확인하세요." />}
  </div>;
}

function OntologyMap({ pack }: { pack: Pack }) {
  const loader = useCallback((signal: AbortSignal) => api<Vocabulary>(`/api/v1/ontology?package_id=${encodeURIComponent(pack.id)}`, { signal }), [pack.id]);
  const { data, error, loading, reload } = useResource(loader);
  const [query, setQuery] = useState('');
  const [selection, setSelection] = useState('');
  const [zoom, setZoom] = useState(1);
  const classes = data?.classes || [];
  const connections = useMemo(() => ontologyConnections(data || {}), [data]);
  const degree = new Map<string, number>();
  for (const edge of connections) for (const name of [edge.source, edge.target]) degree.set(name, (degree.get(name) || 0) + 1);
  const matches = classes.filter(item => `${definitionName(item)} ${definitionLabel(item)} ${description(item)}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
    .sort((a, b) => (degree.get(definitionName(b)) || 0) - (degree.get(definitionName(a)) || 0));
  const shown = matches.slice(0, 60);
  const requested = matches.find(item => definitionName(item) === selection);
  if (requested && !shown.includes(requested)) shown[shown.length - 1] = requested;
  const selected = shown.find(item => definitionName(item) === selection) || shown[0];
  const selectedName = selected ? definitionName(selected) : '';
  const points = new Map(shown.map((item, index) => [definitionName(item), { x: 115 + (index % 4) * 220, y: 125 + Math.floor(index / 4) * 155 }]));
  const height = Math.max(430, Math.ceil(shown.length / 4) * 155 + 80);
  const visibleEdges = connections.filter(edge => points.has(edge.source) && points.has(edge.target));
  const selectedEdges = connections.filter(edge => edge.source === selectedName || edge.target === selectedName);
  const properties = (data?.properties || []).filter(item => !sources(item).length || sources(item).includes(selectedName));
  if (error) return <ErrorNotice message={error} onRetry={reload} />;
  if (loading || !data) return <Loading label="온톨로지 구조를 불러오고 있습니다" />;
  return <>
    <div className="ontology-map-toolbar">
      <label>종류 검색 <input type="search" aria-label="온톨로지 종류 검색" placeholder="이름 또는 설명" value={query} onChange={event => setQuery(event.target.value)} /></label>
      <span>{classes.length}개 종류 · {data.relation_types?.length || 0}개 관계 정의 · {data.properties?.length || 0}개 속성</span>
      <RefreshButton onClick={reload} loading={loading} />
    </div>
    <p className="muted">{pack.name} · v{pack.version} · 공통 정의를 포함한 적용 구조입니다. 화살표는 관계의 출발 종류에서 대상 종류를 가리킵니다.</p>
    {matches.length > 60 && <p role="status">검색 결과 {matches.length}개 중 60개를 표시합니다. 검색어를 좁혀 다른 종류를 확인하세요.</p>}
    {!shown.length ? <Empty title={classes.length ? '검색 결과가 없습니다' : '정의된 종류가 없습니다'} body={classes.length ? '다른 이름이나 설명으로 검색하세요.' : '온톨로지 관리에서 종류와 관계를 정의하세요.'} /> : <div className="ontology-map-workspace">
      <section className="ontology-map-panel" aria-label="온톨로지 구조도">
        <div className="ontology-map-controls"><span>선택한 종류의 관계 강조</span><div><button type="button" aria-label="그래프 축소" disabled={zoom <= .5} onClick={() => setZoom(value => Math.max(.5, value - .25))}>−</button><button type="button" aria-label="그래프 배율 초기화" onClick={() => setZoom(1)}>{Math.round(zoom * 100)}%</button><button type="button" aria-label="그래프 확대" disabled={zoom >= 2} onClick={() => setZoom(value => Math.min(2, value + .25))}>＋</button></div></div>
        <div className="ontology-map-scroll" tabIndex={0} role="region" aria-label="그래프 스크롤 영역">
          <svg viewBox={`0 0 890 ${height}`} style={{ width: `${zoom * 100}%`, minWidth: 660 * zoom }} role="group" aria-label="종류와 관계 방향 그래프">
            <defs><marker id="ontology-map-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" /></marker></defs>
            {visibleEdges.slice(0, 300).map((edge, index) => {
              const from = points.get(edge.source)!, to = points.get(edge.target)!;
              const active = edge.source === selectedName || edge.target === selectedName;
              const bend = 35 + (index % 3) * 18;
              const path = edge.source === edge.target
                ? `M ${from.x - 35} ${from.y - 28} C ${from.x - 95} ${from.y - 95}, ${from.x + 95} ${from.y - 95}, ${from.x + 35} ${from.y - 28}`
                : from.y === to.y ? `M ${from.x} ${from.y - 28} C ${from.x} ${from.y - 65 - bend}, ${to.x} ${to.y - 65 - bend}, ${to.x} ${to.y - 28}`
                : `M ${from.x} ${from.y + 28} Q ${(from.x + to.x) / 2 + bend} ${(from.y + to.y) / 2 + bend} ${to.x} ${to.y - 28}`;
              return <g key={`${edge.source}:${edge.target}:${index}`} className={`ontology-map-edge ${active ? 'active' : ''}`}><title>{edge.source} → {definitionLabel(edge.definition)} → {edge.target}</title><path d={path} markerEnd="url(#ontology-map-arrow)" /></g>;
            })}
            {shown.map(item => { const name = definitionName(item), point = points.get(name)!; return <g key={name} className={`ontology-map-node ${name === selectedName ? 'selected' : ''}`} role="button" tabIndex={0} aria-pressed={name === selectedName} aria-label={`${definitionLabel(item)} 종류 선택`} onClick={() => setSelection(name)} onKeyDown={event => { if (['Enter', ' '].includes(event.key)) { event.preventDefault(); setSelection(name); } }}>
              <title>{definitionLabel(item)} · {name}</title><rect x={point.x - 90} y={point.y - 28} width="180" height="56" rx="10" /><text x={point.x} y={point.y - 3}>{definitionLabel(item).slice(0, 18)}</text><text className="ontology-map-name" x={point.x} y={point.y + 16}>{name.length > 23 ? `${name.slice(0, 22)}…` : name}</text>
            </g>; })}
          </svg>
        </div>
        <p className="ontology-map-foot">{shown.length}개 종류 · {Math.min(visibleEdges.length, 300)}개 연결 표시{visibleEdges.length > 300 ? ' · 연결이 많아 일부만 표시합니다. 종류 검색으로 범위를 좁히세요.' : ''}</p>
      </section>
      <aside className="ontology-map-detail" aria-label="선택한 종류 상세">
        <span className="eyebrow">선택한 종류</span><h2>{definitionLabel(selected!)}</h2><code>{selectedName}</code><p>{description(selected!) || '등록된 설명이 없습니다.'}</p>
        <h3>관계 <span>{selectedEdges.length}</span></h3>
        {selectedEdges.length ? <ul>{selectedEdges.map((edge, index) => <li key={index}><strong>{definitionLabel(edge.definition)}</strong><p>{edge.source} → {edge.target}</p><small>{description(edge.definition)}</small><button type="button" className="outline-button" onClick={() => { setQuery(''); setSelection(edge.source === selectedName ? edge.target : edge.source); }}>연결된 종류 선택</button></li>)}</ul> : <p>출발·대상 종류가 지정된 관계가 없습니다.</p>}
        <h3>속성 <span>{properties.length}</span></h3>
        {properties.length ? <ul>{properties.map((item, index) => <li key={index}><strong>{definitionLabel(item)}</strong><code>{definitionName(item)}</code><small>{typeof item === 'object' ? String(item.value_type || '형식 미지정') : '형식 미지정'}{!sources(item).length ? ' · 공통 속성' : ''}</small><p>{description(item)}</p></li>)}</ul> : <p>정의된 속성이 없습니다.</p>}
      </aside>
    </div>}
    <details className="ontology-map-definitions"><summary>모든 관계 정의 ({data.relation_types?.length || 0})</summary><p>출발·대상 종류가 지정되지 않은 관계는 연결선으로 표시하지 않습니다.</p><ul>{data.relation_types?.map((item, index) => <li key={index}><strong>{definitionLabel(item)}</strong> · {sources(item).join(', ') || '출발 종류 미지정'} → {targets(item).join(', ') || '대상 종류 미지정'}<p>{description(item)}</p></li>)}</ul></details>
  </>;
}
