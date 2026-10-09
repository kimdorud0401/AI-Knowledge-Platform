import {useCallback, useState} from 'react';
import {api} from '../api';
import {useResource} from '../use-resource';
import {ErrorNotice, Loading, SuccessNotice} from './ui';
import type {Json} from '../types';

export function KnowledgeGroundingRules({canManage,packageId}: {canManage:boolean;packageId?:string}) {
  const loader = useCallback(async (signal:AbortSignal):Promise<Json> => {
    const [rules, ontology] = await Promise.all([api<Json>('/api/v1/knowledge-grounding-rules',{signal}), api<Json>(`/api/v1/ontology${packageId ? `?package_id=${encodeURIComponent(packageId)}` : ''}`,{signal})]);
    return {...rules, rules:(rules.rules || []).filter((rule:Json) => !packageId || !rule.package_id || rule.package_id === packageId), ontology};
  }, [packageId]);
  const {data, loading, error, reload} = useResource(loader);
  const [type, setType] = useState('statement'), [predicate, setPredicate] = useState(''), [template, setTemplate] = useState(''), [reason, setReason] = useState('');
  const [cardinality, setCardinality] = useState('one'), [busy, setBusy] = useState(false), [failure, setFailure] = useState(''), [notice, setNotice] = useState('');
  const choices: string[] = (data?.ontology?.[type === 'statement' ? 'properties' : 'relation_types'] || []).map((item: string|Json) =>
    typeof item === 'string' ? item : item.name || item.id || item.type || item.property || item.relation_type).filter(Boolean);
  const save = async (rule?:Json) => {
    if (busy) return;
    setBusy(true); setFailure(''); setNotice('');
    try {
      await api(rule ? `/api/v1/knowledge-grounding-rules/${encodeURIComponent(rule.id)}` : '/api/v1/knowledge-grounding-rules', {
        method:rule ? 'PATCH' : 'POST', body:JSON.stringify(rule ? {target_type:rule.target_type,predicate:rule.predicate,template:rule.template,package_id:rule.package_id,
          cardinality:rule.cardinality,revision:rule.revision,enabled:!rule.enabled,reason} : {target_type:type,predicate,template,cardinality,reason,...(packageId ? {package_id:packageId} : {})})});
      setNotice(rule ? '규칙 상태를 저장했습니다. 해당 규칙으로 검증된 기존 사실은 재검증이 필요합니다.' : '문장 대응 규칙을 저장했습니다. 출처 검증을 통과한 변경에 사용할 수 있습니다.');
      setReason(''); await reload();
    } catch (value) {setFailure(value instanceof Error ? value.message : '규칙을 저장하지 못했습니다.');}
    finally {setBusy(false);}
  };
  return <section className="grounding-rules" aria-label="문장 대응 규칙">
    <h3>사실·관계와 문장 연결</h3>
    <p>주어와 값을 문장에 대입해 원문의 의미와 관계 방향을 대조합니다. 문장 형식이 맞아도 출처 신뢰·버전·시점·상충 검사를 통과해야 자동 반영됩니다.</p>
    {loading && <Loading label="문장 규칙을 불러오고 있습니다" />}{error && <ErrorNotice message={error} onRetry={reload} />}
    {failure && <ErrorNotice message={failure} />}{notice && <SuccessNotice message={notice} />}
    {canManage && data && <form className="source-review-form" onSubmit={event=>{event.preventDefault(); void save();}}>
      <div className="source-review-grid"><label>등록 대상<select aria-label="규칙 등록 대상" value={type} disabled={busy} onChange={event=>{setType(event.target.value);setPredicate('');}}><option value="statement">사실 속성</option><option value="relation">관계</option></select></label>
        <label>속성·관계<select aria-label="규칙 속성 관계" value={predicate} disabled={busy} required onChange={event=>setPredicate(event.target.value)}><option value="">선택하세요</option>{choices.map(value=><option key={value} value={value}>{value}</option>)}</select></label></div>
      {!choices.length && <small>사용할 속성을 온톨로지 관리에서 먼저 등록하세요.</small>}
      <label>문장 형식<input aria-label="규칙 문장 형식" value={template} disabled={busy} maxLength={1000} required placeholder="{subject}의 점검 간격은 {object}이다." onChange={event=>setTemplate(event.target.value)} /></label>
      <small>{'{subject}는 항목의 이름, {object}는 값 또는 연결 대상 이름입니다. 두 자리표시자를 각각 한 번 사용하세요.'}</small>
      <label>같은 주어·속성의 값<select aria-label="규칙 값의 개수" value={cardinality} disabled={busy} onChange={event=>setCardinality(event.target.value)}><option value="one">한 가지 값만 허용</option><option value="many">여러 값을 허용</option></select></label>
      <label>검토 근거<textarea aria-label="문장 규칙 검토 근거" value={reason} disabled={busy} minLength={5} maxLength={2000} required onChange={event=>setReason(event.target.value)} /></label>
      <button className="outline-button" disabled={busy || !predicate || !template.includes('{subject}') || !template.includes('{object}') || reason.trim().length < 5}>문장 규칙 저장</button>
    </form>}
    <ul className="grounding-rule-list">{(data?.rules || []).map((rule:Json)=><li key={rule.id}><strong>{rule.target_type === 'statement' ? '사실' : '관계'} · {rule.predicate}</strong><p>{rule.template}</p>
      <small>{rule.builtin ? '기본 규칙' : '사용자 검토 규칙'} · {rule.enabled ? '사용 중' : '중지됨'} · {rule.cardinality === 'one' ? '단일 값' : '복수 값'}</small>
      {canManage && !rule.builtin && <button className="outline-button" type="button" disabled={busy || reason.trim().length < 5} onClick={()=>void save(rule)}>{rule.enabled ? '규칙 중지' : '규칙 재개'}</button>}</li>)}</ul>
    {canManage && <small>규칙 중지·재개에도 위 검토 근거를 작성하세요.</small>}
  </section>;
}
