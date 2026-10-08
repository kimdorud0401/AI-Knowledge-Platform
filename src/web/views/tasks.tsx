import { useCallback, useEffect, useRef, useState } from 'react';
import { api, formatDate } from '../api';
import { useResource } from '../use-resource';
import { Badge, Empty, ErrorNotice, Loading, PageHeading, RefreshButton, SuccessNotice } from '../components/ui';
import { taskReportMarkdown } from '../../shared/task-report';
import type { Json } from '../types';
import './tasks.css';

const states: Record<string, string> = { queued: '대기', running: '실행 중', succeeded: '완료', failed: '실패', cancelled: '취소됨' };
const tools: Record<string, string> = { 'knowledge.ask': '조사·답변', 'knowledge.search': '자료 검색', 'document.compare_versions': '문서 비교', 'knowledge.propose_change': '지식 변경 검증' };
type Pack = { id: string; name: string; collection_id?: string | null };
function DocumentChoice({ label, value, collection, onChange }: { label: string; value: Json | null; collection?: string | null; onChange: (value: Json | null) => void }) {
  const [query, setQuery] = useState('');
  const loader = useCallback((signal: AbortSignal) => api<Json>(`/api/v1/documents?limit=50${query ? `&q=${encodeURIComponent(query)}` : ''}${collection ? `&collection=${encodeURIComponent(collection)}` : ''}`, { signal }), [query, collection]);
  const { data, loading, error, reload } = useResource(loader);
  return <fieldset className="task-document-choice"><legend>{label}</legend>
    <label>문서 제목 검색<input aria-label={`${label} 문서 제목 검색`} value={query} onChange={(event) => setQuery(event.target.value)} /></label>
    {error && <ErrorNotice message={error} onRetry={reload} />}
    <label>문서 선택<select aria-label={`${label} 문서 선택`} value={value?.id || ''} disabled={loading} onChange={(event) => onChange(data?.documents.find((document: Json) => document.id === event.target.value) || null)}>
      <option value="">문서를 선택하세요</option>{value && !data?.documents?.some((document: Json) => document.id === value.id) && <option value={value.id}>{value.title}</option>}
      {(data?.documents || []).map((document: Json) => <option key={document.id} value={document.id}>{document.title} · 현재 v{document.current_version}</option>)}
    </select></label>
    {data?.cursor && <small>제목을 검색해 50개보다 이전의 문서도 찾을 수 있습니다.</small>}
  </fieldset>;
}
function TaskForm({ packs, onCreated }: { packs: Pack[]; onCreated: () => Promise<unknown> }) {
  const [kind, setKind] = useState('research'), [query, setQuery] = useState(''), [packId, setPackId] = useState('');
  const [left, setLeft] = useState<Json | null>(null), [right, setRight] = useState<Json | null>(null);
  const [leftVersion, setLeftVersion] = useState(1), [rightVersion, setRightVersion] = useState(1);
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const pending = useRef(false), request = useRef<{ hash: string; key: string } | null>(null);
  const selectedPack = packs.find((pack) => pack.id === packId);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault(); if (pending.current) return;
    const payload = kind === 'research' ? { tool: 'knowledge.ask', args: { question: query.trim(), ...(packId ? { ontology_package_id: packId } : {}) } }
      : { tool: 'document.compare_versions', args: { left: { document_id: left!.id, version: leftVersion }, right: { document_id: right!.id, version: rightVersion } } };
    const hash = JSON.stringify(payload);
    if (request.current?.hash !== hash) request.current = { hash, key: crypto.randomUUID() };
    pending.current = true; setBusy(true); setError('');
    try { await api('/api/v1/tasks', { method: 'POST', body: JSON.stringify({ ...payload, request_key: request.current.key }) }); request.current = null; await onCreated(); }
    catch (value) { setError(value instanceof Error ? value.message : '작업을 제출하지 못했습니다. 같은 요청으로 다시 시도할 수 있습니다.'); }
    finally { pending.current = false; setBusy(false); }
  };
  return <form className="panel task-form" onSubmit={submit}>
    <h2>새 작업</h2>{error && <ErrorNotice message={error} />}
    <div className="task-form-top"><label>작업 종류<select aria-label="새 작업 종류" value={kind} disabled={busy} onChange={(event) => setKind(event.target.value)}><option value="research">자료를 조사하고 답변 정리</option><option value="comparison">두 문서·버전 비교</option></select></label>
      <label>지식 영역<select aria-label="작업 지식 영역" value={packId} disabled={busy} onChange={(event) => { setPackId(event.target.value); setLeft(null); setRight(null); }}><option value="">접근 가능한 전체</option>{packs.map((pack) => <option key={pack.id} value={pack.id}>{pack.name}</option>)}</select></label></div>
    {kind === 'research' ? <label>조사할 질문<textarea aria-label="작업 조사 질문" rows={3} value={query} disabled={busy} required maxLength={4000} placeholder="자료에서 확인하고 싶은 질문을 적으세요." onChange={(event) => setQuery(event.target.value)} /></label> : <div className="task-comparison-inputs">
      <div><DocumentChoice key={`left-${packId}`} label="이전" value={left} collection={selectedPack?.collection_id} onChange={(document) => { setLeft(document); setLeftVersion(document?.current_version || 1); }} />
        <label>이전 버전<input aria-label="작업 이전 문서 버전" type="number" min={1} max={left?.current_version || 1} value={leftVersion} disabled={busy || !left} onChange={(event) => setLeftVersion(Number(event.target.value))} /></label></div>
      <div><DocumentChoice key={`right-${packId}`} label="비교" value={right} collection={selectedPack?.collection_id} onChange={(document) => { setRight(document); setRightVersion(document?.current_version || 1); }} />
        <label>비교 버전<input aria-label="작업 비교 문서 버전" type="number" min={1} max={right?.current_version || 1} value={rightVersion} disabled={busy || !right} onChange={(event) => setRightVersion(Number(event.target.value))} /></label></div>
    </div>}
    <div className="task-submit"><p>작업은 서버에서 이어집니다. 페이지를 닫아도 결과와 근거를 나중에 확인할 수 있습니다.</p><button type="submit" className="primary-button" disabled={busy || (kind === 'research' ? !query.trim() : !left || !right)}>{busy ? '제출 중…' : '작업 시작'}</button></div>
  </form>;
}

export function TasksView({ ontologyPacks = [] }: { ontologyPacks?: Pack[] }) {
  const [status, setStatus] = useState('');
  const url = `/api/v1/tasks${status ? `?status=${status}` : ''}`;
  const loader = useCallback((signal: AbortSignal) => api<Json>(url, { signal }), [url]);
  const { data, loading, error, reload } = useResource(loader);
  const [more, setMore] = useState<Json | null>(null), [moreLoading, setMoreLoading] = useState(false);
  const [selected, setSelected] = useState<Json | null>(null), [opening, setOpening] = useState('');
  const [action, setAction] = useState(''), [actionError, setActionError] = useState(''), [notice, setNotice] = useState('');
  const resultRequest = useRef<AbortController | null>(null), pageRequest = useRef<AbortController | null>(null);
  const retries = useRef(new Map<string, string>());
  const rows: Json[] = more?.tasks || data?.tasks || [];
  const cursor = more ? more.cursor : data?.cursor;
  useEffect(() => { setMore(null); pageRequest.current?.abort(); setMoreLoading(false); }, [data, url]);
  useEffect(() => () => { resultRequest.current?.abort(); pageRequest.current?.abort(); }, []);
  useEffect(() => {
    if (more || loading || error || !data?.tasks?.some((task: Json) => ['queued','running'].includes(task.status))) return;
    const timer = setTimeout(() => { if (!document.hidden) void reload(); }, 2000);
    const resume = () => { if (!document.hidden) void reload(); };
    document.addEventListener('visibilitychange', resume);
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', resume); };
  }, [data, loading, error, reload, more]);
  const loadMore = async () => {
    if (!cursor || moreLoading) return;
    const controller = new AbortController(); pageRequest.current = controller; setMoreLoading(true);
    try { const next = await api<Json>(`${url}${url.includes('?') ? '&' : '?'}cursor=${encodeURIComponent(cursor)}`, { signal: controller.signal }); if (!controller.signal.aborted) setMore({ ...next, tasks: [...rows, ...next.tasks] }); }
    catch (value) { if (!controller.signal.aborted) setActionError(value instanceof Error ? value.message : '추가 작업을 불러오지 못했습니다.'); }
    finally { if (!controller.signal.aborted) setMoreLoading(false); }
  };
  const openResult = async (task: Json) => {
    resultRequest.current?.abort(); const controller = new AbortController(); resultRequest.current = controller;
    setOpening(task.task_id); setActionError(''); setSelected(null);
    try { const result = await api<Json>(`/api/v1/tasks/${task.task_id}/result`, { signal: controller.signal }); if (!controller.signal.aborted) setSelected(result); }
    catch (value) { if (!controller.signal.aborted) setActionError(value instanceof Error ? value.message : '결과를 불러오지 못했습니다.'); }
    finally { if (!controller.signal.aborted) setOpening(''); }
  };
  const mutate = async (task: Json, operation: 'cancel' | 'retry') => {
    if (action) return; setAction(task.task_id); setActionError(''); setNotice('');
    if (!retries.current.has(task.task_id)) retries.current.set(task.task_id, crypto.randomUUID());
    try {
      await api(`/api/v1/tasks/${task.task_id}/${operation}`, { method: 'POST', body: JSON.stringify(operation === 'retry' ? { request_key: retries.current.get(task.task_id) } : {}) });
      retries.current.delete(task.task_id); setNotice(operation === 'cancel' ? '작업을 취소했습니다.' : '새 시도를 만들었습니다. 이전 작업 이력은 보존됩니다.'); await reload();
    } catch (value) { setActionError(value instanceof Error ? value.message : '작업을 처리하지 못했습니다.'); }
    finally { setAction(''); }
  };
  const download = () => {
    if (!selected?.report) return;
    const uri = URL.createObjectURL(new Blob([taskReportMarkdown(selected.report)], { type: 'text/markdown;charset=utf-8' }));
    const anchor = document.createElement('a'); anchor.href = uri; anchor.download = '작업 결과.md'; anchor.click(); setTimeout(() => URL.revokeObjectURL(uri), 1000);
  };
  return <div className="page tasks-page"><PageHeading eyebrow="Research and automation" title="작업" description="자료 조사와 문서 비교를 실행하고, 원격 Agent의 작업 결과를 확인합니다." actions={<RefreshButton onClick={reload} loading={loading} />} />
    {error && <ErrorNotice message={error} onRetry={reload} />}{actionError && <ErrorNotice message={actionError} />}{notice && <SuccessNotice message={notice} />}
    {data?.can_submit && <TaskForm packs={ontologyPacks} onCreated={async () => { setStatus(''); setNotice('작업을 접수했습니다. 진행 상태와 결과를 아래에서 확인하세요.'); await reload(); }} />}
    <section className="panel task-history"><div className="panel-head"><h2>작업 이력</h2><label>상태<select aria-label="작업 상태 필터" value={status} onChange={(event) => setStatus(event.target.value)}><option value="">전체</option>{Object.entries(states).map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></label></div>
      {loading && <Loading label="작업 상태를 불러오고 있습니다" />}
      {!loading && !error && !rows.length && <Empty title="작업 이력이 없습니다" body="새 조사 작업을 시작하거나 원격 Agent에서 작업을 제출하세요." />}
      {rows.map((task) => <article className="task-row" key={task.task_id}><div><Badge tone={task.status === 'succeeded' ? 'green' : task.status === 'failed' ? 'red' : task.status === 'running' ? 'blue' : 'neutral'}>{task.stage === 'awaiting_approval' ? '승인 대기' : states[task.status]}</Badge><h3>{task.label || tools[task.tool] || 'Agent 작업'}</h3><p>{tools[task.tool] || task.tool} · {formatDate(task.created_at, true)} · {task.attempts}회 실행{task.retry_of ? ' · 재시도 작업' : ''}</p>{task.status === 'running' && <small>근거를 처리하고 있습니다. 완료되면 결과를 확인할 수 있습니다.</small>}</div>
        <div className="task-row-actions">{task.can_cancel && <button type="button" className="outline-button" disabled={!!action} onClick={() => void mutate(task, 'cancel')}>취소</button>}{task.can_retry && data?.can_submit && <button type="button" className="outline-button" disabled={!!action} onClick={() => void mutate(task, 'retry')}>재시도</button>}
          {!['queued','running'].includes(task.status) && <button type="button" className="outline-button" disabled={opening === task.task_id} onClick={() => void openResult(task)}>{opening === task.task_id ? '여는 중…' : '결과 보기'}</button>}</div></article>)}
      {cursor && <button type="button" className="outline-button" onClick={loadMore} disabled={moreLoading}>{moreLoading ? '불러오는 중…' : '작업 더 보기'}</button>}
    </section>
    {selected?.report && <section className="panel task-result" aria-label="선택한 작업 결과"><div className="panel-head"><h2>{selected.report.title}</h2><button type="button" className="outline-button" onClick={download}>화면 내용 내보내기</button></div><p>{selected.report.summary}</p>
      {selected.report.sections.map((section: Json, index: number) => <section key={index}><h3>{section.heading}</h3><p className="task-report-text">{section.text}</p></section>)}
      {selected.report.evidence.length > 0 && <section><h3>원문 근거</h3>{selected.report.evidence.map((evidence: Json, index: number) => <blockquote key={`${evidence.id}-${index}`}><b>{evidence.title}</b><p>{evidence.quote}</p><small>{evidence.id} · {evidence.uri}</small></blockquote>)}</section>}
      {selected.report.warnings.length > 0 && <ul>{selected.report.warnings.map((warning: string) => <li key={warning}>{warning}</li>)}</ul>}
    </section>}
  </div>;
}
