import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { ArrowRight, BookOpen, Boxes, CircleHelp, Link2, UserRound } from '../components/icons';
import { Badge, Empty, ErrorNotice, handleTabKey, Loading, PageHeading, RefreshButton } from '../components/ui';
import { typeLabels } from '../labels';
import { ResourceDrawer, type ResourceTarget } from '../resource-drawer';
import type { Json } from '../types';
import { WikiMarkdown } from '../components/wiki-markdown';

export function KnowledgeView() {
  const [pages, setPages] = useState<Json[]>([]);
  const [categories, setCategories] = useState<Json[]>([]);
  const [entities, setEntities] = useState<Json[]>([]);
  const [tab, setTab] = useState<'wiki' | 'faq' | 'Project' | 'Person' | 'Process'>('wiki');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [wikiQuery, setWikiQuery] = useState('');
  const [selected, setSelected] = useState<Json | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [source, setSource] = useState<ResourceTarget | null>(null);
  const [sourceError, setSourceError] = useState('');
  const [loadingSource, setLoadingSource] = useState('');
  const sourceRequest = useRef(0);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setError(''); setSelected(null); setSource(null);
    setSourceError(''); setLoadingSource(''); ++sourceRequest.current;
    Promise.all([
      api<Json>('/api/v1/pages', { signal: controller.signal }),
      api<Json>('/api/v1/entities', { signal: controller.signal }),
      api<Json>('/api/v1/wiki-categories', { signal: controller.signal }),
    ]).then(([pageData, entityData, categoryData]) => {
      if (!controller.signal.aborted) { setPages(pageData.pages); setEntities(entityData.entities); setCategories(categoryData.categories || []); }
    }).catch((value) => {
      if (!controller.signal.aborted) setError(value instanceof Error ? value.message : '지식을 불러오지 못했습니다.');
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => { controller.abort(); ++sourceRequest.current; };
  }, [attempt]);
  const select = (item: Json | null) => {
    ++sourceRequest.current; setSelected(item); setSource(null); setSourceError(''); setLoadingSource('');
  };
  const openEvidence = async (evidenceId: string) => {
    const current = ++sourceRequest.current;
    setLoadingSource(evidenceId); setSourceError('');
    try {
      const evidence = await api<Json>(`/api/v1/evidence/${encodeURIComponent(evidenceId)}`);
      if (current === sourceRequest.current) setSource({ type: 'document', id: evidence.document_id,
        fragmentId: evidence.fragment_id, title: evidence.document_title });
    } catch (value) {
      if (current === sourceRequest.current) setSourceError(value instanceof Error ? value.message : '원문 근거를 열지 못했습니다.');
    } finally { if (current === sourceRequest.current) setLoadingSource(''); }
  };
  const normalizedWikiQuery = wikiQuery.trim().toLocaleLowerCase();
  const items = tab === 'wiki' || tab === 'faq' ? pages.filter((page) => page.page_type === tab
    && (tab !== 'wiki' || !categoryFilter || (categoryFilter === 'uncategorized' ? !page.category_id : page.category_id === categoryFilter))
    && (tab !== 'wiki' || !normalizedWikiQuery || `${page.title} ${page.summary}`.toLocaleLowerCase().includes(normalizedWikiQuery)))
    : entities.filter((entity) => entity.type === tab);
  const evidenceIds: string[] = selected?.evidence_ids || (selected?.evidence_id ? [selected.evidence_id] : []);
  return <div className="page knowledge-page">
    <PageHeading eyebrow="Knowledge" title="Wiki와 맥락" description="게시된 지식과 원문 근거를 확인합니다. 원문이 삭제되거나 재검토가 필요한 페이지는 표시하지 않습니다."
      actions={<RefreshButton loading={loading} onClick={() => setAttempt((value) => value + 1)} />} />
    <div className="content-tabs" role="tablist" aria-label="지식 유형">
      {([['wiki', 'Wiki'], ['faq', 'FAQ'], ['Project', '프로젝트'], ['Person', '사람'], ['Process', '프로세스']] as const).map(([value, label]) =>
        <button id={`knowledge-tab-${value}`} type="button" role="tab" aria-selected={tab === value} aria-controls="knowledge-panel"
          tabIndex={tab === value ? 0 : -1} className={tab === value ? 'active' : ''} onKeyDown={handleTabKey}
          onClick={() => { setTab(value); select(null); }} key={value}>{label}<span>{value === 'wiki' || value === 'faq'
            ? pages.filter((page) => page.page_type === value).length : entities.filter((entity) => entity.type === value).length}</span></button>)}
    </div>
    {tab === 'wiki' && <section className="wiki-browser-controls" aria-label="Wiki 카테고리와 검색">
      <label>카테고리<select aria-label="Wiki 카테고리별 보기" value={categoryFilter} onChange={(event) => { setCategoryFilter(event.target.value); select(null); }}><option value="">모든 카테고리</option><option value="uncategorized">미분류</option>{categories.map((category) => <option key={String(category.id)} value={String(category.id)}>{String(category.name)} · {Number(category.page_count || 0)}</option>)}</select></label>
      <label>Wiki 검색<input aria-label="Wiki 제목과 요약 검색" value={wikiQuery} onChange={(event) => { setWikiQuery(event.target.value); select(null); }} placeholder="제목이나 요약 입력" /></label>
      <span>{items.length}개 Wiki</span>
    </section>}
    {error && <ErrorNotice message={error} onRetry={() => setAttempt((value) => value + 1)} />}
    <section id="knowledge-panel" className="knowledge-layout" role="tabpanel" aria-labelledby={`knowledge-tab-${tab}`}>
      {loading ? <Loading label="접근 가능한 지식을 불러오고 있습니다" /> : error ? null :
        <div className="page-card-grid">{items.length === 0 ? <Empty icon={BookOpen} title="표시할 지식이 없습니다" body="다른 유형을 선택하거나 문서 수집과 게시 상태를 확인하세요." /> : items.map((item) =>
          <button type="button" className={`knowledge-card ${selected?.id === item.id ? 'selected' : ''}`} key={item.id} onClick={() => select(item)}>
            <div className="knowledge-card-top"><span>{tab === 'wiki' ? <BookOpen size={19} /> : tab === 'faq' ? <CircleHelp size={19} /> : tab === 'Person' ? <UserRound size={19} /> : <Boxes size={19} />}</span>
              <Badge tone="green">{item.page_type ? '게시됨' : '조회 가능'}</Badge></div>
            <h3>{item.title || item.name}</h3><p>{item.summary}</p><div><span>{tab === 'wiki' && item.category_id ? categories.find((category) => category.id === item.category_id)?.name || 'Wiki 카테고리' : item.generator_version || typeLabels[item.type]}</span><ArrowRight size={15} /></div>
          </button>)}</div>}
      <aside className="knowledge-preview">{selected ? <>
        <span className="eyebrow">{selected.page_type ? `게시된 지식${selected.category_id ? ` · ${categories.find((category) => category.id === selected.category_id)?.name || 'Wiki 카테고리'}` : ' · 미분류'}` : '관련 정보'}</span><h2>{selected.title || selected.name}</h2><p className="lead">{selected.summary}</p>
        {selected.body?.sections && <div className="section-list" role="list">{selected.body.sections.map((section: string | Json, index: number) =>
          <div role="listitem" key={index}><span>{String(index + 1).padStart(2, '0')}</span><div>{typeof section === 'string' ? <WikiMarkdown text={section} onOpen={setSource} /> : <><b>{section.heading}</b><p>{section.text || section.content}</p></>}</div></div>)}</div>}
        <div className="source-block"><Link2 size={17} /><div><b>{evidenceIds.length}개 원문 근거</b><small>{evidenceIds.length ? '아래 근거를 선택하면 해당 원문 위치를 엽니다.' : '연결된 원문 근거가 없습니다.'}</small></div></div>
        {sourceError && <ErrorNotice message={sourceError} />}
        {evidenceIds.map((evidenceId, index) => <button type="button" className="outline-button" key={evidenceId}
          disabled={Boolean(loadingSource)} onClick={() => void openEvidence(evidenceId)}>{loadingSource === evidenceId ? '근거 확인 중…' : `원문 근거 ${index + 1} 열기`}</button>)}
        {selected.generator_version && <dl><dt>생성 버전</dt><dd>{selected.generator_version}</dd><dt>원문 스냅샷</dt><dd><code>{String(selected.source_snapshot || '').slice(-14)}</code></dd><dt>상태</dt><dd>{selected.status}</dd></dl>}
      </> : !loading && !error ? <Empty icon={BookOpen} title="지식을 선택하세요" body="내용과 연결된 원문 근거를 확인할 수 있습니다." /> : null}</aside>
    </section>
    {source && <ResourceDrawer target={source} onClose={() => setSource(null)} />}
  </div>;
}
