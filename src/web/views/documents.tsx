import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api, formatDate } from '../api';
import { ChevronRight, FileText, Filter, LoaderCircle, Plus, RefreshCw, UploadCloud, X, Zap } from '../components/icons';
import { Badge, Empty, ErrorNotice, IconButton, Loading, PageHeading, RefreshButton, SuccessNotice } from '../components/ui';
import { DeleteDocumentDialog } from '../components/delete-document-dialog';
import { DocumentVersionTools } from '../components/document-version-tools';
import { SourceProvenance } from '../components/source-provenance';
import { statusLabels } from '../labels';
import type { Json } from '../types';

import { useResource } from '../use-resource';

export function DocumentsView() {
  const [filterCollection, setFilterCollection] = useState('');
  const [filterTitle, setFilterTitle] = useState('');
  const [queryTitle, setQueryTitle] = useState('');
  const [more, setMore] = useState<Json | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const moreRequest = useRef<AbortController | null>(null);
  const query = new URLSearchParams();
  if (filterCollection) query.set('collection', filterCollection);
  if (queryTitle) query.set('q', queryTitle);
  const listUrl = `/api/v1/documents${query.size ? `?${query}` : ''}`;
  const loadDocuments = useCallback(async (signal: AbortSignal) => {
    const [documents, overview] = await Promise.all([api<Json>(listUrl, { signal }), api<Json>('/api/v1/overview', { signal })]);
    return { documents, overview };
  }, [listUrl]);
  const { data: resource, loading, error: loadError, reload } = useResource(loadDocuments);
  const data = more || resource?.documents; const overview = resource?.overview;
  const [collectionId, setCollectionId] = useState('');
  const [securityLabel, setSecurityLabel] = useState('internal');
  const uploadCollection = collectionId || overview?.collections[0]?.id || '';
  const [uploading, setUploading] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [selected, setSelected] = useState<Json | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [deleteOpen, setDeleteOpen] = useState(false);
  const detailRequest = useRef(0);
  const uploadPending = useRef(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const load = () => { setError(''); moreRequest.current?.abort(); setLoadingMore(false); setMore(null); return reload(); };
  useEffect(() => { moreRequest.current?.abort(); setLoadingMore(false); setMore(null); }, [listUrl, resource]);
  useEffect(() => () => moreRequest.current?.abort(), []);
  const loadMore = async () => {
    if (!data?.cursor || loadingMore) return;
    const controller = new AbortController(); moreRequest.current?.abort(); moreRequest.current = controller;
    setLoadingMore(true); setError('');
    try {
      const next = await api<Json>(`${listUrl}${listUrl.includes('?') ? '&' : '?'}cursor=${encodeURIComponent(data.cursor)}`, { signal: controller.signal });
      if (!controller.signal.aborted) {
        const seen = new Set(data.documents.map((doc: Json) => doc.id));
        setMore({ ...next, documents: [...data.documents, ...next.documents.filter((doc: Json) => !seen.has(doc.id))] });
      }
    } catch (value) { if (!controller.signal.aborted) setError(value instanceof Error ? value.message : '다음 문서 목록을 불러오지 못했습니다.'); }
    finally { if (!controller.signal.aborted) setLoadingMore(false); }
  };
  useEffect(() => () => { ++detailRequest.current; }, []);
  const uploadFiles = async (files: FileList | null) => {
    if (!files?.length || !uploadCollection || uploadPending.current) return;
    uploadPending.current = true; setNotice('');
    setUploading(true); setError('');
    const form = new FormData();
    if (files.length === 1) form.append('file', files[0]); else Array.from(files).forEach((file) => form.append('files', file));
    form.append('collection_id', uploadCollection); form.append('security_label', securityLabel);
    try {
      const result = await api<Json>(files.length === 1 ? '/api/v1/documents' : '/api/v1/documents/bulk', { method: 'POST', body: form });
      const refreshed = await load();
      if (result.failed) setError(`${result.completed}개 완료, ${result.failed}개 실패: ${result.results.filter((item: Json) => item.status === 'failed').map((item: Json) => `${item.filename}: ${item.error}`).join(' / ')}`);
      else { setUploadOpen(false); setNotice(!refreshed ? '업로드는 처리했지만 목록을 갱신하지 못했습니다. 새로고침으로 결과를 확인하세요.' : result.status === 'duplicate' ? '이미 등록된 문서입니다.' : '문서가 등록되어 검색과 그래프에 반영됐습니다.'); }
    }
    catch (value: any) { setError(value.message); }
    finally { uploadPending.current = false; setUploading(false); if (fileRef.current) fileRef.current.value = ''; }
  };
  return <div className="page documents-page">
    <PageHeading eyebrow="Ingestion pipeline" title="문서 수집" description="문서를 업로드하고 처리 상태와 원문 근거를 확인합니다." actions={<><RefreshButton onClick={load} loading={loading} disabled={uploading} /><button className="primary-button" disabled={loading || uploading} onClick={() => setUploadOpen(true)}><UploadCloud size={17} /> 문서 업로드</button></>} />
    {notice && <SuccessNotice message={notice} />}
    {(error || loadError) && <ErrorNotice message={error || loadError} onRetry={load} />}
    {uploadOpen && <section className="upload-panel"><div className="upload-copy"><span className="upload-icon" aria-hidden="true"><UploadCloud size={23} /></span><div><h3>파일을 지식으로 바꾸기</h3><p>PDF, DOC, DOCX, XLSX, PPTX, HTML, Markdown, TXT, EML, 이미지, JSON과 CSV를 지원합니다.</p></div></div><div className="upload-options management-actions">
      <label>저장할 컬렉션<select aria-label="저장할 컬렉션" value={uploadCollection} disabled={uploading} onChange={(event) => setCollectionId(event.target.value)}><option value="" disabled>컬렉션 선택</option>{overview?.collections.map((collection: Json) => <option key={collection.id} value={collection.id}>{collection.name}</option>)}</select></label>
      <label>보안 등급<select aria-label="업로드 보안 등급" value={securityLabel} disabled={uploading} onChange={(event) => setSecurityLabel(event.target.value)}>{['public', 'internal', 'confidential', 'restricted'].map((value) => <option key={value} value={value}>{statusLabels[value]}</option>)}</select></label>
      {!uploadCollection && <p>업로드할 컬렉션이 없습니다. 관리자에게 접근 권한을 요청하세요.</p>}
    </div><label className="drop-zone"><input ref={fileRef} disabled={uploading || !uploadCollection} type="file" multiple aria-label="업로드할 파일 선택" onChange={(event) => uploadFiles(event.target.files)} accept=".pdf,.doc,.docx,.xlsx,.pptx,.html,.htm,.md,.markdown,.txt,.eml,.json,.csv,.png,.jpg,.jpeg,.webp" /><span aria-hidden="true">{uploading ? <LoaderCircle className="spin" size={22} /> : <Plus size={22} />}</span><b>{uploading ? '보안 검사와 색인을 진행 중입니다' : '파일 선택 또는 여기에 놓기'}</b><small>최대 25MB · 여러 파일은 bulk 모드</small></label><button className="close-upload" type="button" aria-label="업로드 닫기" disabled={uploading} onClick={() => setUploadOpen(false)}><X size={17} /></button></section>}
    {!data || !overview ? loading && <Loading label="문서와 처리 이력을 불러오고 있습니다" /> : <>
      <section className="ingest-flow"><div className="flow-title"><Zap size={17} /><b>수집 계약</b></div>{['보안 검사', '불변 저장', '구조 파싱', '계층 Chunk', '이중 색인', 'Evidence 게시'].map((stage, index) => <React.Fragment key={stage}><div className="flow-stage"><span>{index + 1}</span>{stage}</div>{index < 5 && <ChevronRight size={14} />}</React.Fragment>)}</section>
      <form className="document-list-filters" onSubmit={(event) => { event.preventDefault(); setQueryTitle(filterTitle.trim()); }}>
        <label>문서 제목<input aria-label="문서 제목 검색" value={filterTitle} onChange={(event) => setFilterTitle(event.target.value)} placeholder="제목으로 찾기" /></label>
        <label>목록 컬렉션<select value={filterCollection} onChange={(event) => setFilterCollection(event.target.value)}><option value="">접근 가능한 전체</option>{overview.collections.map((collection: Json) => <option key={collection.id} value={collection.id}>{collection.name}</option>)}</select></label>
        <button type="submit" className="outline-button" disabled={loading}>목록 검색</button>
      </form>
      <section className="document-layout"><div className="panel document-table-panel"><div className="panel-head"><div><span className="eyebrow">Document registry</span><h2>{data.total}개 문서</h2></div><div className="mini-filter"><Filter size={14} /> 현재 권한 Scope</div></div><div className="document-table"><div className="table-head"><span>문서</span><span>Collection</span><span>상태</span><span>보안</span><span>업데이트</span><span /></div>{data.documents.map((doc: Json) => <button className={selected?.id === doc.id ? 'selected' : ''} key={doc.id} onClick={async () => {
          const request = ++detailRequest.current; setError('');
          try { const detail = await api<Json>(`/api/v1/documents/${doc.id}`); if (request === detailRequest.current) setSelected(detail); }
          catch (value) { if (request === detailRequest.current) setError(value instanceof Error ? value.message : '문서를 열지 못했습니다.'); }
        }}><span className="doc-title-cell"><i aria-hidden="true"><FileText size={17} /></i><span><b>{doc.title}</b><small>{doc.author} · v{doc.current_version}</small></span></span><span>{overview.collections.find((item: Json) => item.id === doc.collection_id)?.name || doc.collection_id}</span><span><Badge tone="green">{statusLabels[doc.status] || doc.status}</Badge></span><span><Badge tone={doc.security_label === 'public' ? 'green' : doc.security_label === 'restricted' ? 'red' : 'neutral'}>{statusLabels[doc.security_label]}</Badge></span><span>{formatDate(doc.updated_at)}</span><ChevronRight size={16} /></button>)}</div>{data.cursor && <div className="results-pagination"><span role="status">{data.total}개 중 {data.documents.length}개 표시</span><button className="outline-button" disabled={loading || loadingMore} onClick={loadMore}>{loadingMore ? '불러오는 중…' : '문서 더 보기'}</button></div>}{data.documents.length === 0 && <Empty title="등록된 문서가 없습니다" body="접근 가능한 컬렉션에 문서를 업로드하면 검색과 지식 그래프에 반영됩니다." />}</div>
        <aside className="panel job-panel"><div className="panel-head"><div><span className="eyebrow">Pipeline jobs</span><h2>처리 이력</h2></div><RefreshCw size={16} /></div><div className="job-list" role="list">{overview.recent_jobs.map((job: Json) => <div role="listitem" key={job.id}><span className={`job-dot ${job.status}`} aria-hidden="true" /><div><b>{job.stage}</b><small>{job.id.slice(-10)} · {formatDate(job.updated_at, true)}</small><div className="job-progress" aria-hidden="true"><span style={{ width: `${job.progress * 100}%` }} /></div></div><Badge tone={job.status === 'completed' ? 'green' : job.status === 'failed' ? 'red' : 'blue'}>{statusLabels[job.status] || job.status}</Badge></div>)}</div>{overview.recent_jobs.length === 0 && <Empty title="처리 이력이 없습니다" body="문서를 업로드하면 진행 상태가 표시됩니다." />}</aside>
      </section>
    </>}
    {selected && <aside className="detail-drawer"><div className="plan-head"><div><span className="eyebrow">Document provenance</span><h2>{selected.title}</h2></div><IconButton label="닫기" onClick={() => { ++detailRequest.current; setSelected(null); }}><X size={18} /></IconButton></div><div className="detail-body"><p>{selected.summary}</p>{selected.can_delete && <button type="button" className="outline-button danger-button" onClick={() => setDeleteOpen(true)}>문서 삭제</button>}<div className="detail-grid"><div><small>Content hash</small><code>{selected.content_hash.slice(0, 18)}…</code></div><div><small>Parser</small><b>{selected.versions[0]?.parser_id}</b></div><div><small>Fragments</small><b>{selected.fragments.length}</b></div><div><small>Analyzer</small><b>{selected.fragments[0]?.analyzer_id}</b></div></div><DocumentVersionTools key={selected.id} document={selected} onUpdated={async (message) => {
          const selectedId = selected.id; const request = ++detailRequest.current;
          setNotice(message); await load();
          const detail = await api<Json>(`/api/v1/documents/${selectedId}`);
          if (request === detailRequest.current) setSelected(detail);
        }} /><SourceProvenance key={`${selected.id}-${selected.current_version}`} document={selected} /><h3>현재 버전의 원문 조각</h3>{selected.fragments.map((fragment: Json) => <div className="fragment-preview" key={fragment.id}><span>{String(fragment.ordinal + 1).padStart(2, '0')}</span><div><b>{fragment.heading || fragment.location}</b><p>{fragment.content.slice(0, 260)}{fragment.content.length > 260 ? '…' : ''}</p><small>{fragment.token_count} tokens · {fragment.analyzer_version}</small></div></div>)}</div></aside>}
    {deleteOpen && selected && <DeleteDocumentDialog document={{ id: selected.id, title: selected.title }}
      onClose={() => setDeleteOpen(false)} onDeleted={() => {
        ++detailRequest.current; setDeleteOpen(false); setSelected(null);
        setNotice('문서를 삭제하고 검색·근거 링크·그래프를 갱신했습니다.'); void load();
      }} />}
  </div>;
}
