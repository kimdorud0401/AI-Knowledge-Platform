import { useCallback, useRef, useState } from 'react';
import { api } from '../api';
import { useResource } from '../use-resource';
import { ErrorNotice } from './ui';
import type { Json } from '../types';

export function SaveTaskToResearch({ taskId }: { taskId: string }) {
  const [open,setOpen]=useState(false),[query,setQuery]=useState(''),[spaceId,setSpaceId]=useState('');
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const keys=useRef(new Map<string,string>());
  const load=useCallback((signal:AbortSignal)=>open ? api<Json>(`/api/v1/research-spaces?q=${encodeURIComponent(query)}`,{signal}) : Promise.resolve({spaces:[]}),[open,query]);
  const {data,loading,error:loadError,reload}=useResource(load);
  const save=async (event:React.FormEvent)=>{
    event.preventDefault(); if(busy||!spaceId)return; setBusy(true);setError('');
    if(!keys.current.has(spaceId))keys.current.set(spaceId,crypto.randomUUID());
    try { await api(`/api/v1/research-spaces/${spaceId}/items`,{method:'POST',body:JSON.stringify({kind:'task',task_id:taskId,request_key:keys.current.get(spaceId)})});setNotice('작업 결과를 연구 공간에 저장했습니다.');setOpen(false); }
    catch(value){setError(value instanceof Error?value.message:'결과를 저장하지 못했습니다.');}finally{setBusy(false);}
  };
  return <div className="save-research"><button type="button" className="outline-button" onClick={()=>setOpen(!open)} disabled={busy}>연구 공간에 저장</button>{notice&&<small role="status">{notice}</small>}
    {open&&<form onSubmit={save}><label>연구 공간 찾기<input aria-label="결과를 저장할 연구 공간 찾기" value={query} onChange={event=>{setQuery(event.target.value);setSpaceId('');}}/></label>
      <label>저장할 연구 공간<select aria-label="결과를 저장할 연구 공간" value={spaceId} disabled={busy||loading} onChange={event=>setSpaceId(event.target.value)}><option value="">연구 공간 선택</option>{data?.spaces?.map((space:Json)=><option value={space.id} key={space.id}>{space.title}</option>)}</select></label>
      {(error||loadError)&&<ErrorNotice message={error||loadError} onRetry={reload}/>}<button className="primary-button" disabled={!spaceId||busy}>{busy?'저장 중…':'결과 저장'}</button><a href="#/research">연구 공간 만들기·열기</a>
    </form>}
  </div>;
}
