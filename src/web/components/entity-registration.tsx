import {useRef,useState} from 'react';
import {api} from '../api';
import type {Json} from '../types';
import {ErrorNotice} from './ui';
import {KnowledgeChangeDetails} from './knowledge-change-details';

export function EntityRegistration({onApplied}:{onApplied:()=>void}) {
 const [documentId,setDocumentId]=useState(''),[data,setData]=useState<Json|null>(null),[selected,setSelected]=useState(0);
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[result,setResult]=useState<Json|null>(null);
 const pending=useRef(false),request=useRef<Json|null>(null);
 const load=async()=>{
  setBusy(true);setError('');setData(null);setResult(null);request.current=null;
  try{setData(await api<Json>('/api/v1/entity-registration-sources/'+encodeURIComponent(documentId.trim())));setSelected(0);}
  catch(value){setError(value instanceof Error?value.message:'원문을 확인하지 못했습니다.');}finally{setBusy(false);}
 };
 const item=data?.items[selected];
 const submit=async()=>{
  if(!item||pending.current)return;pending.current=true;setBusy(true);setError('');setResult(null);
  try{
   request.current||={target_type:'entity',claims:[],request_key:crypto.randomUUID(),entity:item.entity,...(item.target_id?{target_id:item.target_id,base_revision:item.base_revision}:{})};
   const change=await api<Json>('/api/v1/knowledge-changes',{method:'POST',body:JSON.stringify(request.current)});request.current=null;
   setResult(change);if(change.status==='applied'){setData(null);onApplied();}
  }catch(value){setError(value instanceof Error?value.message:'등록하지 못했습니다.');}finally{pending.current=false;setBusy(false);}
 };
 return <section className="panel" aria-label="원천 ID 등록">
  <h3>원천 ID로 개체 등록</h3><p>검수된 JSON 원문의 개체 목록을 확인하고 등록합니다. 문서 속 이름은 원문에 명시된 문서·버전 대응이 있을 때만 연결됩니다.</p>
  <form onSubmit={event=>{event.preventDefault();void load();}}><label>등록 근거 문서 ID<input aria-label="등록 근거 문서 ID" value={documentId} disabled={busy} onChange={event=>{setDocumentId(event.target.value);setData(null);setResult(null);}} required/></label>
   <button type="submit" className="outline-button" disabled={busy||!documentId.trim()}>{busy?'처리 중…':'개체 목록 확인'}</button></form>
  {error&&<ErrorNotice message={error}/>}
  {data&&<><label>등록할 개체<select aria-label="등록할 개체" value={selected} disabled={busy} onChange={event=>{setSelected(Number(event.target.value));request.current=null;setResult(null);}}>
   {data.items.map((entry:Json,index:number)=><option key={index} value={index}>{entry.entity.name} · {entry.entity.namespace}/{entry.entity.source_id}</option>)}</select></label>
   {!data.items.length&&<p>등록할 개체가 없습니다.</p>}
   {item&&<><p>{item.entity.name} · {item.entity.type} · 원문 v{item.entity.document_version}</p><pre>{JSON.stringify(item.entity.properties,null,2)}</pre>
    <p>연결할 이름 후보 {item.entity.mention_ids.length}개{item.mention_count>100?' (한 번에 최대 100개)':''}</p>
    <button type="button" className="primary-button" disabled={busy} onClick={()=>void submit()}>{item.target_id?'현재 등록 정보 갱신':'근거 확인 후 등록'}</button></>}
  </>}
  {result&&<><p role="status">{result.status==='applied'?'개체를 등록했습니다.':'등록을 보류했습니다. 근거와 대응을 확인하세요.'}</p><KnowledgeChangeDetails change={result}/></>}
 </section>;
}
