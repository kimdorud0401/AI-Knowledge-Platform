import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, formatDate } from '../api';
import type { Json } from '../types';
import { KnowledgeChangeDetails } from './knowledge-change-details';
import { Badge, ErrorNotice } from './ui';

const resultNames: Record<string, string> = { verifying: '검증 중', held: '보류', applied: '자동 반영', rolled_back: '복구됨', rejected: '거절' };
const taskNames: Record<string, string> = { queued: '대기 중', running: '검증 중', succeeded: '검증 완료', failed: '실행 실패', cancelled: '취소됨', unavailable: '작업 기록 확인 불가' };

export function KnowledgeChangeReview({ item, disabled, onUpdate, onPending, onUnavailable }: {
  item: Json; disabled: boolean; onUpdate: (item: Json) => void; onPending: (busy: boolean) => void; onUnavailable: () => void;
}) {
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [uncertain, setUncertain] = useState(false), [pollKey, setPollKey] = useState(0);
  const request = useRef<{ revision: string; request_key: string } | null>(null), pending = useRef(false);
  const url = `/api/v1/review-queue/change/${item.id}`;
  const active = ['queued','running'].includes(item.recheck?.status);
  const fail = useCallback((value: unknown) => {
    if (value instanceof ApiError && [401,403,404].includes(value.status)) onUnavailable();
    setError(value instanceof Error ? value.message : '재검증 상태를 확인하지 못했습니다.');
  }, [onUnavailable]);
  const refresh = useCallback(async (signal?: AbortSignal) => {
    const next = await api<Json>(url, { signal });
    if (!signal?.aborted) { onUpdate(next); setError(''); }
    return next;
  }, [url, onUpdate]);
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = () => { timer = setTimeout(() => {
      void refresh(controller.signal).then(next => {
        if (!controller.signal.aborted && ['queued','running'].includes(next.recheck?.status)) poll();
      }).catch(value => { if (!controller.signal.aborted) fail(value); });
    }, 1500); };
    poll();
    return () => { clearTimeout(timer); controller.abort(); };
  }, [active, refresh, fail, pollKey]);
  const run = async (cancel = false) => {
    if (pending.current || disabled) return;
    pending.current = true; setBusy(true); onPending(true); setError('');
    try {
      if (cancel) {
        await api(`/api/v1/tasks/${item.recheck.task_id}/cancel`, { method: 'POST', body: '{}' });
        await refresh();
      } else {
        request.current ||= { revision: item.revision, request_key: crypto.randomUUID() };
        const accepted = await api<Json>(`${url}/recheck`, { method: 'POST', body: JSON.stringify(request.current) });
        request.current = null; setUncertain(false); onUpdate(accepted.item);
      }
    } catch (value) {
      if (!cancel) {
        const rejected = value instanceof ApiError && [400,401,403,404,409,413,429].includes(value.status);
        if (rejected) request.current = null;
        setUncertain(!rejected);
      }
      fail(value);
    } finally { pending.current = false; setBusy(false); onPending(false); }
  };
  return <section className="review-change" aria-label="보류된 변경 검증">
    <details open={!item.recheck?.result}><summary>최초 보류 근거와 검증 결과</summary><KnowledgeChangeDetails change={item.change} /></details>
    {item.recheck && <div className="review-recheck" aria-live="polite">
      <h3>최근 재검증</h3><p>{taskNames[item.recheck.status]} · {formatDate(item.recheck.created_at, true)}</p>
      {item.recheck.result && <><Badge tone={item.recheck.result.status === 'applied' ? 'green' : 'amber'}>{resultNames[item.recheck.result.status]}</Badge>
        <KnowledgeChangeDetails change={item.recheck.result} /></>}
      {item.recheck.result_unavailable && <p>현재 권한 또는 보존 상태로 재검증 결과를 확인할 수 없습니다.</p>}
      {item.recheck.status === 'failed' && <p>작업을 완료하지 못했습니다. 작업 기록을 확인한 뒤 다시 검증할 수 있습니다.</p>}
      {item.recheck.result?.status === 'applied' && !active && !item.recheck.applied_and_current && <p>과거 재검증에서 반영했지만 현재 지식의 버전이나 유효성이 달라졌습니다. 최신 근거와 변경 이력을 확인하세요.</p>}
      {item.automatically_resolved && <p>재검증을 통과해 지식을 자동 반영하고 이 검토 건을 마무리했습니다.</p>}
    </div>}
    {error && <ErrorNotice message={error} />}
    {uncertain && <p className="review-help">접수 여부를 확인하지 못했습니다. 아래 버튼은 같은 요청 키로 기존 작업을 확인합니다.</p>}
    <div className="review-resource-actions">
      {(item.can_recheck || uncertain) && <button type="button" className="outline-button" disabled={busy || disabled} onClick={() => void run()}>{busy ? '접수 확인 중…' : uncertain ? '재검증 요청 다시 확인' : '같은 제안 다시 검증'}</button>}
      {active && <span role="status">화면을 닫아도 재검증 작업은 계속됩니다.</span>}
      {item.recheck?.can_cancel && <button type="button" className="outline-button" disabled={busy || disabled} onClick={() => void run(true)}>재검증 취소</button>}
      <button type="button" className="outline-button" disabled={busy || disabled} onClick={() => { void refresh().then(() => setPollKey(value => value + 1)).catch(fail); }}>검증 상태 새로고침</button>
    </div>
    <p className="review-help">현재 주장과 인용 원문을 그대로 다시 검증합니다. 원문 버전·대상·내용을 바꿔야 한다면 최신 근거로 새 변경안을 제출하세요.</p>
  </section>;
}
