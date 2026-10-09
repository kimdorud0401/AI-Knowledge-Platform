import { useCallback, useEffect, useRef, useState } from 'react';
import { api, formatDate } from '../api';
import { useResource } from '../use-resource';
import { Badge, Empty, ErrorNotice, Loading, RefreshButton, SuccessNotice } from './ui';
import type { Json } from '../types';
import './knowledge-changes.css';
import './fact-verifier-settings.css';
import { KnowledgeGroundingRules } from './knowledge-grounding-rules';

const statusNames: Record<string, string> = { verifying: '검증 중', held: '보류', applied: '자동 반영', rejected: '거절', rolled_back: '복구됨' };
const reasonNames: Record<string, string> = {
  EVIDENCE_UNAVAILABLE: '근거를 찾을 수 없거나 접근할 수 없습니다.', SOURCE_VERSION_CHANGED: '제안 이후 원문 버전이나 해시가 바뀌었습니다.',
  QUOTE_NOT_IN_SOURCE: '인용문이 원문과 일치하지 않습니다.', INCOMPLETE_QUOTE_CONTEXT: '주변 맥락이 빠진 인용입니다.', SEMANTIC_REVIEW_REQUIRED: '재서술한 의미를 추가로 검토해야 합니다.',
  NUMBER_DATE_OR_UNIT_MISMATCH: '숫자·날짜·단위가 원문과 다릅니다.', NEGATION_MISMATCH: '긍정·부정 표현이 원문과 다릅니다.',
  QUALIFIED_OR_AMBIGUOUS_SOURCE: '가정·예시·불확실한 표현을 포함한 원문입니다.', DERIVED_OR_CIRCULAR_SOURCE: 'AI 생성·파생 자료를 원문 근거로 사용할 수 없습니다.',
  SOURCE_NOT_VERIFIED: '출처와 작성 주체를 먼저 검토해야 합니다.', SOURCE_TIME_MISMATCH: '주장의 기준 시점과 근거의 유효 기간이 다릅니다.',
  SOURCE_PROVENANCE_MISSING: '원문 출처나 해시 기록이 불완전합니다.', INDEPENDENT_SOURCE_REQUIRED: '검토된 1차 자료 또는 독립적인 두 출처가 필요합니다.',
  UNRESOLVED_SOURCE_CONFLICT: '다른 원문에 상충하는 주장이 있습니다.', CONFLICT_SCAN_INCOMPLETE: '조회 가능한 자료가 검사 한도를 넘어 충돌 검사를 완료하지 못했습니다.',
  SOURCE_CHECK_BUDGET_EXCEEDED: '원문 분량이 검사 한도를 초과했습니다. 제안을 나누어 주세요.', VERIFIER_UNAVAILABLE: '검증을 완료하지 못했습니다. 다시 시도하세요.',
  SEMANTIC_NOT_ENTAILED: '원문만으로 재서술한 주장 전체를 뒷받침할 수 없습니다.', SEMANTIC_CONTRADICTION: '주장의 의미가 원문과 반대이거나 모순됩니다.',
  SEMANTIC_DIMENSION_MISMATCH: '대상·수치·조건·부정·시점·인용 주체 중 일치하지 않는 내용이 있습니다.', SEMANTIC_SOURCE_CONFLICT: '같은 시점에 적용되는 다른 자료와 의미가 충돌합니다.',
  SEMANTIC_VERIFIER_UNAVAILABLE: '의미 검토를 완료하지 못했습니다. 모델 연결·응답 형식·사용 한도를 확인한 뒤 다시 검증하세요.',
  SEMANTIC_CONTEXT_CHANGED: '검토 중 자료·접근 범위 또는 모델 설정이 변경되었습니다. 현재 자료로 다시 검증하세요.',
  SEMANTIC_ATTESTATION_INVALID: '완료된 의미 검토 기록을 확인하지 못했습니다. 다시 검증하세요.',
  SEMANTIC_REVIEW_INCOMPLETE: '함께 제출한 주장이 보류되어 전체 의미 검토를 마치지 못했습니다.',
  SEMANTIC_SOURCE_CONTEXT_INCOMPLETE: '원문의 일부 문단을 읽을 수 없어 전체 맥락을 검토하지 못했습니다.',
  SEMANTIC_SCAN_BUDGET_EXCEEDED: '의미 검토 분량이 한도를 넘었습니다. 주장 수나 자료 접근 범위를 줄여 다시 검증하세요.',
  RATE_LIMITED: '검증 호출 한도에 도달했습니다. 잠시 후 다시 시도하세요.', QUOTA_EXCEEDED: '모델 사용 예산을 확인한 뒤 다시 검증하세요.',
  AUTHORIZATION_CHANGED: '검증 중 계정 또는 Agent 권한이 변경되거나 회수되었습니다.', TARGET_UNAVAILABLE: '변경 대상을 더 이상 조회할 수 없습니다.', TARGET_REVISION_CHANGED: '검증 중 대상 지식이 편집되었습니다.',
  SOURCE_CHANGED_DURING_VERIFICATION: '검증 중 원문이나 출처 신뢰가 변경되었습니다.', TITLE_NOT_GROUNDED: '제목이 원문이나 검증된 주장에 근거하지 않습니다.',
  TASK_CANCELLED: '검증 중 작업이 취소되어 반영하지 않았습니다.',
  BUNDLED_WIKI_UNGROUNDED_TEXT: '병합한 요약·본문에 근거가 연결되지 않은 내용이 있습니다.',
  BUNDLED_REVISION_CONFLICT: 'Wiki·원문·배포 기준이 변경되었습니다. 최신 내용으로 다시 비교하세요.',
  BUNDLED_MERGE_UNRESOLVED: '겹친 수정의 해결 방법을 모두 선택해야 합니다.',
  BUNDLED_WIKI_TIME_MISMATCH: 'Wiki에 기록된 기준 시점과 검증 시점이 다릅니다.',
  BUNDLED_WIKI_TARGET_MISMATCH: '배포 항목과 변경할 Wiki가 다릅니다.',
  BUNDLED_WIKI_UNAVAILABLE: '삭제되었거나 사용할 수 없는 Wiki입니다.',
  BUNDLED_WIKI_BASELINE_UNAVAILABLE: '병합에 필요한 이전 배포본을 확인할 수 없습니다.',
  BUNDLED_WIKI_LAYOUT_UNSUPPORTED: 'Wiki 문단 형식이나 길이를 자동 처리할 수 없습니다.',
  TARGET_MANAGED_BY_CONNECTOR: '외부 연결기가 관리하는 원문입니다. 원래 서비스에서 변경해야 합니다.', SELF_REFERENTIAL_SOURCE: '변경할 원문 자신을 독립된 근거로 사용할 수 없습니다.',
  SOURCE_WRITE_FAILED: '검증 이후 원문 저장을 완료하지 못했습니다. 저장 상태를 확인하고 다시 제안하세요.', DOCUMENT_CONTENT_CONFLICT: '같은 내용의 다른 원문이 있습니다. 기존 문서를 확인하세요.',
  GROUNDING_RULE_UNAVAILABLE: '사용할 문장 대응 규칙이 없거나 버전이 변경되었습니다.', STRUCTURED_ENTITY_UNAVAILABLE: '문장에 연결할 항목을 조회할 수 없습니다.',
  STRUCTURED_ENTITY_AMBIGUOUS: '동일한 이름의 항목이 있어 대상을 확정할 수 없습니다.', STRUCTURED_BINDING_AMBIGUOUS: '대상이나 값에 추가 문장·조건이 있어 대응을 확정할 수 없습니다.',
  STRUCTURED_MEANING_MISMATCH: '관계의 방향·대상·값이 근거 문장과 일치하지 않습니다.', STRUCTURED_ONTOLOGY_INVALID: '현재 온톨로지의 속성·관계 조건과 맞지 않습니다.',
  STRUCTURED_FACT_EXISTS: '동일한 사실이 있습니다. 현재 항목의 변경으로 다시 제안하세요.', STRUCTURED_FACT_CONFLICT: '현재 사실과 값이 다릅니다. 양쪽 근거를 검토해야 합니다.',
  STRUCTURED_CONTEXT_CHANGED: '검증 중 대상 항목이나 문장 대응 규칙·온톨로지가 변경되었습니다.', STRUCTURED_TARGET_IDENTITY_CHANGED: '기존 항목의 주체나 서술어를 바꿀 수 없습니다. 별도 사실로 제안하세요.',
};
export const explainKnowledgeChangeReason = (reason: string) => reasonNames[reason] || `추가 검토가 필요합니다 (${reason}).`;
const explain = explainKnowledgeChangeReason;
const snapshotText = (snapshot: Json | null) => {
  if (!snapshot) return '(새 지식)';
  if (typeof snapshot.normalized_content === 'string') return snapshot.normalized_content;
  if (snapshot.predicate) return `주체: ${snapshot.subject_id}\n속성: ${snapshot.predicate}\n값: ${snapshot.object_text}`;
  if (snapshot.source_id && snapshot.target_id) return `${snapshot.label}\n\n${snapshot.source_id} → ${snapshot.type} → ${snapshot.target_id}`;
  let sections: unknown[] = [];
  try { const body = JSON.parse(snapshot.body_json || '{}'); if (Array.isArray(body.sections)) sections = body.sections; } catch { /* Legacy snapshot without structured body. */ }
  return [...new Set([snapshot.title, snapshot.summary, ...sections.map((section) => typeof section === 'string' ? section : JSON.stringify(section))].filter(Boolean))].join('\n\n');
};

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
    <label className="change-filter">변경 상태<select aria-label="지식 변경 상태" value={status} disabled={!!action} onChange={(event) => setStatus(event.target.value)}><option value="">전체</option>{Object.entries(statusNames).map(([key, name]) => <option key={key} value={key}>{name}</option>)}</select></label>
    {error && <ErrorNotice message={error} onRetry={reload} />}{actionError && <ErrorNotice message={actionError} />}{notice && <SuccessNotice message={notice} />}
    {loading && <Loading label="지식 변경을 불러오고 있습니다" />}
    {!loading && !error && rows.length === 0 && <Empty title="지식 변경 이력이 없습니다" body="연결된 Agent가 근거와 함께 지식 변경을 제안하면 이곳에 기록됩니다." />}
    {!loading && rows.map((change) => <details className="knowledge-change" key={change.id}>
      <summary><Badge tone={change.status === 'applied' ? 'green' : change.status === 'held' ? 'amber' : 'neutral'}>{statusNames[change.status]}</Badge><strong>{change.after?.title || change.proposal.title || change.proposal.claims[0]?.text || '지식 변경'}</strong><time>{formatDate(change.created_at, true)}</time></summary>
      <div className="change-detail"><p>{change.connection_id ? '원격 Agent 요청' : '사용자 요청'} · {{source:'원문',wiki:'Wiki',faq:'FAQ',statement:'사실',relation:'관계'}[change.target_type as string]} · {change.proposal.claims.length}개 주장</p>
        {change.proposal.as_of && <p>사실 기준 시점: {formatDate(change.proposal.as_of, true)}</p>}
        {change.source_review?.stale && <p className="verification-policy">이 반영 버전의 근거가 변경되었거나 유효기간이 지났습니다. {change.source_review.is_current ? '현재 검색과 답변에서 제외됩니다. 최신 근거로 변경안을 다시 제출하세요.' : '과거 반영 이력이므로 현재 문서의 상태는 최신 버전에서 확인하세요.'}</p>}
        {change.structured_review?.stale && <p className="verification-policy">이 사실·관계의 근거 또는 대응 규칙이 변경되었습니다. {change.structured_review.is_current ? '현재 사실과 그래프에서 제외됩니다. 최신 자료로 다시 검증하세요.' : '과거 반영 이력입니다. 현재 항목의 상태를 확인하세요.'}</p>}
        {change.verification.semantic && <p>의미 검토: {change.verification.semantic.rounds?.length || 0}회 완료 · 모델 {change.verification.semantic.model?.model_id} · {change.verification.semantic.prompt_version}</p>}
        {change.verification.grounding && <p>문장 대응 검사: {change.verification.grounding.passed ? '통과' : '검토 필요'}{change.verification.grounding.rendered && ` · ${change.verification.grounding.rendered}`}</p>}
        {change.verification.hold_reasons?.length > 0 && <ul>{change.verification.hold_reasons.map((reason: string) => <li key={reason}>{explain(reason)}</li>)}</ul>}
        <ol className="claim-checks">{change.proposal.claims.map((claim: Json) => {
          const check = change.verification.claims?.find((item: Json) => item.claim_id === claim.id);
          return <li key={claim.id}><b>{claim.text}</b><span>{check?.supported ? change.verification.semantic ? '원문 대조·의미 검토 통과' : '원문 일치 검사 통과' : '검토 필요'}</span>
            {check?.reasons?.length > 0 && <ul>{check.reasons.map((reason: string) => <li key={reason}>{explain(reason)}</li>)}</ul>}
            <details><summary>근거 {claim.evidence.length}개 확인</summary>{claim.evidence.map((anchor: Json, index: number) => <blockquote key={`${anchor.evidence_id}-${index}`}><p>{anchor.quote}</p><footer>원문 v{anchor.document_version} · {anchor.evidence_id}<br /><small>해시 {anchor.content_hash}</small></footer></blockquote>)}</details>
            {check?.conflict_comparisons?.length > 0 && <details><summary>충돌 근거 비교</summary>
              <p>검증 당시 상충 후보로 판단한 자료입니다. 적용 시점·조건·출처를 확인한 뒤 최신 근거로 다시 검증하세요.</p>
              <div className="fact-conflict-grid"><div><h3>제안과 인용 근거</h3><p>{claim.text}</p>{claim.evidence.map((anchor: Json, index: number) => <blockquote key={index}><p>{anchor.quote}</p><small>원문 v{anchor.document_version}</small></blockquote>)}</div>
                <div><h3>상충 후보 자료</h3>{check.conflict_comparisons.map((conflict: Json, index: number) => conflict.state === 'unavailable'
                  ? <p key={index}>현재 권한 또는 보존 상태로 확인할 수 없는 자료가 있습니다.</p>
                  : <blockquote key={index}><b>{conflict.title}</b><p>{({current: '검증 당시 원문과 동일', superseded: '이후 새 버전이 등록된 과거 원문', deleted: '삭제 상태의 과거 원문', changed: '원문이 달라져 당시 인용문을 표시할 수 없음', provenance_changed: '이후 출처 검토 정보가 변경됨'} as Record<string, string>)[conflict.state]}</p>
                    {conflict.text && <p>{conflict.text}</p>}<footer>검증 당시 v{conflict.document_version} · 현재 v{conflict.current_version}<br /><small>해시 {conflict.content_hash}</small></footer></blockquote>)}</div></div>
              {check.conflicts_truncated && <p>충돌 근거는 최대 32개를 표시합니다. 추가 상충 후보가 있어 반영을 보류했습니다.</p>}
            </details>}
          </li>;
        })}</ol>
        {change.after && <div className="change-diff" aria-label="지식 변경 전후"><div><h3>반영 전</h3><pre>{snapshotText(change.before)}</pre></div><div><h3>반영 후</h3><pre>{snapshotText(change.after)}</pre></div></div>}
        {data?.can_manage && change.status === 'held' && <button type="button" className="outline-button" disabled={!!action} onClick={() => void run(change, 'retry')}>{action === change.id ? '재검증 중…' : '같은 제안 다시 검증'}</button>}
        {data?.can_manage && change.status === 'applied' && (confirmId !== change.id ? <button type="button" className="outline-button" disabled={!!action} onClick={() => setConfirmId(change.id)}>자동 반영 복구</button> : <div className="change-restore-confirm"><p>{change.before ? '반영 전 내용으로 복구합니다.' : '이번에 생성한 지식을 삭제 상태로 바꿉니다.'} 이후 다른 편집이 있으면 복구하지 않습니다.</p><button type="button" className="outline-button danger-button" disabled={!!action} onClick={() => void run(change, 'rollback')}>{action === change.id ? '복구 중…' : '복구 실행'}</button><button type="button" className="outline-button" disabled={!!action} onClick={() => setConfirmId('')}>취소</button></div>)}
      </div>
    </details>)}
    {cursor && !loading && <button type="button" className="outline-button" disabled={moreLoading} onClick={loadMore}>{moreLoading ? '불러오는 중…' : '변경 이력 더 보기'}</button>}
  </section>;
}
