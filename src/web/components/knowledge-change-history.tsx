import { useCallback, useEffect, useRef, useState } from 'react';
import { api, formatDate } from '../api';
import { useResource } from '../use-resource';
import { Badge, Empty, ErrorNotice, Loading, RefreshButton, SuccessNotice } from './ui';
import type { Json } from '../types';
import './knowledge-changes.css';
import './fact-verifier-settings.css';
import { KnowledgeGroundingRules } from './knowledge-grounding-rules';
import { KnowledgeChangeDetails } from './knowledge-change-details';
import {EntityRegistration} from './entity-registration';
export { explainKnowledgeChangeReason } from './knowledge-change-details';

const statusNames: Record<string, string> = { verifying: '검증 중', held: '보류', applied: '자동 반영', rejected: '거절', rolled_back: '복구됨' };

export function KnowledgeChangeHistory() {
  const [status, setStatus] = useState('');
  const url = `/api/v1/knowledge-changes${status ? `?status=${status}` : ''}`;
  const loader = useCallback((signal: AbortSignal) => api<Json>(url, { signal }), [url]);
  const { data, loading, error, reload } = useResource(loader);
  const [more, setMore] = useState<Json | null>(null);
  const [moreLoading, setMoreLoading] = useState(false);
  const [action, setAction] = useState('');
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');
  const [confirmId, setConfirmId] = useState('');
  const [showRules, setShowRules] = useState(false);
  const [showRegistration,setShowRegistration]=useState(false);
  const paging = useRef<AbortController | null>(null);
  useEffect(() => { setMore(null); setConfirmId(''); paging.current?.abort(); setMoreLoading(false); return () => paging.current?.abort(); }, [url, data]);
  const rows: Json[] = more?.changes || data?.changes || [];
  const cursor = more ? more.cursor : data?.cursor;
  const loadMore = async () => {
    if (!cursor || moreLoading) return;
    const controller = new AbortController(); paging.current = controller; setMoreLoading(true); setActionError('');
    try {
      const next = await api<Json>(`${url}${url.includes('?') ? '&' : '?'}cursor=${encodeURIComponent(cursor)}`, { signal: controller.signal });
      if (!controller.signal.aborted) setMore({ ...next, changes: [...rows, ...next.changes] });
    } catch (value) { if (!controller.signal.aborted) setActionError(value instanceof Error ? value.message : '추가 이력을 불러오지 못했습니다.'); }
    finally { if (!controller.signal.aborted) setMoreLoading(false); }
  };
  const run = async (change: Json, kind: 'retry' | 'rollback') => {
    if (action) return;
    setAction(change.id); setActionError(''); setNotice('');
    try {
      const result = await api<Json>(kind === 'rollback' ? `/api/v1/knowledge-changes/${change.id}/rollback` : '/api/v1/knowledge-changes', {
        method: 'POST', body: JSON.stringify(kind === 'rollback' ? {} : { ...change.proposal, request_key: crypto.randomUUID() }) });
      setNotice(kind === 'rollback' ? '자동 반영을 복구하고 이력을 보존했습니다.' : result.status === 'applied' ? '다시 검증한 변경을 자동 반영했습니다.' : '재검증 결과 보류되었습니다. 새 이력의 사유를 확인하세요.');
      setConfirmId(''); await reload();
    } catch (value) { setActionError(value instanceof Error ? value.message : '변경을 처리하지 못했습니다.'); }
    finally { setAction(''); }
  };
  return <section className="panel knowledge-change-history" aria-label="지식 변경 이력">
    <div className="panel-head"><div><h2>지식 변경 이력</h2><p>근거 검증을 통과한 원문·Wiki·FAQ·사실·관계는 자동 반영됩니다. 보류 사유와 이전 내용을 확인할 수 있습니다.</p></div><RefreshButton loading={loading} disabled={!!action} onClick={reload} /></div>
    <p className="verification-policy">검토된 출처와 원문을 대조하고, 의미 검토 모델이 연결되면 재서술과 상충하는 자료를 함께 검사합니다. 불확실한 내용은 보류하며 저장 직전 근거와 권한을 다시 확인합니다.</p>
    <button type="button" className="outline-button" aria-expanded={showRules} onClick={() => setShowRules(!showRules)}>문장 대응 규칙 {showRules ? '닫기' : '보기'}</button>
    {showRules && <KnowledgeGroundingRules canManage={Boolean(data?.can_manage)} />}
    {data?.can_manage&&<button type="button" className="outline-button" aria-expanded={showRegistration} onClick={()=>setShowRegistration(!showRegistration)}>원천 ID 등록 {showRegistration?'닫기':'열기'}</button>}
    {data?.can_manage&&showRegistration&&<EntityRegistration onApplied={reload}/>}
    <label className="change-filter">변경 상태<select aria-label="지식 변경 상태" value={status} disabled={!!action} onChange={(event) => setStatus(event.target.value)}><option value="">전체</option>{Object.entries(statusNames).map(([key, name]) => <option key={key} value={key}>{name}</option>)}</select></label>
    {error && <ErrorNotice message={error} onRetry={reload} />}{actionError && <ErrorNotice message={actionError} />}{notice && <SuccessNotice message={notice} />}
    {loading && <Loading label="지식 변경을 불러오고 있습니다" />}
    {!loading && !error && rows.length === 0 && <Empty title="지식 변경 이력이 없습니다" body="연결된 Agent가 근거와 함께 지식 변경을 제안하면 이곳에 기록됩니다." />}
    {!loading && rows.map((change) => <details className="knowledge-change" key={change.id}>
      <summary><Badge tone={change.status === 'applied' ? 'green' : change.status === 'held' ? 'amber' : 'neutral'}>{statusNames[change.status]}</Badge><strong>{change.after?.title || change.after?.name || change.proposal.entity?.name || change.proposal.title || change.proposal.claims[0]?.text || '지식 변경'}</strong><time>{formatDate(change.created_at, true)}</time></summary>
      <div className="change-content"><KnowledgeChangeDetails change={change} />
        {data?.can_manage && change.status === 'held' && <button type="button" className="outline-button" disabled={!!action} onClick={() => void run(change, 'retry')}>{action === change.id ? '재검증 중…' : '같은 제안 다시 검증'}</button>}
        {data?.can_manage && change.status === 'applied' && (confirmId !== change.id ? <button type="button" className="outline-button" disabled={!!action} onClick={() => setConfirmId(change.id)}>자동 반영 복구</button> : <div className="change-restore-confirm"><p>{change.before ? '반영 전 내용으로 복구합니다.' : '이번에 생성한 지식을 삭제 상태로 바꿉니다.'} 이후 다른 편집이 있으면 복구하지 않습니다.</p><button type="button" className="outline-button danger-button" disabled={!!action} onClick={() => void run(change, 'rollback')}>{action === change.id ? '복구 중…' : '복구 실행'}</button><button type="button" className="outline-button" disabled={!!action} onClick={() => setConfirmId('')}>취소</button></div>)}
      </div>
    </details>)}
    {cursor && !loading && <button type="button" className="outline-button" disabled={moreLoading} onClick={loadMore}>{moreLoading ? '불러오는 중…' : '변경 이력 더 보기'}</button>}
  </section>;
}
