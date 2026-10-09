import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, formatDate } from '../api';
import { Badge, Empty, ErrorNotice, handleTabKey, Loading, PageHeading, RefreshButton, SuccessNotice } from '../components/ui';
import { newWorkflow, WorkflowEditor, workflowStepNames, workflowRetryErrorLabels } from '../components/workflow-editor';
import { WorkflowFields, workflowFormData, WorkflowInput, useWorkflowMutation } from '../components/workflow-form';
import type { Json } from '../types';
import './workflows.css';
import { WorkflowRolePolicies } from '../components/workflow-roles';
import { WorkflowFailureDecision } from '../components/workflow-failure';

const labels:Record<string,string>={planned:'계획됨',pending:'예정',running:'실행 중',verifying:'결과 확인 중',completed:'완료',failed:'실패',compensated:'복구됨',cancelled:'취소됨',skipped:'조건에 따라 제외',waiting_map:'항목 처리 중',waiting_retry:'재시도 대기',waiting_resolution:'실패 후 판단 대기',waiting_agent:'Agent 실행 대기',waiting_tool:'도구 실행 대기',waiting_input:'사용자 입력 대기',waiting_event:'시간·이벤트 대기',approval_required:'승인 대기'};
const active=(status:string)=>['planned','running','verifying'].includes(status);
function useWorkflowQuery(path:string,poll:'none'|'list'|'run'='none') {
  const [data,setData]=useState<Json | null>(null),[error,setError]=useState(''),[loading,setLoading]=useState(true),[tick,setTick]=useState(0);
  const refresh=useCallback(()=>setTick(value=>value+1),[]),latest=useRef<Json|null>(null);
  useEffect(()=>{setData(null);latest.current=null;},[path]);
  useEffect(()=>{
    const controller=new AbortController();setLoading(true);
    api<Json>(path,{signal:controller.signal}).then(value=>{if(!controller.signal.aborted){setData(value);latest.current=value;setError('');}})
      .catch(err=>{if(!controller.signal.aborted){setError(err instanceof Error?err.message:String(err));if(err instanceof ApiError && [401,403,404].includes(err.status))setData(null);}})
      .finally(()=>{if(!controller.signal.aborted)setLoading(false);});
    return()=>controller.abort();
  },[path,tick]);
  useEffect(()=>{
    if(poll==='none')return;
    const update=()=>{if(!document.hidden&&(poll==='list'||!latest.current||active(latest.current.status)))refresh();};
    const timer=window.setInterval(update,2000);document.addEventListener('visibilitychange',update);
    return()=>{clearInterval(timer);document.removeEventListener('visibilitychange',update);};
  },[poll,refresh,path]);
  return {data,error,loading,refresh};
}
function State({value}:{value:string}) {return <Badge tone={value==='completed'?'green':value==='failed'?'red':value.startsWith('waiting')||value==='approval_required'?'amber':'neutral'}>{labels[value] || value}</Badge>;}
function Pages({cursor,next,onChange}:{cursor:string;next?:string;onChange:(value:string)=>void}) {return <div className="wf-toolbar">{cursor&&<button className="outline-button" onClick={()=>onChange('')}>처음으로</button>}{next&&<button className="outline-button" onClick={()=>onChange(next)}>다음 페이지</button>}</div>;}
function Steps({definition,states=[]}:{definition:Json;states?:Json[]}) {
  const [limit,setLimit]=useState(100),byId=new Map(states.map(state=>[state.step_id,state])),steps:Json[]=definition.steps || [];
  return <><ul className="wf-rail" aria-label="단계와 의존 관계">{steps.slice(0,limit).map((step:Json)=>{
  const state=byId.get(step.id),progress=state?.map_progress;
  return <li key={step.id} data-state={state?.status || 'pending'} data-map-child={!!step.parent_id}><div className="wf-toolbar"><strong>{step.title || (step.parent_id?workflowStepNames[step.type]:step.id)}{step.item_index!==undefined?` · ${step.item_index+1}번째 항목`:''}</strong>{state?<State value={state.status}/>:<Badge>{workflowStepNames[step.type] || step.type}</Badge>}{state?.failure_tolerated&&<Badge tone="amber">{state.failure_id?'실패 후 계속 진행':'허용 범위 내 실패'}</Badge>}</div>
    <small><code>{step.id}</code> · {step.parent_id?`상위 반복: ${step.parent_id}`:(step.depends_on || []).length?`선행: ${step.depends_on.join(', ')}`:'독립 시작'}{step.join==='any'?' · 하나 이상 완료 시 합류':''}</small>
    {step.type==='map'&&step.step&&<p className="wf-hint">항목마다 {workflowStepNames[step.step.type] || step.step.type} · 동시 {step.max_concurrency ?? 1}개 · 실패 {step.failure_threshold ?? 0}개까지 허용{step.step.objective?` · ${step.step.objective}`:''}</p>}
    {step.type==='condition'&&<p className="wf-hint">참 → {(step.then || []).join(', ')}{step.else?.length?` / 거짓 → ${step.else.join(', ')}`:''}</p>}
    {progress&&<div className="wf-map-progress"><progress aria-label={`${step.title || step.id} 항목 처리 진행률`} max={Math.max(1,progress.total)} value={progress.completed+progress.skipped+progress.failed}/><p>전체 {progress.total}개 · 완료 {progress.completed} · 제외 {progress.skipped} · 실패 {progress.failed}</p></div>}
    {state?.error&&<p className="error-text">{String(state.error)}</p>}
    {state?.failure_decision&&<p className="wf-hint">소유자 판단: {state.failure_decision.action==='continue'?'계속 진행':'실행 중단'} · {state.failure_decision.reason}</p>}
    {state?.core_tool&&<p className="wf-hint">{state.core_tool}{state.output?.data?.status==='held'?' · 지식 변경 보류: 결과에서 검증 사유를 확인하세요.':state.output?.data?.status==='applied'?' · 사실 검증 후 반영됨':''}</p>}
    {state?.status==='waiting_event'&&<p>{state.wait_kind==='timer'?`대기 종료: ${new Date(state.due_at).toLocaleString('ko-KR')}`:`이벤트: ${state.event_type || ''} · 연결 값: ${state.correlation || ''}`}</p>}
    {step.retry?.max_attempts>1&&!state&&<p className="wf-hint">실패 시 최대 {step.retry.max_attempts}회 시도 · 대기 간격 {step.retry.backoff_seconds ?? 30}초</p>}
    {state?.status==='waiting_retry'&&<p>재시도 예정: <time dateTime={state.retry_at}>{new Date(state.retry_at).toLocaleString('ko-KR')}</time> · {state.next_attempt}/{step.retry?.max_attempts || state.next_attempt}회차</p>}
    {state&&state.attempt_history?.length>0&&<details><summary>시도 이력 ({state.attempt_history.length}건)</summary><ul className="wf-attempts">{state.attempt_history.map((attempt:Json)=><li key={attempt.attempt}>
      {attempt.attempt}회차 · {attempt.status==='completed'?'완료':workflowRetryErrorLabels[attempt.failure_code] || '실행 실패'}
      <small><time dateTime={attempt.completed_at}>{new Date(attempt.completed_at).toLocaleString('ko-KR')}</time></small>
    </li>)}</ul></details>}
  </li>;
})}</ul>{steps.length>limit&&<button className="outline-button" onClick={()=>setLimit(value=>value+100)}>다음 100개 단계 보기 ({limit}/{steps.length})</button>}</>;}

function DefinitionDetail({id,canAuthor,canExecute,onEdit,onRun}:{id:string;canAuthor:boolean;canExecute:boolean;onEdit:(draft:Json,editing:boolean)=>void;onRun:(id:string)=>void}) {
  const definition=useWorkflowQuery(`/api/v1/workflows/${id}`),readiness=useWorkflowQuery(`/api/v1/workflows/${id}/readiness`),versions=useWorkflowQuery(`/api/v1/workflows/${id}/versions`);
  const mutation=useWorkflowMutation(),[notice,setNotice]=useState(''),[preview,setPreview]=useState<Json|null>(null),[oldVersion,setOldVersion]=useState<Json|null>(null);
  const wf=definition.data;
  if(!wf)return definition.error?<ErrorNotice message={definition.error} onRetry={definition.refresh}/>:<Loading label="업무 흐름을 불러옵니다"/>;
  const start=async(form:HTMLFormElement)=>{
    try {const inputs=workflowFormData(form,wf.inputs_schema || {});const run=await mutation.send(`/api/v1/workflows/${id}/execute`,{inputs,definition_revision:wf.revision});if(run)onRun(run.id);}
    catch(error){mutation.setError(error instanceof Error?error.message:String(error));}
  };
  return <section className="panel wf-detail" aria-label="선택한 업무 흐름">
    <div className="wf-toolbar"><div><span className="eyebrow">{wf.created_by?'내 업무 흐름':'공통 템플릿'}</span><h2>{wf.title}</h2></div><Badge>v{wf.version}</Badge></div><p>{wf.description}</p>
    <div className="wf-toolbar">{canAuthor&&<><button className="outline-button" onClick={()=>{const copy:Json={...wf,workflow_id:newWorkflow().workflow_id,version:'1.0.0',title:`${wf.title} 복사`};delete copy.id;delete copy.created_by;delete copy.revision;onEdit(copy,false);}}>복사해서 만들기</button>
      {wf.created_by&&<button className="outline-button" onClick={()=>{const parts=String(wf.version).split('.');parts[2]=String(BigInt(parts[2])+1n);onEdit({...wf,version:parts.join('.')},true);}}>새 버전 편집</button>}</>}
      <RefreshButton onClick={()=>{definition.refresh();readiness.refresh();versions.refresh();}} loading={definition.loading||readiness.loading}/></div>
    <Steps definition={wf}/>
    <details><summary>저장된 버전</summary><div className="wf-toolbar">{(versions.data?.versions || []).map((version:Json)=><button key={version.version} className="outline-button" onClick={async()=>{const value=await mutation.send(`/api/v1/workflows/${id}/versions/${version.version}`,{},'GET');if(value)setOldVersion(value);}}>v{version.version}</button>)}</div>{oldVersion&&<pre aria-label="이전 버전 정의">{JSON.stringify(oldVersion,null,2)}</pre>}</details>
    <section className="wf-launch"><h3>이 버전 실행하기</h3><p className="wf-hint">실행 완료는 결과 수신·형식 확인 상태입니다. 지식 자동 반영에는 별도의 근거·사실 검증이 적용됩니다.</p>
      {readiness.error&&<ErrorNotice message={readiness.error} onRetry={readiness.refresh}/>}
      {readiness.data?.reason&&<p className="wf-readiness">{readiness.data.reason}</p>}
      {Object.keys(readiness.data?.resolved_roles || {}).length>1&&<p className="wf-hint">담당자 배정: {Object.entries(readiness.data!.resolved_roles).map(([role,value])=>`${role}: ${(value as Json).principal_id}`).join(' · ')}</p>}
      {readiness.data?.steps.filter((step:Json)=>!step.ready).map((step:Json)=><p key={step.step_id} className="wf-readiness"><strong>{step.step_id}</strong> · {step.reason}</p>)}
      {!canExecute&&<p className="wf-readiness">실행하려면 지식 관리 권한이 있는 로컬 계정으로 로그인하세요.</p>}
      <form key={wf.revision} onSubmit={event=>{event.preventDefault();void start(event.currentTarget);}}>
        <WorkflowFields schema={wf.inputs_schema || {type:'object'}} prefix="실행 입력"/>
        <div className="wf-toolbar"><button className="outline-button" type="button" disabled={mutation.busy} onClick={async event=>{
          try {const inputs=workflowFormData(event.currentTarget.closest('form')!,wf.inputs_schema || {});const result=await mutation.send(`/api/v1/workflows/${id}/simulate`,{inputs});if(result){setPreview(result);setNotice('외부 작업 없이 실행 계획을 확인했습니다.');}}
          catch(error){mutation.setError(error instanceof Error?error.message:String(error));}
        }}>영향과 승인 확인</button><button className="primary-button" disabled={!canExecute||!readiness.data?.ready||!!readiness.error||mutation.busy}>{mutation.busy?'처리 중…':'실행 시작'}</button></div>
      </form>
      {notice&&<SuccessNotice message={notice}/>}{mutation.error&&<ErrorNotice message={mutation.error}/>}
      {preview&&<div className="wf-preview"><h4>예상 실행 단계</h4><p>실제 작업은 실행 시작 후 수행합니다. 비용은 연결한 실행기와 외부 서비스에서 확인하세요.</p>{preview.summary?.note&&<p>{preview.summary.note}</p>}{(preview.steps || []).map((step:Json)=><p key={step.step_id}><strong>{step.step_id}</strong>{step.per_item?' · 항목마다':''} · 승인 {(step.required_approvals || []).length?'필요':'없음'} · 외부 호출 {(step.external_calls || []).length}개{step.max_attempts>1?` · 최대 ${step.max_attempts}회 시도`:''}</p>)}</div>}
    </section>
  </section>;
}

function Library({onRun}:{onRun:(id:string)=>void}) {
  const [search,setSearch]=useState(''),[cursor,setCursor]=useState(''),[selected,setSelected]=useState(''),[editor,setEditor]=useState<{draft:Json;editing:boolean}|null>(null),[notice,setNotice]=useState(''),[generation,setGeneration]=useState(0);
  const list=useWorkflowQuery(`/api/v1/workflows?limit=20&q=${encodeURIComponent(search)}${cursor?`&cursor=${encodeURIComponent(cursor)}`:''}`);
  const author=!!list.data?.capabilities.author;
  if(editor)return <WorkflowEditor initial={editor.draft} editing={editor.editing} onClose={()=>setEditor(null)} onSaved={value=>{setEditor(null);setSelected(value.id);setNotice('업무 흐름을 저장했습니다.');setGeneration(n=>n+1);list.refresh();}}/>;
  return <>{notice&&<SuccessNotice message={notice}/>}<div className="wf-toolbar"><label>흐름 찾기<input type="search" aria-label="흐름 찾기" value={search} onChange={event=>{setSearch(event.target.value);setCursor('');}}/></label>{author&&<button className="primary-button" onClick={()=>setEditor({draft:newWorkflow(),editing:false})}>새 업무 흐름</button>}<RefreshButton onClick={list.refresh} loading={list.loading}/></div>
    {list.error&&<ErrorNotice message={list.error} onRetry={list.refresh}/>}
    <div className="wf-layout"><aside className="wf-library" aria-label="업무 흐름 목록">{list.loading&&!list.data?<Loading/>:(list.data?.items || []).map((item:Json)=><button key={item.id} type="button" aria-pressed={selected===item.id} onClick={()=>setSelected(item.id)}><strong>{item.title}</strong><small>v{item.version} · {item.step_count}개 단계 · {item.created_by?'내 흐름':'템플릿'}</small></button>)}
      {list.data&&!list.data.items.length&&<p>저장된 흐름이 없습니다. 새 흐름을 만들거나 검색어를 바꿔보세요.</p>}
      <Pages cursor={cursor} next={list.data?.next_cursor} onChange={setCursor}/></aside>
      {selected?<DefinitionDetail key={`${selected}:${generation}`} id={selected} canAuthor={author} canExecute={!!list.data?.capabilities.execute} onEdit={(draft,editing)=>setEditor({draft,editing})} onRun={onRun}/>:<section className="panel"><Empty title="반복할 업무를 단계로 구성하세요" body="흐름을 선택하면 입력, 단계의 의존 관계, 연결된 실행기를 확인할 수 있습니다."/></section>}
    </div></>;
}

function RunDetail({id,onApprovals}:{id:string;onApprovals:()=>void}) {
  const run=useWorkflowQuery(`/api/v1/workflow-runs/${id}`,'run'),mutation=useWorkflowMutation();
  const data=run.data;
  return <section className="panel wf-detail" aria-label="업무 흐름 실행 결과">
    {run.error&&<ErrorNotice message={run.error} onRetry={run.refresh}/>}
    {!data&&!run.error?<Loading label="실행 상태를 불러옵니다"/>:data&&<>
      <div className="wf-toolbar"><h2>{data.workflow_title}</h2><State value={data.status}/></div><p>v{data.workflow_version} · {formatDate(data.created_at,true)}</p><code className="wf-run-id">{data.id}</code>
      {Object.keys(data.resolved_roles || {}).length>1&&<details><summary>실행 시작 때 배정된 담당자</summary><ul>{Object.entries(data.resolved_roles).map(([role,value])=><li key={role}>{role} · {(value as Json).principal_id}{(value as Json).policy_id?` · 정책 ${(value as Json).policy_id} v${(value as Json).policy_revision}`:''}</li>)}</ul></details>}
      <div className="wf-toolbar"><RefreshButton onClick={run.refresh} loading={run.loading}/><button className="outline-button" disabled={mutation.busy||!!run.error} onClick={async()=>{
        const fresh=await mutation.send(`/api/v1/workflow-runs/${id}`,{},'GET');if(!fresh)return;
        const url=URL.createObjectURL(new Blob([JSON.stringify({...fresh,knowledge_notice:'실행 결과 수신은 지식 사실 검증을 의미하지 않습니다.'},null,2)],{type:'application/json'}));
        const link=document.createElement('a');link.href=url;link.download=`workflow-${id}.json`;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
      }}>실행 기록 내려받기</button>
      {active(data.status)&&<button className="outline-button" disabled={mutation.busy||!!run.error} onClick={async()=>{if(await mutation.send(`/api/v1/workflow-runs/${id}/cancel`,{}))run.refresh();}}>실행 취소</button>}</div>
      {active(data.status)&&<p className="wf-hint">취소하면 후속 실행을 중단합니다. 이미 처리된 외부 변경은 자동으로 되돌리지 않습니다.</p>}
      {mutation.error&&<ErrorNotice message={mutation.error}/>}{data.error&&<ErrorNotice message={data.error}/>}
      {data.step_state?.some((state:Json)=>state.failure_tolerated)&&<p className="wf-readiness">실패를 기록하고 진행한 단계가 있습니다. 단계별 실패 사유와 결과를 확인하세요.</p>}
      <Steps definition={data.runtime_steps?.length?{steps:data.runtime_steps}:data.definition || {steps:[]}} states={data.step_state}/>
      {data.pending_approval&&<div className="wf-readiness"><p>{data.pending_approval.step_id} 단계의 실행 승인이 필요합니다.</p><button className="outline-button" onClick={onApprovals}>승인 화면으로</button></div>}
      {!!data.pending_inputs?.length&&<p className="wf-readiness">사용자 입력을 기다리고 있습니다. 배정된 계정의 ‘내 입력’에서 제출하세요.</p>}
      {(data.pending_failures || []).map((failure:Json)=><WorkflowFailureDecision key={failure.failure_id} runId={id} failure={{...failure,title:data.runtime_steps?.find((step:Json)=>step.id===failure.step_id)?.title}} disabled={!!run.error} onDecided={run.refresh}/>)}
      <details open={data.status==='completed'}><summary>단계별 실제 결과</summary><p className="wf-hint">Agent가 보고한 결과는 별도의 근거·사실 검증을 통과해야 지식으로 자동 반영됩니다.</p><pre>{JSON.stringify(data.outputs,null,2)}</pre></details>
    </>}
  </section>;
}

function Runs({initialId,onApprovals}:{initialId:string;onApprovals:()=>void}) {
  const [selected,setSelected]=useState(initialId),[status,setStatus]=useState(''),[cursor,setCursor]=useState('');
  const list=useWorkflowQuery(`/api/v1/workflow-runs?limit=20&status=${status}${cursor?`&cursor=${encodeURIComponent(cursor)}`:''}`,'list');
  return <><div className="wf-toolbar"><label>실행 상태<select aria-label="업무 흐름 실행 상태" value={status} onChange={event=>{setStatus(event.target.value);setCursor('');}}><option value="">전체</option>{['running','completed','failed','cancelled','compensated'].map(value=><option key={value} value={value}>{labels[value]}</option>)}</select></label><RefreshButton onClick={list.refresh} loading={list.loading}/></div>
    {list.error&&<ErrorNotice message={list.error} onRetry={list.refresh}/>}
    <div className="wf-layout"><aside className="wf-library" aria-label="실행 기록 목록">{(list.data?.items || []).map((item:Json)=><button key={item.id} aria-pressed={selected===item.id} onClick={()=>setSelected(item.id)}><strong>{item.workflow_title}</strong><small>v{item.workflow_version} · {formatDate(item.created_at,true)}</small><State value={item.status}/>{item.pending_failure_count>0&&<Badge tone="amber">실패 판단 {item.pending_failure_count}건 대기</Badge>}</button>)}
      {list.data&&!list.data.items.length&&<p>조건에 맞는 실행 기록이 없습니다.</p>}<Pages cursor={cursor} next={list.data?.next_cursor} onChange={setCursor}/></aside>
      {selected?<RunDetail key={selected} id={selected} onApprovals={onApprovals}/>:<section className="panel"><Empty title="실행 기록을 선택하세요" body="각 단계의 상태와 실제 결과를 확인하고 진행 중인 실행을 취소할 수 있습니다."/></section>}
    </div></>;
}
function Inbox() {
  const [cursor,setCursor]=useState(''),list=useWorkflowQuery(`/api/v1/workflow-inputs?limit=20${cursor?`&cursor=${encodeURIComponent(cursor)}`:''}`,'list');
  return <><div className="wf-toolbar"><p>내 계정에 배정된 입력입니다.</p><RefreshButton onClick={list.refresh} loading={list.loading}/></div>
    {list.error&&<ErrorNotice message={list.error} onRetry={list.refresh}/>}{list.loading&&!list.data&&<Loading/>}
    <div className="wf-inbox">{(list.data?.items || []).map((input:Json)=><WorkflowInput key={`${input.run_id}:${input.step_id}`} input={input} onReceived={list.refresh}/>)}</div>
    {list.data&&!list.data.items.length&&<section className="panel"><Empty title="지금 제출할 입력이 없습니다" body="흐름에서 내 계정의 입력이 필요해지면 이곳에 표시됩니다."/></section>}
    <Pages cursor={cursor} next={list.data?.next_cursor} onChange={setCursor}/></>;
}
export function WorkflowsView({onApprovals=()=>{location.hash='/approvals';}}:{onApprovals?:()=>void}) {
  const [tab,setTab]=useState('library'),[runId,setRunId]=useState('');
  return <div className="page workflows-page"><PageHeading eyebrow="Workflows" title="업무 흐름" description="업무를 단계로 저장하고, 연결된 Agent와 함께 진행하세요."/>
    <div className="wf-tabs" role="tablist" aria-label="업무 흐름 메뉴">{[['library','내 흐름'],['runs','실행 기록'],['inbox','내 입력'],['roles','역할 정책']].map(([id,title])=><button type="button" id={`wf-tab-${id}`} key={id} role="tab" tabIndex={tab===id?0:-1} aria-selected={tab===id} aria-controls="wf-panel" onKeyDown={handleTabKey} onClick={()=>setTab(id)}>{title}</button>)}</div>
    <div id="wf-panel" role="tabpanel" aria-labelledby={`wf-tab-${tab}`}>
      <div hidden={tab!=='library'}><Library onRun={id=>{setRunId(id);setTab('runs');}}/></div>{tab==='runs'&&<Runs initialId={runId} onApprovals={onApprovals}/>} {tab==='inbox'&&<Inbox/>}
      {tab==='roles'&&<WorkflowRolePolicies/>}
    </div>
  </div>;
}
