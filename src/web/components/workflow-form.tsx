import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { ErrorNotice, SuccessNotice } from './ui';
import type { Json } from '../types';

export function useWorkflowMutation() {
  const active = useRef<AbortController | null>(null), keys = useRef(new Map<string,string>());
  const [busy,setBusy] = useState(false),[error,setError] = useState('');
  useEffect(()=>()=>{ active.current?.abort(); },[]);
  const send = async (path:string,body:Json,method='POST') => {
    if (active.current) return null;
    const controller = new AbortController(); active.current=controller; setBusy(true); setError('');
    const fingerprint=JSON.stringify({path,body,method});
    if (!keys.current.has(fingerprint)) keys.current.set(fingerprint,crypto.randomUUID());
    try {
      const value=await api<Json>(path,{method,...(method==='GET'?{}:{body:JSON.stringify(body)}),signal:controller.signal,headers:{'idempotency-key':keys.current.get(fingerprint)!}});
      if (!controller.signal.aborted) keys.current.delete(fingerprint);
      return controller.signal.aborted ? null : value;
    } catch (err) { if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err)); return null; }
    finally { if (!controller.signal.aborted) { active.current=null; setBusy(false); } }
  };
  return {send,busy,error,setError};
}

const simple = (schema:Json) => !schema.$ref && !schema.oneOf && !schema.anyOf && !schema.allOf
  && ['string','number','integer','boolean'].includes(schema.type);
export function WorkflowFields({schema,prefix='입력'}:{schema:Json;prefix?:string}) {
  const properties=Object.entries(schema.properties || {}) as [string,Json][];
  if (schema.$ref || schema.oneOf || schema.anyOf || schema.allOf || !properties.length) return <label>{prefix} JSON
    <textarea name="__json" aria-label={`${prefix} JSON`} defaultValue={JSON.stringify(schema.default || {},null,2)} rows={5} spellCheck={false}/></label>;
  return <>{properties.map(([key,field])=>{
    const required=(schema.required || []).includes(key),label=field.title || key;
    const common={name:key,'aria-label':label,required};
    return <label key={key}><span>{label}{required && <span aria-hidden="true"> *</span>}</span>
      {Array.isArray(field.enum) ? <select {...common} defaultValue={field.default === undefined ? '' : JSON.stringify(field.default)}>
        <option value="">선택하세요</option>{field.enum.map((value:any)=><option key={JSON.stringify(value)} value={JSON.stringify(value)}>{String(value)}</option>)}</select>
      : !simple(field) ? <textarea {...common} defaultValue={JSON.stringify(field.default ?? (field.type==='array'?[]:{}),null,2)} rows={4} spellCheck={false}/>
      : field.type==='boolean' ? <select {...common} defaultValue={field.default===undefined?'':String(field.default)}><option value="">선택하세요</option><option value="true">예</option><option value="false">아니요</option></select>
      : field.type==='string' ? <textarea {...common} defaultValue={field.default || ''} minLength={field.minLength} maxLength={field.maxLength} rows={2}/>
      : <input {...common} aria-label={label} type="number" defaultValue={field.default ?? ''} step={field.type==='integer'?1:'any'} min={field.minimum} max={field.maximum}/>}
      {field.description && <small>{field.description}</small>}
    </label>;
  })}</>;
}

export function workflowFormData(form:HTMLFormElement,schema:Json):Json {
  const data=new FormData(form);
  if (data.has('__json')) {
    const parsed=JSON.parse(String(data.get('__json')));
    if (!parsed || typeof parsed!=='object' || Array.isArray(parsed)) throw new Error('입력은 JSON 객체여야 합니다.');
    return parsed;
  }
  const result:Json={};
  for (const [key,field] of Object.entries(schema.properties || {}) as [string,Json][]) {
    const raw=String(data.get(key) ?? '');
    if (raw==='') { if ((schema.required || []).includes(key)) throw new Error(`${field.title || key}을 입력하세요.`); continue; }
    result[key]=Array.isArray(field.enum) || !simple(field) || field.type!=='string' ? JSON.parse(raw) : raw;
  }
  return result;
}

export function WorkflowInput({input,onReceived}:{input:Json;onReceived:()=>void}) {
  const mutation=useWorkflowMutation(),[received,setReceived]=useState(false),keys=useRef(new Map<string,string>());
  const schema=input.form_schema || {type:'object'};
  return <section className="wf-input panel" aria-label={`${input.workflow_title} 입력`}>
    <h3>{input.workflow_title}</h3><p>담당 단계: {input.step_id}{input.item_index!==undefined?` · ${input.item_index+1}번째 항목`:''}{input.deadline_at ? ` · 입력 기한 ${new Date(input.deadline_at).toLocaleString('ko-KR')}`:''}</p>
    {input.context && Object.keys(input.context).length>0 && <details><summary>입력에 필요한 맥락</summary><pre>{JSON.stringify(input.context,null,2)}</pre></details>}
    {received || input.received ? <SuccessNotice message="입력을 접수했습니다. 다음 단계로 진행되면 입력함에서 사라집니다."/> : <form onSubmit={async event=>{
      event.preventDefault();
      try {
        const data=workflowFormData(event.currentTarget,schema),fingerprint=JSON.stringify(data);
        if (!keys.current.has(fingerprint)) keys.current.set(fingerprint,crypto.randomUUID());
        const result=await mutation.send(`/api/v1/workflow-runs/${input.run_id}/steps/${input.step_id}/input`,{data,request_key:keys.current.get(fingerprint)});
        if (result) { setReceived(true); onReceived(); }
      } catch(error) { mutation.setError(error instanceof Error ? error.message:String(error)); }
    }}><WorkflowFields schema={schema}/><p className="wf-hint">입력 제출은 지식의 사실 검증이나 게시 승인을 대신하지 않습니다.</p>
      {mutation.error && <ErrorNotice message={mutation.error}/>}
      <button className="primary-button" disabled={mutation.busy}>{mutation.busy?'제출 중…':'입력 제출'}</button>
    </form>}
  </section>;
}
