import { useCallback, useState } from 'react';
import type { KnowledgePackConnection, KnowledgePackGraph } from '../../shared/knowledge-pack-graph';
import { api } from '../api';
import { GraphifyPanel } from '../components/graphify-panel';
import { Empty, ErrorNotice, Loading, RefreshButton } from '../components/ui';
import { ResourceDrawer, type ResourceTarget } from '../resource-drawer';
import { useResource } from '../use-resource';

const connectionLabels = { document_reference: '문서 참조', shared_concept: '공통 개념명' };

export function KnowledgePackGraphView({ onOpenPack }: { onOpenPack: (id: string) => void }) {
  const { data, loading, error, reload } = useResource(useCallback((signal: AbortSignal) => api<KnowledgePackGraph>('/api/v1/ontology/pack-graph', { signal }), []));
  const [query, setQuery] = useState('');
  const [type, setType] = useState<KnowledgePackConnection['type'] | ''>('');
  const [selection, setSelection] = useState('');
  const [source, setSource] = useState<ResourceTarget | null>(null);
  if (error) return <ErrorNotice message={error} onRetry={reload} />;
  if (loading || !data) return <Loading label="지식팩 사이의 연결을 불러오고 있습니다" />;
  if (!data.packs.length) return <Empty title="표시할 지식팩이 없습니다" body="접근 가능한 활성 지식팩이 필요합니다. 자료팩의 상태와 접근 권한을 확인하세요." />;
  const matches = data.packs.filter(pack => `${pack.name} ${pack.description}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const selected = matches.find(pack => pack.id === selection) || matches[0];
  const connections = data.connections.filter(connection => !type || connection.type === type);
  const selectedConnections = connections.filter(connection => connection.source === selected?.id || connection.target === selected?.id);
  const packs = new Map(data.packs.map(pack => [pack.id, pack]));
  const selectPack = (id: string) => { setQuery(''); setSelection(id); };
  return <>
    <GraphifyPanel key={JSON.stringify(data)} packName="전체 지식팩 연결" endpoint="/api/v1/ontology/pack-graph/graphify" kind="packs" />
    <section className="knowledge-pack-ledger" aria-label="지식팩 연결 목록">
      <div className="knowledge-pack-ledger-heading"><div><h2>연결과 근거 살펴보기</h2><p>문서 참조는 출발 팩 → 대상 팩 방향입니다. 공통 개념명은 양쪽 팩의 탐색 연결이며, 의미의 동일성이나 인과관계를 확정하지 않습니다.</p></div><RefreshButton onClick={reload} loading={loading} /></div>
      <div className="ontology-map-toolbar">
        <label>목록 검색 <input type="search" aria-label="지식팩 목록 검색" placeholder="지식팩 이름 또는 설명" value={query} onChange={event => setQuery(event.target.value)} /></label>
        <label>관계 종류 <select aria-label="목록의 관계 종류" value={type} onChange={event => setType(event.target.value as typeof type)}><option value="">모든 관계</option><option value="document_reference">문서 참조</option><option value="shared_concept">공통 개념명</option></select></label>
        <span>{matches.length}개 지식팩 표시 · 필터는 아래 목록에 적용됩니다</span>
      </div>
      {!matches.length ? <Empty title="검색 결과가 없습니다" body="다른 지식팩 이름이나 설명으로 검색하세요." /> : <div className="knowledge-pack-workspace">
        <ul className="knowledge-pack-directory" aria-label="지식팩 목록">{matches.map(pack => {
          const count = connections.filter(connection => connection.source === pack.id || connection.target === pack.id).length;
          return <li key={pack.id}><button type="button" aria-pressed={selected?.id === pack.id} aria-label={`${pack.name} 지식팩 선택`} onClick={() => setSelection(pack.id)}><strong>{pack.name}</strong><span>문서 {pack.document_count}개 · {count ? `연결 ${count}개` : '연결 없음'}</span></button></li>;
        })}</ul>
        {selected && <article className="knowledge-pack-detail" aria-label="선택한 지식팩 연결">
          <div className="knowledge-pack-detail-heading"><div><span className="eyebrow">선택한 지식팩</span><h2>{selected.name}</h2><p>문서 {selected.document_count}개 · v{selected.version}</p></div><button type="button" className="outline-button" onClick={() => onOpenPack(selected.id)}>이 팩 내부 구조 보기 →</button></div>
          {selected.description && <p className="muted">{selected.description}</p>}
          <h3>연결 {selectedConnections.length}개</h3>
          {!selectedConnections.length ? <p className="knowledge-pack-no-connections">{type ? '선택한 종류의 연결이 없습니다. 다른 관계 종류를 선택하세요.' : '다른 지식팩과 연결된 문서 참조나 공통 개념명이 아직 없습니다.'}</p> : <ul className="knowledge-pack-connections">{selectedConnections.map(connection => <li key={connection.id}>
            <div className="knowledge-pack-connection-heading"><strong>{connectionLabels[connection.type]}</strong><span>{connection.count}{connection.type === 'shared_concept' ? '개 개념명' : '건 문서 참조'}</span></div>
            <div className="knowledge-pack-direction" aria-label="연결 방향"><button type="button" onClick={() => selectPack(connection.source)}>{packs.get(connection.source)?.name || connection.source}</button><span aria-label={connection.type === 'shared_concept' ? '양방향 연결' : '참조 대상'}>{connection.type === 'shared_concept' ? '↔' : '→'}</span><button type="button" onClick={() => selectPack(connection.target)}>{packs.get(connection.target)?.name || connection.target}</button></div>
            <p className="muted">{connection.type === 'shared_concept' ? '공통 개념명이 등장하는 양쪽 문서' : '참조하는 문서와 참조 대상 문서'} · 예시 {Math.min(connection.examples.length, 5)}개</p>
            <ul className="knowledge-pack-evidence">{connection.examples.slice(0, 5).map((example, index) => <li key={`${example.source_document_id}:${example.target_document_id}:${index}`}>
              <strong>{example.label}</strong><div><button type="button" className="outline-button" aria-label={`출발 문서 열기: ${example.source_document_title}`} onClick={() => setSource({ type: 'document', id: example.source_document_id, title: example.source_document_title })}>{example.source_document_title}</button><span aria-hidden="true">{connection.type === 'shared_concept' ? '↔' : '→'}</span><button type="button" className="outline-button" aria-label={`대상 문서 열기: ${example.target_document_title}`} onClick={() => setSource({ type: 'document', id: example.target_document_id, title: example.target_document_title })}>{example.target_document_title}</button></div>
            </li>)}</ul>
          </li>)}</ul>}
        </article>}
      </div>}
    </section>
    {source && <ResourceDrawer target={source} onClose={() => setSource(null)} />}
  </>;
}
