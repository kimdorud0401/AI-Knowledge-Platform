import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { ErrorNotice, handleTabKey, Loading, PageHeading, RefreshButton, SuccessNotice } from '../components/ui';
import { LoaderCircle, UploadCloud } from '../components/icons';
import { statusLabels, typeLabels } from '../labels';
import { ResourceDrawer, type ResourceTarget } from '../resource-drawer';
import type { Json } from '../types';
import { WikiCategoriesView } from './wiki-categories';
import { DocumentPacksView } from './document-packs';
import { BundledPacksView } from './bundled-packs';

function EvidencePicker({ ids, onChange }: { ids: string[]; onChange: (ids: string[]) => void }) {
  const [query, setQuery] = useState(''); const [results, setResults] = useState<Json[]>([]); const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const [sources, setSources] = useState<Record<string, Json>>({}); const [source, setSource] = useState<ResourceTarget | null>(null);
  const sourceKey = ids.join(',');
  useEffect(() => {
    let active = true;
    void Promise.all(ids.map(async (eid) => {
      try { return [eid, await api<Json>(`/api/v1/evidence/${encodeURIComponent(eid)}`)] as const; }
      catch { return [eid, { document_title: '원문을 확인할 수 없습니다' }] as const; }
    })).then((values) => { if (active) setSources(Object.fromEntries(values)); });
    return () => { active = false; };
  }, [sourceKey]);
  const search = async () => {
    setBusy(true); setError('');
    try { const data = await api<Json>(`/api/v1/search?q=${encodeURIComponent(query)}&type=fragment`); setResults(data.results.filter((r: Json) => r.evidence)); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return <fieldset><legend>원문 근거 선택</legend><div className="management-actions"><input aria-label="근거 문서 검색" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="문서 내용이나 제목" />
    <button type="button" disabled={busy || !query.trim()} className="outline-button" onClick={() => void search()}>{busy ? '검색 중…' : '근거 검색'}</button></div>
    {error && <ErrorNotice message={error} />}
    {results.map((r) => <div key={r.id}><button type="button" className="outline-button" disabled={ids.includes(r.evidence.evidenceId)} onClick={() => onChange([...ids, r.evidence.evidenceId])}>추가: {r.title}</button><p>{r.evidence.quote.slice(0, 220)}</p></div>)}
    {ids.length ? <ul>{ids.map((eid, i) => <li key={eid}>{sources[eid]?.document_title || `연결 근거 ${i + 1}`} <button type="button" disabled={!sources[eid]?.document_id} onClick={() => setSource({ type: 'document', id: sources[eid].document_id, fragmentId: sources[eid].fragment_id, title: sources[eid].document_title })}>원문 보기</button> <button type="button" onClick={() => onChange(ids.filter((v) => v !== eid))} aria-label={`근거 ${i + 1} 제외`}>제외</button></li>)}</ul> : <p>연결된 근거가 없습니다. 검색 결과에서 추가하세요.</p>}
    {source && <ResourceDrawer target={source} onClose={() => setSource(null)} />}
  </fieldset>;
}
const blankPage = () => ({ title: '', summary: '', content: '', evidence_ids: [] as string[], page_type: 'wiki', category_id: '', id: '', revision: '', status: 'draft' });
export function ManagementView({ initialPageId = '', onInitialPageConsumed }: { initialPageId?: string; onInitialPageConsumed?: () => void } = {}) {
  const [tab, setTab] = useState('pages'); const [pages, setPages] = useState<Json[]>([]); const [relations, setRelations] = useState<Json[]>([]); const [entities, setEntities] = useState<Json[]>([]);
  const [collections, setCollections] = useState<Json[]>([]); const [categories, setCategories] = useState<Json[]>([]); const [importCollection, setImportCollection] = useState(''); const [importCategoryId, setImportCategoryId] = useState(''); const [categoryFilter, setCategoryFilter] = useState(''); const [importFiles, setImportFiles] = useState<File[]>([]);
  const importInput = useRef<HTMLInputElement>(null);
  const [types, setTypes] = useState<string[]>([]); const [page, setPage] = useState(blankPage); const [relation, setRelation] = useState<Json>({ status: 'candidate' });
  const [typeError, setTypeError] = useState('');
  const revisionRequest = useRef(0);
  const [topic, setTopic] = useState(''); const [revisions, setRevisions] = useState<Json[]>([]); const [compare, setCompare] = useState('');
  const [busy, setBusy] = useState(false); const [loading, setLoading] = useState(true); const [error, setError] = useState(''); const [notice, setNotice] = useState('');
  const load = async (showLoading = true) => {
    if (showLoading) setLoading(true); setError('');
    try {
      const [p, r, overview, categoryData] = await Promise.all([api<Json>('/api/v1/page-management'), api<Json>('/api/v1/relation-management'), api<Json>('/api/v1/overview'), api<Json>('/api/v1/wiki-categories')]);
      setPages(p.pages); setRelations(r.relations); setEntities(r.entities);
      setCategories(categoryData.categories || []);
      setCollections(overview.collections || []);
      setImportCollection((current) => overview.collections?.some((item: Json) => item.id === current) ? current : (overview.collections?.[0]?.id || ''));
    } catch (e) { setError((e as Error).message); } finally { if (showLoading) setLoading(false); }
  };
  useEffect(() => { void load(); return () => { ++revisionRequest.current; }; }, []);
  useEffect(() => {
    if (tab !== 'relations' || loading || relation.read_only_reason) return;
    let active = true;
    setTypes([]); setTypeError('');
    const query = relation.evidence_id ? `?evidence_id=${encodeURIComponent(relation.evidence_id)}` : '';
    void api<{ relation_types: string[] }>(`/api/v1/relation-management/types${query}`).then(({ relation_types }) => {
      if (!active) return;
      setTypes(relation_types);
      setRelation((current) => current.type && !relation_types.includes(current.type) ? { ...current, type: '' } : current);
    }).catch((e: Error) => { if (active) setTypeError(e.message); });
    return () => { active = false; };
  }, [tab, loading, relation.evidence_id, relation.read_only_reason]);
  useEffect(() => {
    if (!initialPageId || loading) return;
    const target = pages.find((entry) => entry.id === initialPageId);
    if (target) { setTab('pages'); void choosePage(target); }
    else setError('검토 대상 지식을 현재 권한으로 열 수 없습니다.');
    onInitialPageConsumed?.();
  }, [initialPageId, loading]);
  const choosePage = async (p: Json) => {
    const request = ++revisionRequest.current;
    setPage({ ...blankPage(), ...p, category_id: p.category_id || '', content: (p.body?.sections || []).map((s: string | Json) => typeof s === 'string' ? s : `${s.heading || ''}\n${s.text || s.content || ''}`).join('\n\n') });
    setRevisions([]); setCompare(''); setError('');
    try { const data = await api<Json>(`/api/v1/page-management/${p.id}/revisions`); if (request === revisionRequest.current) setRevisions(data.revisions); }
    catch (e) { if (request === revisionRequest.current) setError((e as Error).message); }
  };
  const perform = async (action: () => Promise<void>) => {
    setBusy(true); setError(''); setNotice('');
    try { await action(); await load(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const savePage = () => perform(async () => {
    const saved = await api<Json>(`/api/v1/page-management${page.id ? `/${page.id}` : ''}`, { method: page.id ? 'PATCH' : 'POST', body: JSON.stringify({ ...page, sections: page.content.split(/\n\s*\n/).filter((s) => s.trim()) }) });
    await choosePage(saved); setNotice('초안을 저장했습니다. 내용을 확인하고 게시 검토를 요청하세요.');
  });
  const importDocuments = async () => {
    if (!importFiles.length || !importCollection || busy) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const form = new FormData();
      importFiles.forEach((file) => form.append('files', file));
      form.append('collection_id', importCollection); form.append('security_label', 'internal');
      if (importCategoryId) form.append('category_id', importCategoryId);
      const result = await api<Json>('/api/v1/page-management/import-documents', { method: 'POST', body: form });
      await load();
      if (!result.failed) { setImportFiles([]); if (importInput.current) importInput.current.value = ''; }
      setNotice(`${result.created}개 Wiki 초안을 만들었습니다${result.duplicates ? ` · ${result.duplicates}개는 이미 가져온 파일입니다` : ''}${result.failed ? ` · ${result.failed}개 실패` : ''}. 원문은 검색 색인에 등록되며, 초안은 검토 후 게시할 수 있습니다.`);
      if (result.failed) setError(result.results.filter((item: Json) => item.status === 'failed').map((item: Json) => `${item.filename}: ${item.error}`).join(' / '));
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  const old = revisions.find((rev) => rev.id === compare)?.page;
  const visiblePages = pages.filter((item) => !categoryFilter
    || (item.page_type === 'wiki' && (categoryFilter === 'uncategorized' ? !item.category_id : item.category_id === categoryFilter)));
  return <div className="page management-page"><PageHeading eyebrow="Knowledge management" title="지식 관리" description="Wiki를 카테고리로 나눠 업로드·검색·정리하고, FAQ 초안과 근거에 연결된 관계를 관리합니다." actions={<RefreshButton onClick={() => load()} loading={loading} disabled={busy} />} />
    <div className="content-tabs" role="tablist" aria-label="지식 관리 유형">{[['pages', 'Wiki / FAQ'], ['packs', '지식팩 / AI 초안'], ['bundled', '기본 자료 업데이트'], ['categories', 'Wiki 카테고리'], ['relations', '관계 관리']].map(([value, label]) => <button type="button" role="tab" id={`management-tab-${value}`} aria-controls="management-content" aria-selected={tab === value} tabIndex={tab === value ? 0 : -1} className={tab === value ? 'active' : ''} disabled={busy} onKeyDown={handleTabKey} onClick={() => setTab(value)} key={value}>{label}</button>)}</div>
    {tab === 'pages' && <section className="panel" aria-labelledby="document-import-title"><h2 id="document-import-title">문서 일괄 가져오기</h2><p>PDF, Word(.doc/.docx), PowerPoint(.pptx), Excel(.xlsx), Markdown, HTML, TXT, EML, JSON, CSV 파일을 여러 개 선택하면 검색 색인과 근거가 연결된 Wiki 초안을 함께 만듭니다. 게시 전에는 검토가 필요합니다.</p>
      <div className="management-actions"><label>Collection<select aria-label="문서 가져오기 Collection" value={importCollection} onChange={(e) => setImportCollection(e.target.value)} disabled={busy || !collections.length}><option value="">Collection 선택</option>{collections.map((collection) => <option key={collection.id} value={collection.id}>{collection.name}</option>)}</select></label>
        <label>Wiki 카테고리<select aria-label="가져올 Wiki 카테고리" value={importCategoryId} onChange={(e) => setImportCategoryId(e.target.value)} disabled={busy}><option value="">미분류</option>{categories.map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}</select></label>
        <label>문서 파일<input ref={importInput} aria-label="Wiki로 가져올 문서 파일" type="file" accept=".pdf,.doc,.docx,.pptx,.xlsx,.md,.markdown,.html,.htm,.txt,.eml,.json,.csv" multiple disabled={busy} onChange={(e) => setImportFiles(Array.from(e.target.files || []))} /></label>
        <button className="primary-button" disabled={busy || !importFiles.length || !importCollection} onClick={() => void importDocuments()}>{busy ? <><LoaderCircle className="spin" size={16} /> 가져오는 중…</> : <><UploadCloud size={16} /> {importFiles.length ? `${importFiles.length}개 파일 가져오기` : '파일 선택'}</>}</button>
      </div></section>}
    {error && <ErrorNotice message={error} />}{notice && <SuccessNotice message={notice} />}
    <div id="management-content" role="tabpanel" aria-labelledby={`management-tab-${tab}`}>
    {tab === 'bundled' ? <BundledPacksView onChanged={()=>void load(false)} onEdit={(pageId)=>{const selected=pages.find(entry=>entry.id===pageId);if(selected){setTab('pages');void choosePage(selected);}else setError('현재 Wiki를 다시 불러온 뒤 편집하세요.');}}/> : tab === 'packs' ? loading ? <Loading label="문서 팩을 준비합니다" /> : <DocumentPacksView collections={collections} categories={categories} onChanged={() => void load(false)} /> : tab === 'categories' ? loading ? <Loading label="Wiki 카테고리를 불러옵니다" /> : <WikiCategoriesView categories={categories} onChanged={() => load(false)} /> : loading ? <Loading label="관리할 지식을 불러옵니다" /> : <div className="management-layout">
      <section className="panel management-list"><h2>{tab === 'pages' ? '페이지 목록' : '관계 목록'}</h2>
        {tab === 'pages' && <label>카테고리 필터<select aria-label="Wiki 관리 카테고리 필터" value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value)}><option value="">모든 페이지</option><option value="uncategorized">미분류 Wiki</option>{categories.map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}</select></label>}
        <button className="primary-button" disabled={busy} onClick={() => { ++revisionRequest.current; setPage({ ...blankPage(), category_id: categoryFilter !== 'uncategorized' ? categoryFilter : '' }); setRelation({ status: 'candidate' }); setRevisions([]); setCompare(''); }}>새로 만들기</button>
        {(tab === 'pages' ? visiblePages : relations).length === 0 && <p>아직 등록된 항목이 없습니다.</p>}
        {(tab === 'pages' ? visiblePages : relations).map((item) => <button className="outline-button" disabled={busy} key={item.id} onClick={() => tab === 'pages' ? void choosePage(item) : setRelation(item)}>{item.title || item.label}{item.category_id ? ` · ${categories.find((category) => category.id === item.category_id)?.name || 'Wiki 카테고리'}` : ''} · {statusLabels[item.status] || item.status}{item.stale ? ' · 근거 재검토' : ''}</button>)}
      </section>
      <section className="panel management-editor">{tab === 'pages' ? <>
        <h2>{page.id ? '페이지 편집' : '새 페이지'}</h2>
        <fieldset disabled={busy}><legend>근거 기반 초안 생성</legend><label>주제<input aria-label="초안 생성 주제" value={topic} onChange={(e) => setTopic(e.target.value)} placeholder="예: Atlas 프로젝트의 운영 원칙" /></label>
          <button className="outline-button" disabled={!topic.trim()} onClick={() => void perform(async () => { const draft = await api<Json>('/api/v1/page-management', { method: 'POST', body: JSON.stringify({ topic, page_type: page.page_type, category_id: page.category_id || null }) }); await choosePage(draft); setNotice('초안을 생성했습니다. 본문과 근거를 확인하세요.'); })}>새 초안 생성</button></fieldset>
        {page.status === 'published' && <p>저장하면 재검토를 위한 초안으로 전환되어 게시 목록에서 내려갑니다. 변경 전 내용은 버전 기록에 보관됩니다.</p>}
        {page.status === 'pending_approval' && <p>게시 검토 중입니다. 승인 화면에서 처리한 뒤 새로고침하세요.</p>}
        <fieldset disabled={busy || page.status === 'pending_approval'}><legend>내용 편집</legend>
          <label>유형<select value={page.page_type} disabled={Boolean(page.id)} onChange={(e) => setPage({ ...page, page_type: e.target.value })}><option value="wiki">Wiki</option><option value="faq">FAQ</option></select></label>
          {page.page_type === 'wiki' && <label>카테고리<select aria-label="Wiki 카테고리" value={page.category_id || ''} onChange={(e) => setPage({ ...page, category_id: e.target.value })}><option value="">미분류</option>{categories.map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}</select>{categories.length === 0 && <small>먼저 Wiki 카테고리 탭에서 카테고리를 추가하세요.</small>}</label>}
          <label>제목<input aria-label="페이지 제목" maxLength={300} value={page.title} onChange={(e) => setPage({ ...page, title: e.target.value })} /></label>
          <label>요약<textarea value={page.summary} onChange={(e) => setPage({ ...page, summary: e.target.value })} /></label>
          <label>본문 (빈 줄로 단락 구분)<textarea rows={10} value={page.content} onChange={(e) => setPage({ ...page, content: e.target.value })} /></label>
          <EvidencePicker ids={page.evidence_ids} onChange={(ids) => setPage({ ...page, evidence_ids: ids })} />
          <button className="primary-button" onClick={() => void savePage()}>초안 저장</button>
        </fieldset>
        {page.id && ['draft', 'rework'].includes(page.status) && <button className="outline-button" disabled={busy} onClick={() => void perform(async () => {
          await api(`/api/v1/page-management/${page.id}/publish`, { method: 'POST', body: JSON.stringify({ revision: page.revision }) }); setPage({ ...page, status: 'pending_approval' }); setNotice('게시 검토를 요청했습니다. 승인 메뉴에서 검토할 수 있습니다.');
        })}>저장된 내용 게시 검토 요청</button>}
        {revisions.length > 0 && <><label>비교할 저장 버전<select value={compare} onChange={(e) => setCompare(e.target.value)}><option value="">버전 선택</option>{revisions.map((rev, i) => <option key={rev.id} value={rev.id}>{revisions.length - i} · {new Date(rev.created_at).toLocaleString()} · {rev.created_by}</option>)}</select></label>
          {old && <div className="revision-compare"><section><h3>선택한 버전</h3><b>{old.title}</b><p>{old.summary}</p><pre>{JSON.stringify(old.body, null, 2)}</pre></section><section><h3>현재 편집 내용</h3><b>{page.title}</b><p>{page.summary}</p><pre>{page.content}</pre></section></div>}</>}
      </> : relation.read_only_reason ? <>
        <h2>{relation.label} · {statusLabels[relation.status] || relation.status}</h2>
        <p>{entities.find(entity => entity.id === relation.source_id)?.name} → {entities.find(entity => entity.id === relation.target_id)?.name} ({relation.type})</p>
        <p>{relation.read_only_reason}</p>
        <a href="#/ontology">자동 관계 검증으로 이동</a>
      </> : <><h2>{relation.id ? '관계 편집' : '새 관계'}</h2><fieldset disabled={busy}><legend>관계와 근거</legend>
        {(['source_id', 'target_id'] as const).map((key, i) => <label key={key}>{i ? '대상 항목' : '시작 항목'}<select value={relation[key] || ''} onChange={(e) => setRelation({ ...relation, [key]: e.target.value })}><option value="">항목 선택</option>{entities.map((entity) => <option key={entity.id} value={entity.id}>{entity.name} ({typeLabels[entity.type] || entity.type})</option>)}</select></label>)}
        <EvidencePicker ids={relation.evidence_id ? [relation.evidence_id] : []} onChange={(ids) => setRelation({ ...relation, evidence_id: ids.at(-1) || '' })} />
        {typeError && <ErrorNotice message={typeError} />}
        <label>관계 유형<select disabled={!types.length} value={relation.type || ''} onChange={(e) => setRelation({ ...relation, type: e.target.value })}><option value="">유형 선택</option>{types.map((t) => <option key={t} value={t}>{t}</option>)}</select></label>
        <label>관계 설명<input aria-label="관계 설명" value={relation.label || ''} onChange={(e) => setRelation({ ...relation, label: e.target.value })} /></label>
        <label>상태<select value={relation.status || 'candidate'} onChange={(e) => setRelation({ ...relation, status: e.target.value })}><option value="candidate">검토 후보</option><option value="approved">검수 완료 · 그래프에 반영</option><option value="deprecated">사용 중단 · 그래프에서 제외</option></select></label>
        <button className="primary-button" disabled={!relation.evidence_id || !types.includes(relation.type)} onClick={() => void perform(async () => { await api(`/api/v1/relation-management${relation.id ? `/${relation.id}` : ''}`, { method: relation.id ? 'PATCH' : 'POST', body: JSON.stringify(relation) }); setRelation({ status: 'candidate' }); setNotice('관계를 저장했습니다. 검수 완료된 관계는 연결 지식 화면에 반영됩니다.'); })}>관계 저장</button>
      </fieldset></>}</section>
    </div>}
    </div>
  </div>;
}
