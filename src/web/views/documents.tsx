import React, { useEffect, useRef, useState } from 'react';
import { api, formatDate } from '../api';
import { ChevronRight, FileText, Filter, LoaderCircle, Plus, RefreshCw, UploadCloud, X, Zap } from '../components/icons';
import { Badge, ErrorNotice, IconButton, Loading, PageHeading } from '../components/ui';
import { DeleteDocumentDialog } from '../components/delete-document-dialog';
import { statusLabels } from '../labels';
import type { Json } from '../types';

export function DocumentsView() {
  const [data, setData] = useState<Json | null>(null);
  const [overview, setOverview] = useState<Json | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [selected, setSelected] = useState<Json | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [deleteOpen, setDeleteOpen] = useState(false);
  const detailRequest = useRef(0);
  const uploadPending = useRef(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const load = () => Promise.all([api<Json>('/api/v1/documents'), api<Json>('/api/v1/overview')]).then(([documents, home]) => { setData(documents); setOverview(home); }).catch((value) => setError(value.message));
  useEffect(() => { load(); }, []);
  const uploadFiles = async (files: FileList | null) => {
    if (!files?.length || uploadPending.current) return;
    uploadPending.current = true; setNotice('');
    setUploading(true); setError('');
    const form = new FormData();
    if (files.length === 1) form.append('file', files[0]); else Array.from(files).forEach((file) => form.append('files', file));
    form.append('collection_id', 'col_product'); form.append('security_label', 'internal');
    try {
      const result = await api<Json>(files.length === 1 ? '/api/v1/documents' : '/api/v1/documents/bulk', { method: 'POST', body: form });
      await load();
      if (result.failed) setError(`${result.completed}개 완료, ${result.failed}개 실패: ${result.results.filter((item: Json) => item.status === 'failed').map((item: Json) => `${item.filename}: ${item.error}`).join(' / ')}`);
      else { setUploadOpen(false); setNotice(result.status === 'duplicate' ? '이미 등록된 문서입니다.' : '문서가 등록되어 검색과 그래프에 반영됐습니다.'); }
    }
    catch (value: any) { setError(value.message); }
    finally { uploadPending.current = false; setUploading(false); if (fileRef.current) fileRef.current.value = ''; }
  };
  return <div className="page documents-page">
    <PageHeading eyebrow="Ingestion pipeline" title="문서 수집" description="원본은 해시로 불변 보관하고, 파생 Fragment와 Evidence는 언제든 재생성할 수 있습니다." actions={<button className="primary-button" onClick={() => setUploadOpen(true)}><UploadCloud size={17} /> 문서 넣기</button>} />
    {notice && <p role="status">{notice}</p>}
    {error && <ErrorNotice message={error} onRetry={load} />}
    {uploadOpen && <section className="upload-panel"><div className="upload-copy"><span className="upload-icon" aria-hidden="true"><UploadCloud size={23} /></span><div><h3>파일을 지식으로 바꾸기</h3><p>PDF, DOCX, XLSX, PPTX, HTML, Markdown, TXT, EML, 이미지, JSON과 CSV를 지원합니다.</p></div></div><label className="drop-zone"><input ref={fileRef} disabled={uploading} type="file" multiple aria-label="업로드할 파일 선택" onChange={(event) => uploadFiles(event.target.files)} accept=".pdf,.docx,.xlsx,.xls,.pptx,.html,.htm,.md,.txt,.eml,.json,.csv,.png,.jpg,.jpeg,.webp" /><span aria-hidden="true">{uploading ? <LoaderCircle className="spin" size={22} /> : <Plus size={22} />}</span><b>{uploading ? '보안 검사와 색인을 진행 중입니다' : '파일 선택 또는 여기에 놓기'}</b><small>최대 25MB · 여러 파일은 bulk 모드</small></label><button className="close-upload" type="button" aria-label="업로드 닫기" onClick={() => setUploadOpen(false)}><X size={17} /></button></section>}
    {!data || !overview ? <Loading /> : <>
      <section className="ingest-flow"><div className="flow-title"><Zap size={17} /><b>수집 계약</b></div>{['보안 검사', '불변 저장', '구조 파싱', '계층 Chunk', '이중 색인', 'Evidence 게시'].map((stage, index) => <React.Fragment key={stage}><div className="flow-stage"><span>{index + 1}</span>{stage}</div>{index < 5 && <ChevronRight size={14} />}</React.Fragment>)}</section>
      <section className="document-layout"><div className="panel document-table-panel"><div className="panel-head"><div><span className="eyebrow">Document registry</span><h2>{data.total}개 문서</h2></div><div className="mini-filter"><Filter size={14} /> 현재 권한 Scope</div></div><div className="document-table"><div className="table-head"><span>문서</span><span>Collection</span><span>상태</span><span>보안</span><span>업데이트</span><span /></div>{data.documents.map((doc: Json) => <button className={selected?.id === doc.id ? 'selected' : ''} key={doc.id} onClick={async () => {
          const request = ++detailRequest.current; setError('');
          try { const detail = await api<Json>(`/api/v1/documents/${doc.id}`); if (request === detailRequest.current) setSelected(detail); }
          catch (value) { if (request === detailRequest.current) setError(value instanceof Error ? value.message : '문서를 열지 못했습니다.'); }
        }}><span className="doc-title-cell"><i aria-hidden="true"><FileText size={17} /></i><span><b>{doc.title}</b><small>{doc.author} · v{doc.current_version}</small></span></span><span>{overview.collections.find((item: Json) => item.id === doc.collection_id)?.name || doc.collection_id}</span><span><Badge tone="green">{statusLabels[doc.status] || doc.status}</Badge></span><span><Badge tone={doc.security_label === 'public' ? 'green' : doc.security_label === 'restricted' ? 'red' : 'neutral'}>{statusLabels[doc.security_label]}</Badge></span><span>{formatDate(doc.updated_at)}</span><ChevronRight size={16} /></button>)}</div></div>
        <aside className="panel job-panel"><div className="panel-head"><div><span className="eyebrow">Pipeline jobs</span><h2>처리 이력</h2></div><RefreshCw size={16} /></div><div className="job-list" role="list">{overview.recent_jobs.map((job: Json) => <div role="listitem" key={job.id}><span className={`job-dot ${job.status}`} aria-hidden="true" /><div><b>{job.stage}</b><small>{job.id.slice(-10)} · {formatDate(job.updated_at, true)}</small><div className="job-progress" aria-hidden="true"><span style={{ width: `${job.progress * 100}%` }} /></div></div><Badge tone={job.status === 'completed' ? 'green' : job.status === 'failed' ? 'red' : 'blue'}>{statusLabels[job.status] || job.status}</Badge></div>)}</div></aside>
      </section>
    </>}
    {selected && <aside className="detail-drawer"><div className="plan-head"><div><span className="eyebrow">Document provenance</span><h2>{selected.title}</h2></div><IconButton label="닫기" onClick={() => { ++detailRequest.current; setSelected(null); }}><X size={18} /></IconButton></div><div className="detail-body"><p>{selected.summary}</p>{selected.can_delete && <button type="button" className="primary-button" onClick={() => setDeleteOpen(true)}>문서 삭제</button>}<div className="detail-grid"><div><small>Content hash</small><code>{selected.content_hash.slice(0, 18)}…</code></div><div><small>Parser</small><b>{selected.versions[0]?.parser_id}</b></div><div><small>Fragments</small><b>{selected.fragments.length}</b></div><div><small>Analyzer</small><b>{selected.fragments[0]?.analyzer_id}</b></div></div><h3>정규화 Fragment</h3>{selected.fragments.map((fragment: Json) => <div className="fragment-preview" key={fragment.id}><span>{String(fragment.ordinal + 1).padStart(2, '0')}</span><div><b>{fragment.heading || fragment.location}</b><p>{fragment.content.slice(0, 260)}{fragment.content.length > 260 ? '…' : ''}</p><small>{fragment.token_count} tokens · {fragment.analyzer_version}</small></div></div>)}</div></aside>}
    {deleteOpen && selected && <DeleteDocumentDialog document={{ id: selected.id, title: selected.title }}
      onClose={() => setDeleteOpen(false)} onDeleted={() => {
        ++detailRequest.current; setDeleteOpen(false); setSelected(null);
        setNotice('문서를 삭제하고 검색·근거 링크·그래프를 갱신했습니다.'); void load();
      }} />}
  </div>;
}
