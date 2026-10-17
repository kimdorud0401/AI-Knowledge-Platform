import { useCallback, useState } from 'react';
import { api } from '../api';
import { useResource } from '../use-resource';
import { ErrorNotice, Loading, RefreshButton } from './ui';
import type { GraphifyVisualization } from '../../shared/ontology-graph';

export function downloadGraphify(value: GraphifyVisualization, format: 'html' | 'json') {
  const blob = new Blob([format === 'html' ? value.html : JSON.stringify(value.graph, null, 2)], { type: format === 'html' ? 'text/html;charset=utf-8' : 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url; link.download = `ontology-graph.${format}`;
  document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function GraphifyPanel({ packId, packName, endpoint, kind = 'ontology' }: { packId?: string; packName: string; endpoint?: string; kind?: 'ontology' | 'packs' }) {
  const loader = useCallback((signal: AbortSignal) => api<GraphifyVisualization>(endpoint || `/api/v1/ontology/graphify?package_id=${encodeURIComponent(packId || '')}`, { signal }), [endpoint, packId]);
  const { data, loading, error, reload } = useResource(loader);
  const [notice, setNotice] = useState('');
  if (error) return <ErrorNotice message={error} onRetry={reload} />;
  if (loading || !data) return <Loading label="Graphify로 온톨로지 그래프를 그리고 있습니다" />;
  const download = (format: 'html' | 'json') => {
    try { downloadGraphify(data, format); setNotice(`${format.toUpperCase()} 파일을 저장합니다. ${kind === 'packs' ? '내려받은 파일에는 접근 가능한 지식팩과 연결 근거의 문서명이 포함됩니다.' : '내려받은 파일에는 현재 자료팩의 온톨로지가 포함됩니다.'}`); }
    catch { setNotice('파일을 저장하지 못했습니다. 브라우저의 다운로드 설정을 확인하고 다시 시도하세요.'); }
  };
  return <section className="graphify-panel" aria-label={kind === 'packs' ? '전체 지식팩 Graphify 그래프' : 'Graphify 온톨로지 그래프'}>
    <div className="graphify-heading"><div><span className="eyebrow">관계 지도</span><h2>{packName}</h2><p>{data.graph.nodes.length}개 {kind === 'packs' ? '지식팩' : '종류'} · {data.graph.links.length}개 연결</p></div>
      <div className="graphify-actions"><button type="button" className="outline-button" onClick={() => download('html')}>그래프 HTML 저장</button><button type="button" className="outline-button" onClick={() => download('json')}>Graphify JSON 저장</button><RefreshButton onClick={reload} loading={loading} /></div>
    </div>
    <p className="graphify-guide">{kind === 'packs' ? '노드를 끌어 배치하고 휠로 확대하세요. 실선 화살표는 문서 참조, 방향 없는 점선은 공통 개념명입니다. 지식팩이나 연결선을 선택해 근거를 확인하세요.' : '노드를 끌어 배치하고 휠로 확대하세요. 검색창으로 종류를 찾거나 노드를 선택해 연결을 확인할 수 있습니다. 배치 변경은 온톨로지 정의에 영향을 주지 않습니다.'}</p>
    {data.unlinked_relations > 0 && <p className="graphify-warning" role="status">출발·대상 종류가 유효하지 않은 관계 정의 {data.unlinked_relations}개는 연결선에서 제외했습니다. 아래의 모든 관계 정의에서 확인하세요.</p>}
    <iframe title={`${packName} Graphify 관계 지도`} srcDoc={data.html} sandbox="allow-scripts" referrerPolicy="no-referrer" />
    <p className="graphify-foot">Graphify {data.version} · {kind === 'packs' ? '접근 가능한 현재 문서의 연결로 생성' : '등록된 종류와 관계로 생성'} · 외부 모델 호출 없음</p>
    {notice && <p className="graphify-notice" role="status">{notice}</p>}
  </section>;
}
