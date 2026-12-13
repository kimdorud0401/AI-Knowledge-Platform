import {useEffect,useRef,useState} from 'react';
import {api} from '../api';
import {ErrorNotice} from './ui';

type Page={items:Array<{entity_id:string;name:string;type:string;errors:string[];warnings?:string[]}>;checked:number;cursor:string|null;ontology_version:string};
export function OntologyEntityDiagnostics({packageId}:{packageId:string}) {
 const [data,setData]=useState<Page|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const request=useRef<AbortController|null>(null);
 useEffect(()=>()=>request.current?.abort(),[]);
 const load=async(more=false)=>{
  request.current?.abort();const controller=new AbortController();request.current=controller;setBusy(true);setError('');
  if(!more) setData(null);
  try {
   const next=await api<Page>(`/api/v1/ontology/entity-diagnostics?package_id=${encodeURIComponent(packageId)}${more&&data?.cursor?'&cursor='+encodeURIComponent(data.cursor):''}`,{signal:controller.signal});
   if(!controller.signal.aborted) setData(more&&data?{...next,items:[...data.items,...next.items],checked:data.checked+next.checked}:next);
  } catch(value) {if(!controller.signal.aborted) setError(value instanceof Error?value.message:'진단을 불러오지 못했습니다.');}
  finally {if(!controller.signal.aborted) setBusy(false);}
 };
 return <section className="panel" aria-label="기존 개체 속성 진단"><h3>기존 개체 속성 진단</h3>
  <p>선택한 팩의 현재 정의로 접근 가능한 개체를 검사합니다. 저장된 값을 자동 변환하거나 삭제하지 않습니다.</p>
  <button type="button" className="outline-button" disabled={busy} onClick={()=>void load()}>{busy?'검사 중…':'기존 값 진단'}</button>
  {error&&<ErrorNotice message={error}/>}
  {data&&<><p role="status">검사한 개체 {data.checked}개 · 오류 개체 {data.items.filter(row=>row.errors.length).length}개 · 경고 개체 {data.items.filter(row=>row.warnings?.length).length}개{data.cursor?' · 아직 검사하지 않은 항목이 있습니다.':' · 현재 범위 검사 완료'}</p>
   {data.items.map(row=><details key={row.entity_id}><summary>{row.name} · {row.type}</summary><ul>
    {row.errors.map((message,index)=><li key={index}>오류 · {message}</li>)}
    {row.warnings?.map((message,index)=><li key={index}>경고 · {message}</li>)}
   </ul></details>)}
   {data.cursor&&<button type="button" className="outline-button" disabled={busy} onClick={()=>void load(true)}>다음 항목 진단</button>}</>}
 </section>;
}
