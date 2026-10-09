import { useCallback, useEffect, useRef, useState } from 'react';
import { api, formatDate } from '../api';
import { useResource } from '../use-resource';
import { Badge, Empty, ErrorNotice, Loading, PageHeading, RefreshButton, SuccessNotice } from '../components/ui';
import { ResourceDrawer, type ResourceTarget } from '../resource-drawer';
import type { Json } from '../types';
import { KnowledgeChangeReview } from '../components/knowledge-change-review';
import './review-queue.css';

const kinds: Record<string, string> = { feedback: '오류 신고', gap: '답변하지 못한 질문', stale: '최신성 검토', change: '보류된 지식 변경' };
const statuses: Record<string, string> = { open: '대기', triaged: '검토 중', resolved: '해결' };
const feedbackCategories: Record<string, string> = { 'wrong-answer': '답변 오류', 'wrong-evidence': '근거 오류', 'wrong-entity': '연결 지식 오류', 'wrong-relation': '관계 오류', outdated: '최신성 확인 요청' };
function ReviewCard({ item: initialItem, replacements, onSave, onOpen, onResearch, onManage }: {
  item: Json; replacements: Json[]; onSave: () => Promise<unknown>; onOpen: (target: ResourceTarget) => void;
  onResearch: (question: string) => void; onManage: (id: string) => void;
}) {
  const [item, setItem] = useState(initialItem), [unavailable, setUnavailable] = useState(false), [rechecking, setRechecking] = useState(false);
  const [reason, setReason] = useState(''), [status, setStatus] = useState(item.status), [replacement, setReplacement] = useState('');
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const pending = useRef(false);
  const active = ['queued','running'].includes(item.recheck?.status), locked = busy || rechecking || active;
  const updateChange = useCallback((next: Json) => { setItem(next); setStatus(next.status); }, []);
  const hideChange = useCallback(() => setUnavailable(true), []);
  const stateNames = item.type === 'change' ? { ...statuses, resolved: item.recheck?.applied_and_current ? '반영 완료' : '검토 종료 · 미반영' } : statuses;
  const save = async (event: React.FormEvent) => {
    event.preventDefault(); if (pending.current || locked) return; pending.current = true; setBusy(true); setError('');
    try {
      await api(`/api/v1/review-queue/${item.type}/${item.id}`, { method: 'PATCH', body: JSON.stringify({ revision: item.revision, status, reason: reason.trim(), ...(item.type === 'stale' && status === 'resolved' ? { replacement_id: replacement } : {}) }) });
      await onSave();
    } catch (value) { setError(value instanceof Error ? value.message : '검토 결과를 저장하지 못했습니다.'); }
    finally { pending.current = false; setBusy(false); }
  };
  if (unavailable) return <article className="panel review-card"><ErrorNotice message="현재 권한 또는 보존 상태로 이 변경을 확인할 수 없습니다. 검토함을 새로고침하세요." /></article>;
  return <article className="panel review-card" aria-label={`${kinds[item.type]}: ${item.title}`}>
    <div className="review-card-heading"><span>{kinds[item.type]}</span><Badge tone={item.status === 'resolved' ? item.type === 'change' && !item.recheck?.applied_and_current ? 'neutral' : 'green' : item.status === 'triaged' ? 'blue' : 'amber'}>{stateNames[item.status]}</Badge></div>
    <h2>{item.title}</h2><p>{item.type === 'feedback' ? feedbackCategories[item.description] || item.description : item.description}</p><small>{formatDate(item.created_at, true)}</small>
    <div className="review-resource-actions">{(item.documents || []).map((document: Json) => <button type="button" key={document.id} className="outline-button" disabled={document.available === false} onClick={() => onOpen({ type: 'document', id: document.id, title: document.title })}>{document.title} · v{document.current_version}{document.available === false ? ' · 삭제됨' : ' 원문'}</button>)}
      {item.type === 'gap' && <button type="button" className="outline-button" onClick={() => onResearch(item.title)}>다시 조사하기</button>}
      {item.type === 'stale' && <button type="button" className="outline-button" onClick={() => onManage(item.id)}>지식 수정하기</button>}
      {item.type === 'feedback' && item.target_type === 'entity' && <button type="button" className="outline-button" onClick={() => onOpen({ type: 'entity', id: item.target_id, title: '신고한 연결 지식' })}>대상 확인</button>}
    </div>
    {item.type === 'change' && <KnowledgeChangeReview item={item} disabled={busy} onUpdate={updateChange} onPending={setRechecking} onUnavailable={hideChange} />}
    {item.resolution && <blockquote><b>최근 판단</b><p>{item.resolution.reason}</p><small>{formatDate(item.resolution.reviewed_at, true)}</small></blockquote>}
    <form onSubmit={save}>
      <div className="review-decision"><label>처리 상태<select aria-label="검토 처리 상태" value={status} disabled={locked} onChange={(event) => setStatus(event.target.value)}>{Object.entries(stateNames).map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></label>
        {item.type === 'stale' && status === 'resolved' && <label>대체할 지식<select aria-label="검토 완료한 대체 지식" value={replacement} disabled={busy} required onChange={(event) => setReplacement(event.target.value)}><option value="">최신 근거를 확인한 지식을 선택하세요</option>{replacements.filter((page) => page.id !== item.id).map((page) => <option value={page.id} key={page.id}>{page.title}</option>)}</select></label>}
      </div>
      {item.type === 'stale' && status === 'resolved' && <p className="review-help">기존 지식의 재검토 표시는 유지됩니다. 유효한 대체 지식을 연결해 이 검토 건을 마무리합니다.</p>}
      {item.type === 'change' && <p className="review-help">검토 종료는 판단 이유를 기록하는 동작입니다. 보류된 변경을 게시하거나 사실 검증 결과를 바꾸지 않습니다.</p>}
      <label>판단 근거<textarea aria-label="검토 판단 근거" value={reason} disabled={locked} rows={3} minLength={5} maxLength={4000} required placeholder="확인한 원문, 수정 내용 또는 남은 문제를 적으세요." onChange={(event) => setReason(event.target.value)} /></label>
      {error && <ErrorNotice message={error} />}
      <button type="submit" className="primary-button" disabled={locked || reason.trim().length < 5 || item.type === 'stale' && status === 'resolved' && !replacement}>{busy ? '저장 중…' : '검토 결과 저장'}</button>
    </form>
  </article>;
}

export function ReviewQueueView({ onResearch, onManage }: { onResearch: (question: string) => void; onManage: (id: string) => void }) {
  const [kind, setKind] = useState('all'), [status, setStatus] = useState('open');
  const url = `/api/v1/review-queue?type=${kind}&status=${status}`;
  const load = useCallback((signal: AbortSignal) => api<Json>(url, { signal }), [url]);
  const { data, loading, error, reload } = useResource(load);
  const [more, setMore] = useState<Json | null>(null), [paging, setPaging] = useState(false);
  const [replacements, setReplacements] = useState<Json[]>([]), [notice, setNotice] = useState(''), [failure, setFailure] = useState('');
  const [target, setTarget] = useState<ResourceTarget | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => { setMore(null); request.current?.abort(); setPaging(false); }, [data, url]);
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (!data?.can_review) { setReplacements([]); return; }
    const controller = new AbortController();
    void api<Json>('/api/v1/pages', { signal: controller.signal }).then((response) => { if (!controller.signal.aborted) setReplacements((response.pages || []).filter((page: Json) => ['wiki','faq'].includes(page.page_type))); })
      .catch((value) => { if (!controller.signal.aborted) setFailure(value instanceof Error ? value.message : '대체 지식을 불러오지 못했습니다.'); });
    return () => controller.abort();
  }, [data]);
  const rows: Json[] = more?.items || data?.items || [], cursor = more ? more.cursor : data?.cursor;
  const loadMore = async () => {
    if (!cursor || paging) return; request.current?.abort(); const controller = new AbortController(); request.current = controller; setPaging(true); setFailure('');
    try { const response = await api<Json>(`${url}&cursor=${encodeURIComponent(cursor)}`, { signal: controller.signal }); if (!controller.signal.aborted) setMore({ ...response, items: [...rows, ...response.items] }); }
    catch (value) { if (!controller.signal.aborted) setFailure(value instanceof Error ? value.message : '다음 검토 항목을 불러오지 못했습니다.'); }
    finally { if (!controller.signal.aborted) setPaging(false); }
  };
  return <div className="page review-page"><PageHeading eyebrow="Knowledge review" title="검토함" description="보류된 변경의 근거를 비교·재검증하고, 오류 신고와 답변하지 못한 질문, 지식의 최신성을 함께 검토합니다." actions={<RefreshButton onClick={reload} loading={loading} />} />
    <div className="review-filters"><label>종류<select aria-label="검토 항목 종류" value={kind} onChange={(event) => setKind(event.target.value)}><option value="all">전체</option>{Object.entries(kinds).map(([value,label]) => <option value={value} key={value}>{label}</option>)}</select></label><label>상태<select aria-label="검토 상태 필터" value={status} onChange={(event) => setStatus(event.target.value)}><option value="all">전체</option>{Object.entries(statuses).map(([value,label]) => <option value={value} key={value}>{label}</option>)}</select></label></div>
    {(error || failure) && <ErrorNotice message={error || failure} onRetry={() => { setFailure(''); void reload(); }} />}{notice && <SuccessNotice message={notice} />}
    {loading ? <Loading label="검토 항목을 불러오고 있습니다" /> : !rows.length && !error ? <Empty title="이 조건의 검토 항목이 없습니다" body="다른 상태를 선택하거나 자료를 갱신한 뒤 다시 확인하세요." /> : null}
    {!loading && rows.map((item) => <ReviewCard key={`${item.type}:${item.id}:${item.revision}`} item={item} replacements={replacements} onOpen={setTarget} onResearch={onResearch} onManage={onManage} onSave={async () => { setNotice('검토 결과와 판단 근거를 기록했습니다.'); await reload(); }} />)}
    {cursor && <button type="button" className="outline-button" disabled={paging} onClick={loadMore}>{paging ? '불러오는 중…' : '검토 항목 더 보기'}</button>}
    {target && <ResourceDrawer target={target} onClose={() => setTarget(null)} />}
  </div>;
}
