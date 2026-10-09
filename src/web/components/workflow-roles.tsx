import { useEffect, useState } from 'react';
import { api } from '../api';
import { ErrorNotice, Loading, SuccessNotice } from './ui';
import { useWorkflowMutation } from './workflow-form';
import type { Json } from '../types';

const accountRoles=['employee','knowledge-curator','knowledge-admin','admin'];
export function WorkflowRoleDeclarations({roles,policies,onChange}:{roles:Json;policies:Json[];onChange:(roles:Json)=>void}) {
  const [name,setName]=useState('');
  return <fieldset><legend>업무 담당 역할</legend><p className="wf-hint">requester는 실행 요청자입니다. 다른 역할은 관리자가 만든 정책으로 담당자를 정합니다. 역할 배정으로 자료 접근 권한이 추가되지는 않습니다.</p>
    {Object.entries(roles).filter(([key])=>key!=='requester').map(([key,value])=><fieldset key={key}><legend>{key}</legend>
      <label>담당자 정책<select aria-label={`${key} 담당자 정책`} required value={value.policy || ''} onChange={event=>onChange({...roles,[key]:{...value,policy:event.target.value}})}>
        <option value="">정책 선택</option>{!policies.some(policy=>policy.id===value.policy)&&value.policy&&<option value={value.policy}>{value.policy} · 확인 필요</option>}
        {policies.map(policy=><option key={policy.id} value={policy.id}>{policy.title} · {policy.id}{policy.enabled?'':' · 중지됨'}</option>)}
      </select></label><label className="wf-check"><input type="checkbox" aria-label={`${key} 요청자와 분리`} checked={(value.distinct_from || []).includes('requester')}
        onChange={event=>onChange({...roles,[key]:{...value,distinct_from:event.target.checked?[...new Set([...(value.distinct_from || []),'requester'])]:(value.distinct_from || []).filter((role:string)=>role!=='requester')}})}/>실행 요청자와 다른 계정에 배정</label>
      <button type="button" className="text-button" onClick={()=>onChange(Object.fromEntries(Object.entries(roles).filter(([role])=>role!==key)))}>역할 {key} 삭제</button>
    </fieldset>)}
    <div className="wf-toolbar"><label>추가할 역할 이름<input aria-label="추가할 역할 이름" value={name} onChange={event=>setName(event.target.value)} placeholder="research_reviewer"/></label>
      <button type="button" className="outline-button" disabled={!/^[a-z][a-z0-9_]{0,63}$/u.test(name)||['requester','constructor','prototype','__proto__'].includes(name)||Object.hasOwn(roles,name)}
        onClick={()=>{onChange({...roles,[name]:{policy:'',distinct_from:['requester']}});setName('');}}>역할 추가</button></div>
  </fieldset>;
}
export function WorkflowRoleAssignment({step,label,roles,onChange}:{step:Json;label:string;roles:Json;onChange:(change:Json)=>void}) {
  return <><label>입력 담당 역할<select aria-label={`${label} 담당 역할`} value={step.assignee_role || 'requester'} onChange={event=>onChange({assignee_role:event.target.value,assignee_principal_id:undefined})}>
    {[...new Set(['requester',...Object.keys(roles),...accountRoles,step.assignee_role].filter(Boolean))].map(role=><option key={role} value={role}>{role==='requester'?'실행 요청자':role}</option>)}
  </select></label>{step.assignee_role!=='requester'&&!roles[step.assignee_role]&&<label>담당 계정 ID<input aria-label={`${label} 담당 계정`} value={step.assignee_principal_id || ''} onChange={event=>onChange({assignee_principal_id:event.target.value || undefined})}/></label>}</>;
}
export function WorkflowApprovalRole({step,label,roles,onChange,optional=false}:{step:Json;label:string;roles:Json;onChange:(change:Json)=>void;optional?:boolean}) {
  const ref=step.type==='approval'?step.policy:step.approval_policy;
  const selected=step.approver_role || (ref ? Object.keys(roles).find(role=>roles[role].policy===ref) : '') || '';
  return <label>{optional?'실행 승인 담당 역할':'승인 담당 역할'}<select aria-label={`${label} 승인 담당 역할`} value={selected} required={!optional} onChange={event=>{
    const role=event.target.value,policy=roles[role]?.policy;onChange({approver_role:role||undefined,[step.type==='approval'?'policy':'approval_policy']:policy,
      ...(step.type==='approval'?{approval_policy:policy}:{...(policy?{retry:undefined}:{})})});
  }}><option value="">{optional?'도구의 기본 승인 정책 사용':'담당 역할 선택'}</option>{Object.keys(roles).filter(role=>role!=='requester').map(role=><option key={role} value={role}>{role} · {roles[role].policy || '정책 선택 필요'}</option>)}</select></label>;
}

const empty=()=>({id:'',title:'',revision:0,selection:'fixed',principal_id:'',required_role:'employee',exclude_requester:true,enabled:true,reason:''});
export function WorkflowRolePolicies() {
  const [data,setData]=useState<Json|null>(null),[error,setError]=useState(''),[draft,setDraft]=useState<Json|null>(null),[notice,setNotice]=useState('');
  const mutation=useWorkflowMutation();
  const load=()=>api<Json>('/api/v1/workflow-role-policies').then(value=>{setData(value);setError('');}).catch(error=>setError(error.message));
  useEffect(()=>{void load();},[]);
  return <section className="panel" aria-label="업무 역할 정책"><div className="wf-toolbar"><h2>역할 정책</h2><button className="outline-button" onClick={()=>void load()}>정책 새로고침</button>
    {data?.can_manage&&<button className="primary-button" onClick={()=>{setDraft(empty());setNotice('');}}>새 역할 정책</button>}</div>
    <p>업무의 담당자를 특정 계정이나 계정 역할로 정합니다. 실행 시작 때 담당자를 고정하며, 정책을 수정하거나 중지하면 해당 정책을 사용한 진행 중 실행이 중단됩니다.</p>
    {error&&<ErrorNotice message={error}/>} {!data&&!error&&<Loading/>}{notice&&<SuccessNotice message={notice}/>}
    <ul className="wf-rail">{(data?.policies || []).map((policy:Json)=><li key={policy.id}><div className="wf-toolbar"><strong>{policy.title}</strong><span>{policy.enabled?'사용 중':'중지됨'} · 버전 {policy.revision}</span>
      {data?.can_manage&&<button className="outline-button" onClick={()=>{setDraft({...policy,reason:''});setNotice('');}}>정책 {policy.id} 편집</button>}</div><code>{policy.id}</code>
      <p>{policy.selection==='fixed'?`지정 계정: ${data?.accounts?.find((account:Json)=>account.id===policy.principal_id)?.display_name || policy.principal_id}`:`${policy.required_role} 역할의 활성 계정이 한 명일 때 배정`}{policy.exclude_requester?' · 요청자 제외':''}</p></li>)}</ul>
    {data&&!data.policies.length&&<p>등록된 정책이 없습니다. 관리자 계정에서 정책을 만든 뒤 흐름에 연결하세요.</p>}
    {draft&&data?.can_manage&&<form className="wf-editor" aria-label="역할 정책 편집" onSubmit={async event=>{
      event.preventDefault();const {id,updated_at,...payload}=draft;const saved=await mutation.send(`/api/v1/workflow-role-policies/${encodeURIComponent(id)}`,payload,'PUT');
      if(saved){setDraft(null);setNotice('역할 정책을 저장했습니다. 새 실행부터 이 배정을 사용합니다.');await load();}
    }}><div className="wf-two"><label>정책 이름<input aria-label="정책 이름" required maxLength={200} value={draft.title} onChange={event=>setDraft({...draft,title:event.target.value})}/></label>
      <label>정책 코드<input aria-label="정책 코드" required pattern="[a-z][a-z0-9_]{0,63}" disabled={draft.revision>0} value={draft.id} onChange={event=>setDraft({...draft,id:event.target.value})}/></label></div>
      <label>담당자 선택 방식<select aria-label="담당자 선택 방식" value={draft.selection} onChange={event=>setDraft({...draft,selection:event.target.value,principal_id:''})}><option value="fixed">특정 계정 지정</option><option value="unique_role">계정 역할로 한 명 찾기</option></select></label>
      <label>필요한 계정 역할<select aria-label="필요한 계정 역할" value={draft.required_role} onChange={event=>setDraft({...draft,required_role:event.target.value})}>{accountRoles.map(role=><option key={role} value={role}>{role}</option>)}</select></label>
      {draft.selection==='fixed'&&<label>담당 계정<select aria-label="정책 담당 계정" value={draft.principal_id || ''} required onChange={event=>setDraft({...draft,principal_id:event.target.value})}><option value="">활성 계정 선택</option>
        {!(data.accounts || []).some((account:Json)=>account.id===draft.principal_id)&&draft.principal_id&&<option value={draft.principal_id}>{draft.principal_id} · 계정 확인 필요</option>}
        {(data.accounts || []).map((account:Json)=><option key={account.id} value={account.id}>{account.display_name} · {account.id}</option>)}</select></label>}
      <label className="wf-check"><input type="checkbox" aria-label="실행 요청자를 담당자 후보에서 제외" checked={draft.exclude_requester} onChange={event=>setDraft({...draft,exclude_requester:event.target.checked})}/>실행 요청자를 담당자 후보에서 제외</label>
      <label className="wf-check"><input type="checkbox" aria-label="정책 사용" checked={draft.enabled} onChange={event=>setDraft({...draft,enabled:event.target.checked})}/>정책 사용</label>
      <label>수정 사유<textarea aria-label="정책 수정 사유" required maxLength={2000} value={draft.reason} onChange={event=>setDraft({...draft,reason:event.target.value})}/></label>
      {mutation.error&&<ErrorNotice message={mutation.error}/>}<div className="wf-toolbar"><button className="primary-button" disabled={mutation.busy}>역할 정책 저장</button><button className="outline-button" type="button" disabled={mutation.busy} onClick={()=>setDraft(null)}>편집 닫기</button></div>
    </form>}
  </section>;
}
