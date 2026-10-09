import {useCallback, useEffect, useRef, useState} from 'react';
import {api, formatDate} from '../api';
import {useResource} from '../use-resource';
import {Badge, ErrorNotice, Loading, RefreshButton} from './ui';
import {explainKnowledgeChangeReason} from './knowledge-change-details';
import type {Json} from '../types';
import {KnowledgeGroundingRules} from './knowledge-grounding-rules';

const states: Record<string,string> = {pending:'검증 대기',verifying:'검증 중',held:'보류',applied:'자동 반영',retired:'원문 변경'};
const reasons: Record<string,string> = {
  ENTITY_IDENTITY_UNRESOLVED:'원문에 등장한 이름의 실제 대상을 확인해야 합니다. 개념 노드로 합쳐 자동 반영하지 않습니다.',
  AUTO_IDENTITY_REVIEW_REQUIRED:'이전 추출기가 연결한 대상을 다시 검사하고 있습니다. 검사 전에는 확정 관계로 사용하지 않습니다.',
  SOURCE_UNREVIEWED:'문서에서 출처·작성 주체를 검수한 후 자동으로 다시 검사합니다.',
  SOURCE_REVIEWER_UNAVAILABLE:'자동 검증을 실행할 검수자 계정이 필요합니다. 현재는 활성 로컬 검수자 계정을 지원합니다.',
  SOURCE_ACCESS_CHANGED:'원문이나 근거의 접근 권한이 변경되었습니다.',
  RELATION_QUESTION:'질문은 확정된 관계로 반영하지 않습니다.', RELATION_NEGATION:'부정 표현을 포함해 긍정 관계로 확정할 수 없습니다.',
  RELATION_CONDITIONAL:'조건·가정·가능성을 포함한 문장입니다.', RELATION_ATTRIBUTION:'다른 사람의 주장이나 인용을 포함한 문장입니다.',
  RELATION_HISTORICAL:'과거 시점의 관계이므로 현재 관계로 확정할 수 없습니다.', USER_ROLLBACK:'사용자가 이전 상태로 복구한 관계입니다.',
  TARGET_CHANGED:'추출 이후 관계가 편집되었습니다. 편집 내용을 확인하세요.', TASK_CANCELLED:'검증 작업이 취소되었습니다. 작업 화면에서 재시도할 수 있습니다.',
  VERIFICATION_HELD:'검증 결과를 지식 변경 이력에서 확인하세요.', AUTO_VERIFICATION_UNAVAILABLE:'검증 준비를 완료하지 못했습니다. 자동으로 다시 확인합니다.',
};

export function OntologyRelationCandidates({packageId}:{packageId?:string}) {
  const loader = useCallback((signal:AbortSignal) => api<Json>('/api/v1/ontology/relation-candidates',{signal}),[]);
  const {data,loading,error,reload} = useResource(loader);
  const [more,setMore] = useState<Json|null>(null), [busy,setBusy] = useState(false), [pageError,setPageError] = useState('');
  const [showRules,setShowRules] = useState(false);
  const paging = useRef<AbortController|null>(null);
  useEffect(() => {paging.current?.abort();setMore(null);setBusy(false);setPageError('');return () => paging.current?.abort();},[data]);
  const items:Json[] = more?.items || data?.items || [], cursor = more ? more.cursor : data?.cursor;
  const loadMore = async () => {
    if (!cursor || busy) return;
    const controller = new AbortController(); paging.current = controller; setBusy(true);setPageError('');
    try {
      const next = await api<Json>(`/api/v1/ontology/relation-candidates?cursor=${encodeURIComponent(cursor)}`,{signal:controller.signal});
      if (!controller.signal.aborted) setMore({...next,items:[...items,...next.items]});
    } catch (value) {if (!controller.signal.aborted) setPageError(value instanceof Error ? value.message : '후보를 불러오지 못했습니다.');}
    finally {if (!controller.signal.aborted) setBusy(false);}
  };
  return <section className="panel" aria-label="자동 관계 검증">
    <div className="panel-head"><div><h2>자동 관계 검증</h2><p>문서에서 찾은 관계 후보를 원문·출처·문장 대응 규칙과 대조합니다. 통과한 관계만 그래프와 답변에 반영합니다.</p></div><RefreshButton loading={loading} onClick={reload}/></div>
    <p><a href="#/documents">문서에서 출처 검수</a> · <a href="#/tasks">검증 작업·재시도</a></p>
    {packageId && <><button type="button" className="outline-button" aria-expanded={showRules} onClick={() => setShowRules(!showRules)}>선택한 팩의 문장 규칙 {showRules ? '닫기' : '보기'}</button>
      {showRules && <KnowledgeGroundingRules key={packageId} packageId={packageId} canManage={Boolean(data?.can_manage)}/>}</>}
    {error && <ErrorNotice message={error} onRetry={reload}/>}{pageError && <ErrorNotice message={pageError}/>}
    {loading ? <Loading label="자동 관계 후보를 불러옵니다"/> : items.map(row => <details key={row.relation_id}>
      <summary><Badge tone={row.state === 'applied' ? 'green' : 'amber'}>{states[row.state] || row.state}</Badge> {row.sentence}</summary>
      <p>원문: {row.document_title} · 관계: {row.type}</p>
      {row.reasons?.length > 0 && <ul>{row.reasons.map((reason:string) => <li key={reason}>{reasons[reason] || explainKnowledgeChangeReason(reason)}</li>)}</ul>}
      {row.task_id && <p>검증 작업: <code>{row.task_id}</code> · 반영·보류 내역은 지식 변경 이력에서 확인할 수 있습니다.</p>}
      <p>최근 확인: {row.checked_at ? formatDate(row.checked_at,true) : '검증 대기'}</p>
    </details>)}
    {!loading && !error && items.length === 0 && <p>현재 조회 범위에 관계 후보가 없습니다.</p>}
    {!loading && cursor && <button type="button" className="outline-button" disabled={busy} onClick={() => void loadMore()}>{busy ? '불러오는 중…' : '관계 후보 더 보기'}</button>}
  </section>;
}
