import { useEffect, useRef, useState } from 'react';
import { resolveTextMerge, type MergeResolution, type TextMerge } from '../../shared/three-way-merge';
import type { BundledWikiContent } from '../../shared/bundled-wiki';
import { api } from '../api';
import type { Json } from '../types';
import { ErrorNotice } from '../components/ui';
import { explainKnowledgeChangeReason } from '../components/knowledge-change-history';

interface Plan {
  pack_key:string;entry_key:string;revision:string;target_id:string;base_revision:string;required_as_of:string|null;
  fields:Record<keyof BundledWikiContent,TextMerge>;content:BundledWikiContent|null;claims:Json[];
  resolutions:Record<string,MergeResolution>;conflicts:number;unresolved:string[];coarse:boolean;unmatched_texts:string[];
}
const labels={title:'제목',summary:'요약',markdown:'본문'};
export function BundledWikiMerge({url,revision,onComplete}:{url:string;revision:string;onComplete:(message:string)=>void}) {
  const [plan,setPlan]=useState<Plan|null>(null),[choices,setChoices]=useState<Record<string,MergeResolution>>({});
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[result,setResult]=useState<Json|null>(null);
  const mounted=useRef(true),locked=useRef(false),retry=useRef<{signature:string;body:string;key:string}|null>(null);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);
  const preview=async()=>{
    if(locked.current)return;locked.current=true;setBusy(true);setError('');
    try {
      const value=await api<Plan>(`${url}/wiki-merge/preview`,{method:'POST',body:JSON.stringify({resolutions:choices})});
      if(mounted.current){setPlan(value);setResult(null);retry.current=null;}
    }catch(value){if(mounted.current)setError(value instanceof Error?value.message:'Wiki를 비교하지 못했습니다.');}
    finally{locked.current=false;if(mounted.current)setBusy(false);}
  };
  const current=plan&&plan.revision===revision;
  const resolved=plan&&Object.fromEntries(Object.keys(labels).map(field=>[field,resolveTextMerge(plan.fields[field as keyof BundledWikiContent],choices)])) as Partial<BundledWikiContent>|null;
  const ready=Boolean(current&&resolved&&Object.values(resolved).every(text=>text!==undefined)&&JSON.stringify(choices)===JSON.stringify(plan.resolutions));
  const submit=async()=>{
    if(locked.current||!ready||!plan||result)return;
    const proposal={target_type:'wiki',target_id:plan.target_id,base_revision:plan.base_revision,claims:plan.claims,
      ...(plan.required_as_of?{as_of:plan.required_as_of}:{}),bundled_update:{pack_key:plan.pack_key,entry_key:plan.entry_key,revision:plan.revision,resolutions:choices}};
    const signature=JSON.stringify(proposal);
    if(retry.current?.signature!==signature){const key=crypto.randomUUID();retry.current={signature,key,body:JSON.stringify({...proposal,request_key:key})};}
    locked.current=true;setBusy(true);setError('');
    try {
      const value=await api<Json>('/api/v1/knowledge-changes',{method:'POST',headers:{'idempotency-key':retry.current.key},body:retry.current.body});
      if(mounted.current){setResult(value);if(value.status==='applied')onComplete('사용자 편집을 병합하고 근거 검증을 통과한 Wiki를 자동 게시했습니다. 지식 변경 이력에서 비교·복구할 수 있습니다.');}
    }catch(value){if(mounted.current)setError(value instanceof Error?value.message:'검증 결과를 받지 못했습니다. 같은 요청으로 다시 시도할 수 있습니다.');}
    finally{locked.current=false;if(mounted.current)setBusy(false);}
  };
  const choose=(key:string,value:MergeResolution|undefined)=>{setChoices(previous=>{const next={...previous};if(value)next[key]=value;else delete next[key];return next;});setResult(null);retry.current=null;};
  const reasons: string[]=result?[...new Set<string>([...(result.verification.hold_reasons||[]),...(result.verification.claims||[]).flatMap((claim:Json)=>claim.reasons||[])])]:[];
  return <section className="bundled-operation bundled-merge" aria-label="Wiki 병합과 사실 검증">
    <h4>Wiki 병합과 사실 검증</h4><p>사용자 편집과 새 배포 내용을 합친 뒤 최종 요약·본문의 근거를 확인합니다. 출처·인용·시점·상충 검사까지 통과하면 자동 게시하고, 확인할 수 없는 내용은 보류합니다.</p>
    {error&&<ErrorNotice message={error}/>}
    {!plan?<button type="button" className="outline-button" disabled={busy} onClick={()=>void preview()}>{busy?'비교 중…':'Wiki 병합 검토'}</button>:<>
      {!current&&<ErrorNotice message="비교 중 자료가 변경되었습니다. 위의 새로고침으로 최신 자료를 다시 확인하세요."/>}
      <p role="status">겹친 수정 {plan.conflicts}건{plan.coarse?' · 변경량이 커서 일부 구간 전체를 비교합니다.':''}</p>
      {(Object.keys(labels) as (keyof BundledWikiContent)[]).map(field=><div key={field}><h5>{labels[field]}</h5>{plan.fields[field].chunks.filter(chunk=>chunk.kind==='conflict').map(chunk=><fieldset key={chunk.id} disabled={busy||!current} className="bundled-merge-conflict">
        <legend>{labels[field]} 충돌 {chunk.id!.split('-')[1]}</legend>
        <details><summary>이전 배포본</summary><pre>{chunk.base||'(빈 내용)'}</pre></details>
        <div className="bundled-comparison"><div><b>현재 Wiki</b><pre>{chunk.current||'(삭제)'}</pre></div><div><b>새 배포 Wiki</b><pre>{chunk.available||'(삭제)'}</pre></div></div>
        <label>해결 방법<select aria-label={`Wiki ${chunk.id} 해결 방법`} value={choices[chunk.id!]?.choice||''} onChange={event=>{const value=event.target.value;choose(chunk.id!,!value?undefined:value==='manual'?{choice:'manual',text:chunk.current}:{choice:value as 'current'|'available'});}}>
          <option value="">선택하세요</option><option value="current">현재 내용 유지</option><option value="available">새 배포 내용 사용</option><option value="manual">직접 합쳐 입력</option>
        </select></label>
        {choices[chunk.id!]?.choice==='manual'&&<label>합친 내용<textarea aria-label={`Wiki ${chunk.id} 합친 내용`} rows={field==='markdown'?6:2} maxLength={field==='title'?300:field==='summary'?1000:1000000} value={(choices[chunk.id!] as {text:string}).text} onChange={event=>choose(chunk.id!,{choice:'manual',text:event.target.value})}/></label>}
      </fieldset>)}<pre>{resolved?.[field]??'겹친 수정의 해결 방법을 선택하세요.'}</pre></div>)}
      <button type="button" className="outline-button" disabled={busy||!current||Boolean(resolved&&Object.values(resolved).some(text=>text===undefined))} onClick={()=>void preview()}>{busy?'처리 중…':'근거 후보 다시 찾기'}</button>
      {ready?<>
        <p>근거를 연결한 내용 {plan.claims.length}건 · 근거를 찾지 못한 내용 {plan.unmatched_texts.length}건. 근거 후보는 아직 사실 검증 결과가 아닙니다.</p>
        {plan.unmatched_texts.length>0&&<details open><summary>검토가 필요한 내용</summary><ul>{plan.unmatched_texts.map((text,index)=><li key={index}><pre>{text}</pre></li>)}</ul></details>}
        {plan.claims.length>0&&<details><summary>내용별 원문 근거 후보</summary>{plan.claims.map(claim=><div key={claim.id}><b>{claim.text}</b>{claim.evidence.map((anchor:Json)=><details key={anchor.evidence_id}><summary>원문 v{anchor.document_version} · {anchor.evidence_id}</summary><pre>{anchor.quote}</pre></details>)}</div>)}</details>}
        <button type="button" className="primary-button" disabled={busy||Boolean(result)} onClick={()=>void submit()}>{busy?'검증 중…':'검증 후 Wiki 반영'}</button>
      </>:<p>해결 방법을 선택한 뒤 근거 후보를 다시 찾으세요.</p>}
      {result&&result.status!=='applied'&&<div role="status"><b>자동 반영을 보류했습니다. 현재 Wiki를 유지합니다.</b><ul>{reasons.map(reason=><li key={reason}>{explainKnowledgeChangeReason(reason)}</li>)}</ul><p>변경 이력: {result.id}</p></div>}
    </>}
  </section>;
}
