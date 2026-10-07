import { useEffect, useRef, useState } from 'react';
import { documentPackExample, documentPackPrompt, type DocumentPackManifest } from '../../shared/document-packs';
import { api } from '../api';
import { ErrorNotice, SuccessNotice } from '../components/ui';
import { LoaderCircle, Sparkles, UploadCloud } from '../components/icons';
import { ResourceDrawer, type ResourceTarget } from '../resource-drawer';
import type { Json } from '../types';
import './document-packs.css';

const stateLabels: Record<string, string> = { draft: '준비됨', pending: '대기', running: '처리 중', completed: '완료', failed: '실패', partial: '일부 실패', paused: '중단됨' };
export function DocumentPacksView({ collections, categories, onChanged }: { collections: Json[]; categories: Json[]; onChanged: () => void }) {
  const [mode, setMode] = useState<'generate' | 'import'>('generate');
  const [name, setName] = useState(''); const [topic, setTopic] = useState('');
  const [outline, setOutline] = useState('시스템 개요\n설치와 구성\n일일 운영 점검\n장애 원인과 조치');
  const [collection, setCollection] = useState(collections[0]?.id || ''); const [category, setCategory] = useState('');
  const [security, setSecurity] = useState('internal'); const [json, setJson] = useState('');
  const [preview, setPreview] = useState<DocumentPackManifest | null>(null); const [selected, setSelected] = useState<string[]>([]);
  const [packs, setPacks] = useState<Json[]>([]); const [current, setCurrent] = useState<Json | null>(null);
  const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [notice, setNotice] = useState('');
  const [engine, setEngine] = useState(''); const [resource, setResource] = useState<ResourceTarget | null>(null);
  const changeRef = useRef(onChanged); changeRef.current = onChanged;
  const requestVersion = useRef(0);
  const update = (pack: Json) => { setCurrent(pack); setPacks((items) => [pack, ...items.filter((item) => item.id !== pack.id)]); };
  const refresh = async () => {
    try { const data = await api<Json>('/api/v1/document-packs'); setPacks(data.packs); setEngine(data.engine); }
    catch (e) { setError((e as Error).message); }
  };
  useEffect(() => { void refresh(); return () => { ++requestVersion.current; }; }, []);
  useEffect(() => {
    if (!current || (current.status !== 'running' && !current.items?.some((item: Json) => item.status === 'running'))) return;
    let active = true; let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const pack = await api<Json>(`/api/v1/document-packs/${current.id}`);
        if (!active) return;
        update(pack);
        if (pack.status === 'running' || pack.items.some((item: Json) => item.status === 'running')) timer = setTimeout(poll, 1500);
        else { setNotice(`${pack.completed}개 초안 완료 · ${pack.failed}개 실패. 완료된 초안은 Wiki / FAQ 탭에서 검토할 수 있습니다.`); changeRef.current(); }
      } catch (e) { if (active) setError(`진행 상황을 읽지 못했습니다. 작업은 서버에서 계속됩니다. ${(e as Error).message}`); }
    };
    timer = setTimeout(poll, 1000);
    return () => { active = false; clearTimeout(timer); };
  }, [current?.id, current?.status]);
  const invalidate = () => { setPreview(null); setSelected([]); ++requestVersion.current; setNotice(''); };
  const perform = async (action: () => Promise<void>) => {
    setBusy(true); setError(''); setNotice('');
    try { await action(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const previewPack = () => perform(async () => {
    const version = ++requestVersion.current;
    let imported: unknown;
    if (mode === 'import') {
      try { imported = JSON.parse(json.replace(/^\uFEFF/u, '')); }
      catch { throw new Error('JSON 형식이 올바르지 않습니다. 예제 형식을 확인하고 JSON 객체 하나만 입력하세요.'); }
      if (!imported || typeof imported !== 'object' || Array.isArray(imported)) throw new Error('문서 팩 JSON 객체 하나를 입력하세요.');
    }
    const manifest = mode === 'generate' ? { format: 'document-pack@1', name, topic, mode,
      collection_id: collection, category_id: category || null, security_label: security,
      documents: outline.split('\n').map((title) => title.trim()).filter(Boolean).map((title, index) => ({ key: `doc-${index + 1}`, title })) }
      : { ...imported as object, collection_id: collection, category_id: category || null };
    const result = await api<{ manifest: DocumentPackManifest }>('/api/v1/document-packs/preview', { method: 'POST', body: JSON.stringify(manifest) });
    if (version === requestVersion.current) { setPreview(result.manifest); setSelected(result.manifest.documents.map((item) => item.key)); }
  });
  const startPack = () => perform(async () => {
    if (!preview || !selected.length) return;
    const pack = await api<Json>('/api/v1/document-packs', { method: 'POST', body: JSON.stringify({ ...preview, documents: preview.documents.filter((item) => selected.includes(item.key)) }) });
    update(pack); // A failed start can be resumed from the saved pack without another insertion.
    const started = await api<Json>(`/api/v1/document-packs/${pack.id}/start`, { method: 'POST', body: '{}' });
    update(started); setNotice('팩 처리를 시작했습니다. 이 화면을 닫아도 서버에서 계속됩니다.');
  });
  const template = () => {
    const blob = new Blob([JSON.stringify({ ...documentPackExample, collection_id: collection || 'COLLECTION_ID', category_id: category || null }, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob); const link = document.createElement('a'); link.href = url; link.download = 'document-pack.json'; link.click(); URL.revokeObjectURL(url);
  };
  return <div className="document-packs">
    <section className="panel pack-intro"><div><h2>문서 팩 만들기</h2><p>주제와 목차를 정해 여러 Wiki 초안을 만들거나, AI가 작성한 JSON 팩을 한 번에 등록합니다.</p></div>
      <ol className="pack-steps" aria-label="문서 팩 등록 순서"><li>주제 또는 JSON 입력</li><li>목록 확인·선택</li><li>초안 일괄 등록</li></ol>
    </section>
    {error && <ErrorNotice message={error} />}{notice && <SuccessNotice message={notice} />}
    <div className="pack-workspace"><section className="panel pack-composer">
      <fieldset disabled={busy}><legend>팩 구성</legend>
        <div className="pack-mode"><button type="button" className={mode === 'generate' ? 'primary-button' : 'outline-button'} aria-pressed={mode === 'generate'} onClick={() => { setMode('generate'); invalidate(); }}><Sparkles size={16} /> AI로 구성</button>
          <button type="button" className={mode === 'import' ? 'primary-button' : 'outline-button'} aria-pressed={mode === 'import'} onClick={() => { setMode('import'); invalidate(); }}><UploadCloud size={16} /> JSON 팩 가져오기</button></div>
        <div className="pack-fields"><label>등록 컬렉션<select aria-label="팩 컬렉션" value={collection} onChange={(e) => { setCollection(e.target.value); invalidate(); }}><option value="">선택하세요</option>{collections.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
          <label>Wiki 카테고리<select aria-label="팩 카테고리" value={category} onChange={(e) => { setCategory(e.target.value); invalidate(); }}><option value="">미분류</option>{categories.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label></div>
        {mode === 'generate' ? <>
          <p className="pack-help">{engine === 'builtin' ? '현재 내장 근거 추출기를 사용합니다. 연결된 LLM을 설정하면 AI 문장 생성이 적용됩니다.' : engine === 'codex' ? 'Codex · GPT-6 Luna · high가 선택한 컬렉션의 원문으로 초안을 작성합니다.' : '연결된 모델이 선택한 컬렉션의 원문을 사용합니다.'} 근거가 없는 항목은 이유를 표시하며, 원문 업로드 후 재시도할 수 있습니다.</p>
          <label>팩 이름<input aria-label="팩 이름" maxLength={200} value={name} onChange={(e) => { setName(e.target.value); invalidate(); }} placeholder="예: Solaris · Oracle RAC 운영" /></label>
          <label>생성 주제<textarea aria-label="팩 생성 주제" rows={3} maxLength={4000} value={topic} onChange={(e) => { setTopic(e.target.value); invalidate(); }} placeholder="대상 시스템, 버전, 필요한 운영 범위를 입력하세요." /></label>
          <label>목차 — 한 줄에 문서 제목 하나<textarea aria-label="팩 문서 목차" rows={6} value={outline} onChange={(e) => { setOutline(e.target.value); invalidate(); }} /><small>제목별로 최대 20개 문서를 생성합니다. 목차를 자유롭게 수정하세요.</small></label>
          <label>보안 등급<select aria-label="팩 보안 등급" value={security} onChange={(e) => { setSecurity(e.target.value); invalidate(); }}><option value="public">공개</option><option value="internal">내부</option><option value="confidential">기밀</option><option value="restricted">제한</option></select></label>
        </> : <>
          <p className="pack-help">최대 100개 문서 · 전체 8MB. 컬렉션과 카테고리는 위 선택값을 적용하며, 보안 등급은 JSON의 security_label을 사용합니다. 본문은 검색에 색인되고 Wiki는 초안으로 저장됩니다.</p>
          <div className="pack-mode"><button type="button" className="outline-button" onClick={template}>JSON 예제 다운로드</button><button type="button" className="outline-button" onClick={() => void perform(async () => { await navigator.clipboard.writeText(documentPackPrompt); setNotice('외부 AI용 작성 지침을 복사했습니다. 마지막 줄에 원하는 주제를 추가하세요.'); })}>AI 작성 지침 복사</button></div>
          <label>JSON 파일<input aria-label="문서 팩 JSON 파일" type="file" accept=".json,application/json" onChange={(e) => { const file = e.target.files?.[0]; if (!file) return; invalidate(); void perform(async () => { if (file.size > 8_000_000) throw new Error('8MB 이내의 JSON 파일을 선택하세요.'); setJson((await file.text()).replace(/^\uFEFF/u, '')); }); }} /></label>
          <label>팩 JSON<textarea className="pack-json" aria-label="문서 팩 JSON" rows={12} value={json} onChange={(e) => { setJson(e.target.value); invalidate(); }} placeholder={JSON.stringify(documentPackExample, null, 2)} /></label>
        </>}
        <button type="button" className="outline-button" disabled={!collection || (mode === 'generate' ? !name.trim() || !topic.trim() || !outline.trim() : !json.trim())} onClick={() => void previewPack()}>{busy ? <LoaderCircle className="spin" size={16} /> : null} 목록 미리보기</button>
      </fieldset>
      {preview && <section className="pack-preview" aria-label="문서 팩 미리보기"><h3>{preview.name} · {preview.documents.length}개 문서</h3><p>보안 등급: {preview.security_label} · 등록할 문서를 선택하세요.</p>
        {preview.documents.map((doc) => <div className="pack-preview-item" key={doc.key}><label><input type="checkbox" aria-label={`${doc.title} 등록 선택`} checked={selected.includes(doc.key)} disabled={busy} onChange={(e) => setSelected((keys) => e.target.checked ? [...keys, doc.key] : keys.filter((key) => key !== doc.key))} />{doc.title}</label>
          {doc.markdown && <details><summary>본문 확인 · {doc.markdown.length.toLocaleString()}자</summary><pre>{doc.markdown}</pre></details>}</div>)}
        <button type="button" className="primary-button" disabled={busy || !selected.length} onClick={() => void startPack()}>{selected.length}개 초안 등록 시작</button>
      </section>}
    </section>
    <aside className="panel pack-progress" aria-label="문서 팩 처리 결과"><div className="pack-toolbar"><h2>문서 지식팩</h2><button type="button" className="outline-button" disabled={busy} onClick={() => void perform(async () => { await refresh(); if (current) update(await api<Json>(`/api/v1/document-packs/${current.id}`)); })}>새로고침</button></div>
      <p>수집한 문서는 문서 모음별 지식팩에 자동으로 반영됩니다. AI로 만든 초안은 Wiki / FAQ 탭에서 검토하고 게시를 요청하세요.</p>
      {!packs.length && <p className="pack-empty">왼쪽에서 팩을 구성하면 진행 상황이 여기에 표시됩니다.</p>}
      <div className="pack-history">{packs.map((pack) => <button type="button" key={pack.id} className={pack.id === current?.id ? 'selected' : ''} disabled={busy} onClick={() => void perform(async () => update(await api<Json>(`/api/v1/document-packs/${pack.id}`)))}><strong>{pack.name}</strong><span>{pack.automatic ? '자동 구성' : stateLabels[pack.status]} · {pack.completed}/{pack.total}</span></button>)}</div>
      {current && <section aria-label="선택한 팩 진행 상황"><h3>{current.name}</h3><progress aria-label="문서 처리 진행률" value={current.completed + current.failed} max={current.total} /><p role="status">{stateLabels[current.status]} · 완료 {current.completed} · 실패 {current.failed} · 전체 {current.total}</p>
        <ul className="pack-results">{current.items.map((item: Json) => <li key={item.key}><div><strong>{item.title}</strong><span>{stateLabels[item.status]}</span></div>{item.error && <p className="pack-item-error">{item.error}</p>}{item.unavailable ? <small>원문이 삭제되었거나 접근 권한이 변경되었습니다.</small> : item.page_id ? <button type="button" className="outline-button" onClick={() => setResource({ type: 'wiki', id: item.page_id, title: item.title, draft: true })}>Wiki 보기</button> : item.document_id && <button type="button" className="outline-button" onClick={() => setResource({ type: 'document', id: item.document_id, title: item.title })}>원문 보기</button>}</li>)}</ul>
        {current.status !== 'completed' && current.status !== 'running' && <button type="button" className="primary-button" disabled={busy || current.items.some((item: Json) => item.status === 'running')} onClick={() => void perform(async () => update(await api<Json>(`/api/v1/document-packs/${current.id}/start`, { method: 'POST', body: '{}' })))}>미완료 항목 계속 처리</button>}
        {current.status === 'running' && <button type="button" className="outline-button" disabled={busy} onClick={() => void perform(async () => update(await api<Json>(`/api/v1/document-packs/${current.id}/pause`, { method: 'POST', body: '{}' })))}>현재 문서 처리 후 중단</button>}
      </section>}
    </aside></div>
    {resource && <ResourceDrawer target={resource} onClose={() => setResource(null)} />}
  </div>;
}
