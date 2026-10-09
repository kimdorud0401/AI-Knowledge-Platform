import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { ErrorNotice } from './ui';
import { useWorkflowMutation } from './workflow-form';
import type { Json } from '../types';
import { WorkflowRoleDeclarations, WorkflowRoleAssignment, WorkflowApprovalRole } from './workflow-roles';

export const workflowStepNames:Record<string,string>={agent:'원격 Agent',manual:'사용자 입력',condition:'조건 분기',wait:'대기',tool:'도구',connector:'연결기',map:'반복',approval:'승인'};
export const workflowRetryErrorLabels:Record<string,string>={DELEGATION_LEASE_EXPIRED:'Agent 응답 중단',DELEGATION_EXPIRED:'작업 수명 만료',AGENT_REPORTED_FAILURE:'Agent가 보고한 실패',MODEL_TIMEOUT:'모델 응답 시간 초과',MODEL_CONNECTION_FAILED:'모델 연결 실패'};
function FailureEditor({step,label,onChange}:{step:Json;label:string;onChange:(value:string|undefined)=>void}) {
  if(step.mode!=='analysis')return null;
  return <label>재시도 후에도 실패하면<select aria-label={`${label} 실패 후 처리`} value={step.on_failure ?? ''} onChange={event=>onChange(event.target.value || undefined)}>
    <option value="">흐름 기본 설정 사용</option><option value="fail">실행 실패 처리</option><option value="continue">실패를 기록하고 계속 진행</option><option value="escalate">소유자의 판단 대기</option>
  </select><small>분석 실패에 적용합니다. 권한 오류와 취소는 실행을 중단합니다.</small></label>;
}
function RetryEditor({step,label,onChange,core=false}:{step:Json;label:string;onChange:(value:Json|undefined)=>void;core?:boolean}) {
  if(!core && step.mode!=='analysis' || step.approval_policy!=null)return null;
  const codes=core?['MODEL_TIMEOUT','MODEL_CONNECTION_FAILED']:['DELEGATION_LEASE_EXPIRED','DELEGATION_EXPIRED','AGENT_REPORTED_FAILURE'];
  const value=step.retry || {},selected:string[]=value.retryable_errors ?? codes.slice(0,2);
  return <fieldset><legend>실패 시 재시도</legend>
    <label className="wf-check"><input type="checkbox" aria-label={`${label} 자동 재시도`} checked={!!step.retry}
      onChange={event=>onChange(event.target.checked?{max_attempts:3,backoff_seconds:30,retryable_errors:selected}:undefined)}/>{core?'읽기 도구 자동 재시도':'조사·분석 작업 자동 재시도'}</label>
    {step.retry&&<><div className="wf-two"><label>전체 시도 횟수<input aria-label={`${label} 전체 시도 횟수`} type="number" min={1} max={10} required value={value.max_attempts ?? 1}
      onChange={event=>onChange({...value,max_attempts:Number(event.target.value)})}/></label>
      <label>다시 시도하기 전 대기 (초)<input aria-label={`${label} 재시도 대기 시간`} type="number" min={0} max={86400} required value={value.backoff_seconds ?? 30}
        onChange={event=>onChange({...value,backoff_seconds:Number(event.target.value)})}/></label></div><p className="wf-hint">전체 시도 횟수에는 첫 실행도 포함됩니다.</p>
      {codes.map(code=><label key={code} className="wf-check"><input type="checkbox" aria-label={`${label} ${workflowRetryErrorLabels[code]} 재시도`} checked={selected.includes(code)}
        onChange={event=>onChange({...value,retryable_errors:event.target.checked?[...selected,code]:selected.filter(item=>item!==code)})}/>{workflowRetryErrorLabels[code]}</label>)}
      <p className="wf-hint">각 시도는 호출 한도를 사용합니다. 입력과 실행기를 유지하며, 권한 변경·취소·전체 기한 만료 시 중단합니다.</p>
    </>}
  </fieldset>;
}
export const newWorkflow = ():Json => ({workflow_id:`wf_${crypto.randomUUID().replaceAll('-','')}`,title:'새 업무 흐름',description:'',version:'1.0.0',runtime:'durable',
  inputs_schema:{type:'object',properties:{question:{type:'string',title:'업무 요청'}},required:['question']},
  steps:[{id:'review',type:'manual',title:'진행할 내용 확인',assignee_role:'requester',inputs:{question:'${inputs.question}'},
    form_schema:{type:'object',properties:{answer:{type:'string',title:'확인 내용'}},required:['answer']},depends_on:[]}]});
function stepDefaults(type:string,id:string):Json {
  if(type==='approval') return {id,type,policy:'',summary_template:'검토 후 다음 단계 진행',inputs:{}};
  if(type==='tool') return {id,type,runtime:'core',tool:'knowledge.search',inputs:{query:'${inputs.question}',max_results:5}};
  if(type==='agent') return {id,type,runtime:'remote',profile:'general',mode:'analysis',objective:'',inputs:{request:'${inputs}'}};
  if(type==='manual') return {id,type,assignee_role:'requester',form_schema:{type:'object',properties:{answer:{type:'string',title:'입력 내용'}},required:['answer']}};
  if(type==='condition') return {id,type,checks:[{left:'${inputs.proceed}',op:'eq',right:true}],then:[],else:[]};
  if(type==='map') return {id,type,items:'${inputs.items}',max_concurrency:1,failure_threshold:0,
    step:{...stepDefaults('agent','process_item'),inputs:{item:'${item}',index:'${item_index}'}}};
  return {id,type:'wait',until:{duration_seconds:60}};
}
function JsonField({label,value,onChange,onError}:{label:string;value:any;onChange:(value:any)=>void;onError:(error:string)=>void}) {
  const [raw,setRaw]=useState(JSON.stringify(value,null,2)),previous=useRef(value);
  useEffect(()=>{if(previous.current!==value){previous.current=value;setRaw(JSON.stringify(value,null,2));onError('');}},[value]);
  return <label>{label}<textarea aria-label={label} rows={5} value={raw} spellCheck={false} onChange={event=>{
    setRaw(event.target.value);
    try { const next=JSON.parse(event.target.value);previous.current=next;onChange(next);onError(''); }
    catch { onError(`${label}: 올바른 JSON을 입력하세요.`); }
  }}/></label>;
}
function SchemaEditor({value,onChange,label}:{value:Json;onChange:(schema:Json)=>void;label:string}) {
  const properties=value.properties || {},required:string[]=value.required || [];
  return <fieldset><legend>{label}</legend>
    {Object.entries(properties).map(([key,field])=>{const item=(field && typeof field==='object' ? field : {}) as Json; return <div className="wf-field-row" key={key}>
      <label>필드 이름<input aria-label={`${label} ${key} 이름`} value={item.title || key} onChange={event=>onChange({...value,properties:{...properties,[key]:{...item,title:event.target.value}}})}/><small>{key}</small></label>
      <label>입력 종류<select aria-label={`${label} ${key} 종류`} value={item.type || 'string'} onChange={event=>onChange({...value,properties:{...properties,[key]:{...item,type:event.target.value}}})}>
        <option value="string">텍스트</option><option value="number">숫자</option><option value="integer">정수</option><option value="boolean">예·아니요</option><option value="object">JSON 객체</option><option value="array">JSON 목록</option>
      </select></label>
      <label className="wf-check"><input type="checkbox" aria-label={`${label} ${key} 필수`} checked={required.includes(key)} onChange={event=>onChange({...value,required:event.target.checked?[...required,key]:required.filter(x=>x!==key)})}/>필수</label>
      <button type="button" className="text-button" aria-label={`${label} ${key} 삭제`} onClick={()=>{const next={...properties};delete next[key];onChange({...value,properties:next,required:required.filter(x=>x!==key)});}}>삭제</button>
    </div>;})}
    <button type="button" className="outline-button" onClick={()=>{let n=1;while(properties[`field_${n}`]) n++;onChange({...value,type:'object',properties:{...properties,[`field_${n}`]:{type:'string',title:'새 입력'}}});}}>입력 항목 추가</button>
  </fieldset>;
}

function CoreToolEditor({step,label,tools,onChange,onError}:{step:Json;label:string;tools:Json[];onChange:(value:Json)=>void;onError:(label:string,error:string)=>void}) {
  const selected=tools.find(tool=>tool.name===step.tool);
  return <fieldset><legend>내장 도구 실행</legend>
    <label>사용할 도구<select aria-label={`${label} 사용할 도구`} value={step.tool || ''} required onChange={event=>onChange({tool:event.target.value,runtime:'core',...(tools.find(tool=>tool.name===event.target.value)?.replay_policy!=='read'?{retry:undefined}:{})})}>
      <option value="">도구 선택</option>{!selected&&step.tool&&<option value={step.tool}>{step.tool} · 사용 권한 확인 필요</option>}
      {tools.map(tool=><option key={tool.name} value={tool.name}>{tool.name}</option>)}
    </select></label>
    {selected&&<><p>{selected.description}</p><p className="wf-hint">{selected.approval_required?'실행 전 승인을 기다립니다.':selected.replay_policy==='verified'?'출처·사실 검증을 통과한 변경만 자동 반영합니다.':'현재 계정의 권한 범위로 실행합니다.'}</p>
      <details><summary>도구 입력 형식 보기</summary><pre>{JSON.stringify(selected.input_schema,null,2)}</pre></details></>}
    <JsonField label={`${label} 도구 입력`} value={step.inputs || {}} onChange={value=>{if(!value||typeof value!=='object'||Array.isArray(value))throw new Error();onChange({inputs:value});}} onError={error=>onError(`${label} 도구 입력`,error)}/>
    {selected?.replay_policy==='read'&&<RetryEditor step={step} label={label} core onChange={retry=>onChange({retry})}/>}
    <p className="wf-hint">앞 단계 결과를 입력으로 연결할 수 있습니다. 예: {'${steps.search.output.data}'}. 재시작 시 조회 작업을 이어서 처리하며, 결과를 확인할 수 없는 변경 작업은 멈춥니다.</p>
  </fieldset>;
}

function MapEditor({step,label,onChange,executors,tools,roles,onError,depth=0}:{step:Json;label:string;onChange:(step:Json)=>void;executors:Json[];tools:Json[];roles:Json;onError:(label:string,error:string)=>void;depth?:number}) {
  const child=step.step || stepDefaults('agent','process_item'),patch=(value:Json)=>onChange({...step,...value});
  const patchChild=(value:Json)=>patch({step:{...child,...value}});
  return <fieldset className="wf-map-editor"><legend>항목별 반복 설정</legend>
    {typeof step.items==='string'?<label>반복할 목록<input aria-label={`${label} 반복할 목록`} value={step.items} required onChange={event=>patch({items:event.target.value})}/>
      <small>시작 입력의 목록이나 앞 단계 결과를 선택합니다. 예: {'${inputs.items}'}</small></label>:<JsonField label={`${label} 반복할 목록`} value={step.items || []} onChange={items=>patch({items})} onError={error=>onError(`${label} 목록`,error)}/>}
    <div className="wf-two"><label>동시에 처리할 항목 수<input aria-label={`${label} 동시 처리 수`} type="number" min={1} max={16} required value={step.max_concurrency ?? 1} onChange={event=>patch({max_concurrency:Number(event.target.value)})}/></label>
      <label>허용할 실패 수<input aria-label={`${label} 허용 실패 수`} type="number" min={0} max={1024} required value={step.failure_threshold ?? 0} onChange={event=>patch({failure_threshold:Number(event.target.value)})}/></label></div>
    <p className="wf-hint">실패한 항목은 결과에 남습니다. 권한 변경이나 외부 변경 결과를 확인할 수 없는 경우에는 전체 실행을 중단합니다.</p>
    <label>각 항목에서 할 일<select aria-label={`${label} 항목 단계 종류`} value={child.type} onChange={event=>{
      const type=event.target.value;
      patch({step:{...stepDefaults(type,child.id),...(type==='map'?{items:'${item}'}:type==='tool'?{inputs:{query:'${item}',max_results:5},compensation:'manual'}:{inputs:{item:'${item}',index:'${item_index}'}})}});onError(`${label} 항목 정의`,'');
    }}>{['agent','tool','manual','approval','wait',...(depth<7?['map']:[])].map(type=><option key={type} value={type}>{workflowStepNames[type]}</option>)}
      {!['agent','tool','manual','approval','wait','map'].includes(child.type)&&<option value={child.type}>{workflowStepNames[child.type] || child.type} · 고급 정의</option>}</select></label>
    {child.type==='tool'&&child.runtime==='core'&&<CoreToolEditor step={child} label={`${label} 항목`} tools={tools} onChange={patchChild} onError={onError}/>}
    {child.type==='agent'&&<><label>실행기<select aria-label={`${label} 항목 실행기`} value={child.executor_id || ''} onChange={event=>{const executor=executors.find(item=>item.id===event.target.value);patchChild({executor_id:executor?.id,executor_revision:executor?.revision,profile:executor?.profile || child.profile});}}>
      <option value="">프로필로 선택</option>{executors.map(executor=><option key={executor.id} value={executor.id}>{executor.name || executor.profile} · {executor.state==='ready'?'연결됨':'연결 확인 필요'}</option>)}</select></label>
      <div className="wf-two"><label>실행기 프로필<input aria-label={`${label} 항목 프로필`} value={child.profile || ''} required onChange={event=>patchChild({profile:event.target.value})}/></label>
        <label>작업 범위<select aria-label={`${label} 항목 작업 범위`} value={child.mode || 'analysis'} onChange={event=>patchChild({mode:event.target.value,...(event.target.value==='external_action'?{retry:undefined,on_failure:undefined}:{})})}><option value="analysis">조사·산출물 작성</option><option value="external_action">외부 변경 · 항목마다 승인 필요</option></select></label></div>
      <label>항목마다 Agent에게 맡길 일<textarea aria-label={`${label} 항목 업무 요청`} value={child.objective || ''} required rows={3} onChange={event=>patchChild({objective:event.target.value})}/></label>
      <RetryEditor step={child} label={`${label} 항목`} onChange={retry=>patchChild({retry})}/>
      <FailureEditor step={child} label={`${label} 항목`} onChange={on_failure=>patchChild({on_failure})}/>
    </>}
    {child.type==='manual'&&<><WorkflowRoleAssignment step={child} label={`${label} 항목`} roles={roles} onChange={patchChild}/><SchemaEditor label={`${label} 항목 입력 폼`} value={child.form_schema || {type:'object'}} onChange={value=>patchChild({form_schema:value})}/></>}
    {child.type==='approval'&&<WorkflowApprovalRole step={child} label={`${label} 항목`} roles={roles} onChange={patchChild}/>}
    {child.type==='agent'&&<WorkflowApprovalRole step={child} label={`${label} 항목`} roles={roles} onChange={patchChild} optional/>}
    {child.type==='wait'&&child.until?.duration_seconds!==undefined&&<label>항목별 대기 시간 (초)<input aria-label={`${label} 항목 대기 시간`} type="number" min={0} max={31536000} required value={child.until.duration_seconds} onChange={event=>patchChild({until:{duration_seconds:Number(event.target.value)}})}/></label>}
    {child.type==='map'&&depth<8&&<MapEditor step={child} label={`${label} 하위 반복`} onChange={value=>patch({step:value})} executors={executors} tools={tools} roles={roles} onError={onError} depth={depth+1}/>}
    <details><summary>항목에 전달할 입력·조건 편집</summary><p className="wf-hint">현재 항목은 {'${item}'}, 순번은 {'${item_index}'}로 전달합니다. 조건과 이벤트 대기도 설정할 수 있습니다.</p>
      <JsonField label={`${label} 항목 정의`} value={child} onChange={value=>{if(!value||typeof value.id!=='string'||typeof value.type!=='string')throw new Error();patch({step:value});}} onError={error=>onError(`${label} 항목 정의`,error)}/>
    </details>
  </fieldset>;
}

export function WorkflowEditor({initial,editing,onSaved,onClose}:{initial:Json;editing:boolean;onSaved:(value:Json)=>void;onClose:()=>void}) {
  const [draft,setDraft]=useState<Json>(initial),[errors,setErrors]=useState<Record<string,string>>({}),[executors,setExecutors]=useState<Json[]>([]),[advanced,setAdvanced]=useState(false);
  const [tools,setTools]=useState<Json[]>([]),[toolError,setToolError]=useState('');
  const [policies,setPolicies]=useState<Json[]>([]),[roleError,setRoleError]=useState('');
  const mutation=useWorkflowMutation();
  useEffect(()=>{const controller=new AbortController();api<Json>('/api/v1/agent-executors',{signal:controller.signal}).then(value=>{if(!controller.signal.aborted)setExecutors(value.executors || []);}).catch(()=>{});return()=>controller.abort();},[]);
  useEffect(()=>{const controller=new AbortController();api<Json>('/api/v1/workflow-tools',{signal:controller.signal}).then(value=>{if(!controller.signal.aborted)setTools(value.tools || []);})
    .catch(error=>{if(!controller.signal.aborted)setToolError(error instanceof Error?error.message:'도구 목록을 불러오지 못했습니다.');});return()=>controller.abort();},[]);
  useEffect(()=>{const controller=new AbortController();api<Json>('/api/v1/workflow-role-policies',{signal:controller.signal}).then(value=>{if(!controller.signal.aborted)setPolicies(value.policies || []);})
    .catch(error=>{if(!controller.signal.aborted)setRoleError(error instanceof Error?error.message:'역할 정책을 불러오지 못했습니다.');});return()=>controller.abort();},[]);
  const patch=(change:Json)=>setDraft(old=>({...old,...change}));
  const steps:Json[]=draft.steps || [];
  const patchStep=(index:number,change:Json)=>patch({steps:steps.map((step,i)=>i===index?{...step,...change}:step)});
  const jsonField=(label:string,value:any,change:(value:any)=>void)=><JsonField label={label} value={value} onChange={change} onError={error=>setErrors(old=>({...old,[label]:error}))}/>;
  return <section className="panel wf-editor" aria-label="업무 흐름 편집기">
    <div className="wf-toolbar"><h2>{editing?'새 버전 편집':'업무 흐름 만들기'}</h2><button type="button" className="text-button" disabled={mutation.busy} onClick={onClose}>편집 닫기 · 변경 버리기</button></div>
    <p className="wf-hint">의존 단계가 끝나면 다음 단계가 시작됩니다. 기존 실행은 시작 당시의 버전을 사용합니다.</p>
    {toolError&&<ErrorNotice message={toolError}/>}
    {roleError&&<ErrorNotice message={roleError}/>}
    <form onSubmit={async event=>{
      event.preventDefault(); if(Object.values(errors).some(Boolean))return;
      const body=editing?{definition:draft,revision:initial.revision}:{definition:draft};
      const saved=await mutation.send(editing?`/api/v1/workflows/${initial.workflow_id}`:'/api/v1/workflows',body,editing?'PUT':'POST');
      if(saved)onSaved(saved);
    }}>
      <div className="wf-two"><label>흐름 이름<input aria-label="흐름 이름" value={draft.title || ''} required onChange={event=>patch({title:event.target.value})}/></label>
        <label>버전<input aria-label="흐름 버전" value={draft.version || ''} pattern="[0-9]+\.[0-9]+\.[0-9]+" required onChange={event=>patch({version:event.target.value})}/></label></div>
      <label>설명<textarea aria-label="흐름 설명" value={draft.description || ''} rows={2} onChange={event=>patch({description:event.target.value})}/></label>
      <label>전체 Agent·도구 동시 실행 수<input aria-label="전체 원격 동시 실행 수" type="number" min={1} max={16} required value={draft.max_concurrency ?? 1} onChange={event=>patch({max_concurrency:Number(event.target.value)})}/></label>
      <label>분석 실패 기본 처리<select aria-label="분석 실패 기본 처리" value={draft.on_failure || 'fail'} onChange={event=>patch({on_failure:event.target.value})}>
        <option value="fail">실행 실패 처리</option><option value="escalate">소유자의 판단 대기</option>
      </select><small>원격 분석 작업의 재시도가 끝난 뒤 적용합니다. 다른 종류의 오류는 기존 중단·복구 정책을 따릅니다.</small></label>
      <SchemaEditor label="시작할 때 받는 입력" value={draft.inputs_schema || {type:'object'}} onChange={value=>patch({inputs_schema:value})}/>
      <WorkflowRoleDeclarations roles={draft.roles || {}} policies={policies} onChange={roles=>patch({roles})}/>
      <div className="wf-step-list">{steps.map((step,index)=><fieldset className="wf-step-editor" key={step.id}>
        <legend><code>{step.id}</code> · {workflowStepNames[step.type] || step.type}</legend>
        <div className="wf-two"><label>단계 이름<input aria-label={`${step.id} 단계 이름`} value={step.title || ''} onChange={event=>patchStep(index,{title:event.target.value})}/></label>
          <label>단계 종류<select aria-label={`${step.id} 단계 종류`} value={step.type} onChange={event=>{
            const next:Json={steps:steps.map((item,i)=>i===index?{...stepDefaults(event.target.value,step.id),title:step.title,depends_on:step.depends_on}:item)};
            if(event.target.value==='map'&&!draft.inputs_schema?.properties?.items)next.inputs_schema={...(draft.inputs_schema || {type:'object'}),properties:{...draft.inputs_schema?.properties,items:{type:'array',title:'처리할 항목'}},required:[...new Set([...(draft.inputs_schema?.required || []),'items'])]};
            patch(next);setErrors(old=>Object.fromEntries(Object.entries(old).filter(([label])=>!label.startsWith(`${step.id} `))));
          }}>{Object.entries(workflowStepNames).map(([key,name])=><option key={key} value={key} disabled={!['agent','tool','manual','approval','condition','wait','map'].includes(key)}>{name}</option>)}</select></label></div>
        <fieldset className="wf-dependencies"><legend>먼저 끝나야 하는 단계</legend>{steps.filter(item=>item.id!==step.id).map(item=><label className="wf-check" key={item.id}><input type="checkbox" aria-label={`${step.id} 선행 단계 ${item.title || item.id}`} checked={(step.depends_on || []).includes(item.id)} onChange={event=>patchStep(index,{depends_on:event.target.checked?[...(step.depends_on || []),item.id]:(step.depends_on || []).filter((id:string)=>id!==item.id)})}/>{item.title || item.id}</label>)}
          <label>합류 조건<select aria-label={`${step.id} 합류 조건`} value={step.join || 'all'} onChange={event=>patchStep(index,{join:event.target.value})}><option value="all">모든 의존 단계 완료</option><option value="any">모두 종료되고 하나 이상 완료</option></select></label>
        </fieldset>
        {step.type==='map'&&<MapEditor step={step} label={step.id} onChange={value=>patchStep(index,value)} executors={executors} tools={tools} roles={draft.roles || {}} onError={(label,error)=>setErrors(old=>({...old,[label]:error}))}/>}
        {step.type==='approval'&&<><WorkflowApprovalRole step={step} label={step.id} roles={draft.roles || {}} onChange={value=>patchStep(index,value)}/>
          <label>승인 요청 내용<textarea aria-label={`${step.id} 승인 요청 내용`} required value={step.summary_template || ''} onChange={event=>patchStep(index,{summary_template:event.target.value})}/></label>
          {jsonField(`${step.id} 승인 검토 자료`,step.inputs || {},value=>patchStep(index,{inputs:value}))}<p className="wf-hint">지정된 사람의 승인을 기다립니다. 지식 변경의 사실 검증은 별도로 적용됩니다.</p></>}
        {step.type==='tool'&&step.runtime==='core'&&<CoreToolEditor step={step} label={step.id} tools={tools} onChange={value=>patchStep(index,value)} onError={(label,error)=>setErrors(old=>({...old,[label]:error}))}/>}
        {step.type==='agent' && <><label>실행기<select aria-label={`${step.id} 실행기`} value={step.executor_id || ''} onChange={event=>{const executor=executors.find(item=>item.id===event.target.value);patchStep(index,{executor_id:executor?.id,executor_revision:executor?.revision,profile:executor?.profile || step.profile});}}>
          <option value="">프로필로 선택</option>{executors.map(executor=><option key={executor.id} value={executor.id}>{executor.name || executor.profile} · {executor.state==='ready'?'연결됨':executor.state==='offline'?'연결 대기':'사용 불가'}</option>)}</select></label>
          <div className="wf-two"><label>실행기 프로필<input aria-label={`${step.id} 프로필`} value={step.profile || ''} required onChange={event=>patchStep(index,{profile:event.target.value})}/></label>
          <label>작업 범위<select aria-label={`${step.id} 작업 범위`} value={step.mode || 'analysis'} onChange={event=>patchStep(index,{mode:event.target.value,...(event.target.value==='external_action'?{retry:undefined,on_failure:undefined}:{})})}><option value="analysis">조사·산출물 작성</option><option value="external_action">외부 변경 · 실행 승인 필요</option></select></label></div>
          <label>Agent에게 맡길 일<textarea aria-label={`${step.id} 업무 요청`} required rows={3} value={step.objective || ''} onChange={event=>patchStep(index,{objective:event.target.value})}/></label>
          <RetryEditor step={step} label={step.id} onChange={retry=>patchStep(index,{retry})}/>
          <FailureEditor step={step} label={step.id} onChange={on_failure=>patchStep(index,{on_failure})}/>
          <WorkflowApprovalRole step={step} label={step.id} roles={draft.roles || {}} onChange={value=>patchStep(index,value)} optional/>
          {jsonField(`${step.id} 전달할 입력`,step.inputs || {},value=>patchStep(index,{inputs:value}))}
        </>}
        {step.type==='manual' && <><SchemaEditor label={`${step.id} 입력 폼`} value={step.form_schema || {type:'object'}} onChange={value=>patchStep(index,{form_schema:value})}/>
          <WorkflowRoleAssignment step={step} label={step.id} roles={draft.roles || {}} onChange={value=>patchStep(index,value)}/></>}
        {step.type==='wait' && <><label>대기 방식<select aria-label={`${step.id} 대기 방식`} value={step.until?.duration_seconds!==undefined?'timer':'event'} onChange={event=>patchStep(index,{until:event.target.value==='timer'?{duration_seconds:60}:{event_type:'report.ready',correlation:'${instance.id}'}})}><option value="timer">시간</option><option value="event">외부 이벤트</option></select></label>
          {step.until?.duration_seconds!==undefined?<label>대기 시간 (초)<input aria-label={`${step.id} 대기 시간`} type="number" min={0} max={31536000} value={step.until.duration_seconds} onChange={event=>patchStep(index,{until:{duration_seconds:Number(event.target.value)}})}/></label>:<>
            <label>이벤트 종류<input aria-label={`${step.id} 이벤트 종류`} required value={step.until?.event_type || ''} onChange={event=>patchStep(index,{until:{...step.until,event_type:event.target.value}})}/></label>
            <label>이벤트 연결 값<input aria-label={`${step.id} 이벤트 연결 값`} required value={step.until?.correlation || ''} onChange={event=>patchStep(index,{until:{...step.until,correlation:event.target.value}})}/></label></>}
        </>}
        {step.type==='condition' && <>{jsonField(`${step.id} 비교 조건`,step.checks || [],value=>patchStep(index,{checks:value}))}
          {(['then','else'] as const).map(branch=><fieldset key={branch}><legend>{branch==='then'?'조건을 만족할 때':'만족하지 않을 때'}</legend>{steps.filter(item=>item.id!==step.id).map(item=><label key={item.id} className="wf-check"><input type="checkbox" aria-label={`${step.id} ${branch==='then'?'참':'거짓'} 분기 ${item.title || item.id}`} checked={(step[branch] || []).includes(item.id)} onChange={event=>{
            const selected=event.target.checked?[...(step[branch] || []),item.id]:(step[branch] || []).filter((id:string)=>id!==item.id);
            patch({steps:steps.map((other,i)=>i===index?{...other,[branch]:selected}:other.id===item.id&&event.target.checked?{...other,depends_on:[...new Set([...(other.depends_on || []),step.id])]}:other)});
          }}/>{item.title || item.id}</label>)}</fieldset>)}</>}
        <button type="button" className="text-button" disabled={steps.length===1} onClick={()=>{patch({steps:steps.filter((_,i)=>i!==index).map(item=>({...item,depends_on:(item.depends_on || []).filter((id:string)=>id!==step.id),...(item.type==='condition'?{then:(item.then || []).filter((id:string)=>id!==step.id),else:(item.else || []).filter((id:string)=>id!==step.id)}:{})}))});setErrors(old=>Object.fromEntries(Object.entries(old).filter(([label])=>!label.startsWith(`${step.id} `))));}}>이 단계 삭제</button>
      </fieldset>)}</div>
      <button className="outline-button" type="button" onClick={()=>{let n=1;while(steps.some(step=>step.id===`step_${n}`))n++;patch({steps:[...steps,{...stepDefaults('agent',`step_${n}`),depends_on:steps.length?[steps.at(-1)!.id]:[]}]});}}>단계 추가</button>
      <button type="button" className="text-button" onClick={()=>{setAdvanced(value=>!value);setErrors(old=>({...old,'전체 정의 JSON':''}));}} aria-expanded={advanced}>전체 정의 JSON {advanced?'닫기':'편집'}</button>
      {advanced && jsonField('전체 정의 JSON',draft,value=>{if(!value || typeof value.title!=='string' || typeof value.version!=='string' || !Array.isArray(value.steps)
        || value.steps.some((step:any)=>!step||typeof step.id!=='string'||typeof step.type!=='string'||['depends_on','then','else'].some(key=>step[key]!==undefined&&!Array.isArray(step[key]))))throw new Error();setDraft(value);})}
      {Object.values(errors).filter(Boolean).map(message=><ErrorNotice key={message} message={message}/>)}
      {mutation.error && <ErrorNotice message={mutation.error}/>}
      <div className="wf-toolbar"><button className="primary-button" disabled={mutation.busy || Object.values(errors).some(Boolean)}>{mutation.busy?'저장 중…':editing?'새 버전 저장':'흐름 저장'}</button><small>저장 후 입력과 실행 준비 상태를 확인할 수 있습니다.</small></div>
    </form>
  </section>;
}
