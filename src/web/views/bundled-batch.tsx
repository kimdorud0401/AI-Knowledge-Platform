import { useCallback, useEffect, useRef, useState } from 'react';
import { api, formatDate } from '../api';
import { useResource } from '../use-resource';
import { ErrorNotice, RefreshButton } from '../components/ui';
import type { Json } from '../types';

const actions: Record<string, string> = { install_missing: '새로 추가된 원문 설치', update_available: '수정하지 않은 원문 갱신', delete_sources: '팩 원문 삭제', restore_deleted: '삭제한 원문 복원' };
const statuses: Record<string, string> = { pending: '남은 항목 있음', completed: '처리 완료', needs_review: '일부 실패 · 재검토 필요' };
const entryActions: Record<string, string> = { install_source: '설치', update_source: '갱신', delete_source: '삭제', restore_source: '복원' };

export function BundledBatch({ packKey, onChanged }: {packKey: string; onChanged: () => void}) {
  const url = `/api/v1/bundled-packs/${encodeURIComponent(packKey)}/batches`;
  const [action, setAction] = useState('install_missing'), [include, setInclude] = useState(false), [reason, setReason] = useState('');
  const [preview, setPreview] = useState<Json | null>(null), [batch, setBatch] = useState<Json | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [confirmed, setConfirmed] = useState(false);
  const mounted = useRef(true), pause = useRef(false), retry = useRef<{signature: string; key: string} | null>(null);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; pause.current = true; }; }, []);
  const load = useCallback((signal: AbortSignal) => api<Json>(url, { signal }), [url]);
  const { data, error: historyError, loading, reload } = useResource(load);
  const changed = () => { setPreview(null); setConfirmed(false); setError(''); };
  const reportError = (value: unknown) => { if (mounted.current) setError(value instanceof Error ? value.message : '팩 처리를 진행하지 못했습니다.'); };
  const showPreview = async () => {
    setBusy(true); setError(''); setConfirmed(false);
    try { const result = await api<Json>(`${url}/preview`, { method: 'POST', body: JSON.stringify({ action, include_customized: include }) }); if (mounted.current) setPreview(result); }
    catch (value) { reportError(value); } finally { if (mounted.current) setBusy(false); }
  };
  const execute = async (initial: Json) => {
    let current = initial; pause.current = false;
    while (mounted.current && !pause.current && current.counts.pending > 0) {
      current = await api<Json>(`${url}/${encodeURIComponent(current.id)}/run`, { method: 'POST', body: '{}' });
      if (mounted.current) { setBatch(current); onChanged(); }
    }
    if (mounted.current) void reload();
  };
  const start = async () => {
    if (!preview || busy || reason.trim().length < 5 || !confirmed) return;
    const values = { action, include_customized: include, revision: preview.revision, reason: reason.trim() }, signature = JSON.stringify(values);
    if (retry.current?.signature !== signature) retry.current = {signature, key: crypto.randomUUID()};
    setBusy(true); setError('');
    try {
      const created = await api<Json>(url, { method: 'POST', headers: {'idempotency-key': retry.current.key}, body: JSON.stringify({...values, request_key: retry.current.key}) });
      if (mounted.current) { setBatch(created); setPreview(null); await execute(created); }
    } catch (value) { reportError(value); } finally { if (mounted.current) { setBusy(false); void reload(); } }
  };
  const open = async (id: string, resume = false) => {
    setBusy(true); setError('');
    try { const current = await api<Json>(`${url}/${encodeURIComponent(id)}`); if (mounted.current) { setBatch(current); if (resume) await execute(current); } }
    catch (value) { reportError(value); } finally { if (mounted.current) setBusy(false); }
  };
  return <details className="panel bundled-batch"><summary>팩 원문 일괄 관리</summary>
    <p>현재 접근 가능한 원문을 대상으로 합니다. 사용자 Wiki 본문을 보존하고 새 원문의 신뢰는 별도로 검토합니다.</p>
    <div className="bundled-batch-controls"><label>일괄 처리 방법<select aria-label="팩 일괄 처리 방법" value={action} disabled={busy} onChange={event => { setAction(event.target.value); setInclude(false); changed(); }}>{Object.entries(actions).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
      <button className="outline-button" disabled={busy} onClick={showPreview}>처리 대상 미리보기</button></div>
    {action === 'delete_sources' && <label className="bundled-check"><input type="checkbox" aria-label="사용자가 수정한 원문도 삭제 대상에 포함" checked={include} disabled={busy} onChange={event => { setInclude(event.target.checked); changed(); }}/>사용자가 수정한 원문도 삭제 대상에 포함</label>}
    {(error || historyError) && <ErrorNotice message={error || historyError}/>}
    {preview && <section aria-label="팩 일괄 처리 미리보기">
      <h3>처리 대상 {preview.items.filter((item: Json) => item.action).length}개 · 유지 {preview.items.filter((item: Json) => !item.action).length}개</h3>
      <ul className="bundled-batch-items">{preview.items.map((item: Json) => <li key={item.entry_key}><b>{item.title}</b><span>{entryActions[item.action] || item.skip_reason}</span></li>)}</ul>
      <label>판단 근거<textarea aria-label="팩 일괄 판단 근거" value={reason} minLength={5} maxLength={2000} rows={2} disabled={busy} onChange={event => setReason(event.target.value)}/></label>
      <label className="bundled-check"><input type="checkbox" aria-label="표시한 처리 대상과 유지 항목을 확인했습니다" checked={confirmed} disabled={busy} onChange={event => setConfirmed(event.target.checked)}/>표시한 처리 대상과 유지 항목을 확인했습니다.</label>
      <button className="primary-button" onClick={start} disabled={busy || !confirmed || reason.trim().length < 5 || !preview.items.some((item: Json) => item.action)}>확인한 항목 처리</button>
    </section>}
    {batch && <section aria-label="팩 일괄 처리 결과" aria-live="polite">
      <h3>{statuses[batch.status]} · {actions[batch.action]}</h3>
      <p>반영 {batch.counts.applied} · 실패 {batch.counts.failed} · 유지 {batch.counts.skipped} · 남음 {batch.counts.pending}</p>
      <ul className="bundled-batch-items">{batch.items.map((item: Json) => <li key={item.entry_key}><b>{item.title}</b><span>{item.status === 'applied' ? '반영 완료' : item.status === 'failed' ? item.error.message : item.status === 'skipped' ? item.skip_reason : '처리 대기'}</span></li>)}</ul>
      {batch.counts.failed > 0 && <p>실패 항목은 최신 비교 내용을 확인하고 새 미리보기에서 다시 처리하세요. 성공한 항목은 이미 반영되어 있습니다.</p>}
      {batch.counts.pending > 0 && (busy ? <button className="outline-button" onClick={() => {pause.current = true;}}>현재 처리 구간 후 멈추기</button> : <button className="primary-button" onClick={() => open(batch.id, true)}>남은 항목 이어서 처리</button>)}
    </section>}
    <p className="muted">처리 결과를 항목마다 저장합니다. 화면을 닫거나 연결이 끊겨도 기록에서 남은 항목을 이어서 처리할 수 있습니다.</p>
    <div className="panel-head"><h3>내 일괄 처리 기록 · 최근 20건</h3><RefreshButton loading={loading || busy} onClick={() => { void reload(); }}/></div>
    <ul className="bundled-batch-history">{(data?.batches || []).map((item: Json) => <li key={item.id}><button className="text-button" disabled={busy} onClick={() => open(item.id)}>{formatDate(item.created_at, true)} · {actions[item.action]} · {statuses[item.status]}</button></li>)}</ul>
  </details>;
}
