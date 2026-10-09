import { useCallback, useEffect, useState } from 'react';
import { resolveTextMerge, type MergeResolution, type TextMerge } from '../../shared/three-way-merge';
import { api } from '../api';
import { useResource } from '../use-resource';
import { ErrorNotice, Loading } from '../components/ui';

interface Plan { revision:string; fields:{title:TextMerge;markdown:TextMerge}; conflicts:number; coarse:boolean }
export interface PreparedMerge { revision:string; resolutions:Record<string,MergeResolution>; ready:boolean }
const kinds = {unchanged:'변경 없음',current:'사용자 수정 보존',available:'새 배포 내용 반영',both:'양쪽에서 동일하게 수정',conflict:'수정 충돌'};

export function BundledSourceMerge({url,revision,busy,onPrepared}:{url:string;revision:string;busy:boolean;onPrepared:(value:PreparedMerge|null)=>void}) {
  const load=useCallback((signal:AbortSignal)=>api<Plan>(`${url}/merge`,{signal}),[url]);
  const {data,loading,error,reload}=useResource(load);
  const [resolutions,setResolutions]=useState<Record<string,MergeResolution>>({});
  const title=data?resolveTextMerge(data.fields.title,resolutions):undefined,markdown=data?resolveTextMerge(data.fields.markdown,resolutions):undefined;
  const valid=Boolean(data&&data.revision===revision&&title?.trim()&&title.length<=500&&!/[\r\n]/u.test(title)&&markdown?.trim()&&markdown.length<=1_000_000);
  useEffect(()=>{onPrepared(data?{revision:data.revision,resolutions,ready:valid}:null);},[data,resolutions,valid,onPrepared]);
  if(!data)return loading?<Loading label="이전 배포본과 사용자 수정을 병합합니다"/>:<ErrorNotice message={error} onRetry={reload}/>;
  if(data.revision!==revision)return <ErrorNotice message="비교 중 자료가 변경되었습니다. 위의 새로고침으로 최신 자료를 다시 확인하세요."/>;
  const unresolved=[...data.fields.title.chunks,...data.fields.markdown.chunks].filter(chunk=>chunk.kind==='conflict'&&!resolutions[chunk.id!]).length;
  return <section className="bundled-merge" aria-label="원문 병합 검토">
    <h4>원문 병합</h4><p>이전 배포본을 기준으로 서로 다른 부분의 수정은 함께 보존합니다. 겹친 수정은 아래에서 선택하세요. 기존 Wiki는 그대로 보존합니다.</p>
    {error&&<ErrorNotice message={error} onRetry={reload}/>}
    <p role="status">{data.conflicts?`수정 충돌 ${data.conflicts}건 · 선택할 충돌 ${unresolved}건`:'겹친 수정이 없습니다. 병합 결과를 확인하세요.'}</p>
    {data.coarse&&<p>변경량이 커서 일부 구간을 묶어 비교했습니다. 충돌 구간 전체를 확인하세요.</p>}
    {(['title','markdown'] as const).map(field=><div key={field} className="bundled-merge-field"><h5>{field==='title'?'제목':'원문'}</h5>{data.fields[field].chunks.map((chunk,index)=>chunk.kind==='unchanged'?null:chunk.kind!=='conflict'?<div key={index}><b>{kinds[chunk.kind]}</b><pre>{chunk.value||'(삭제)'}</pre></div>:<fieldset key={chunk.id} disabled={busy} className="bundled-merge-conflict">
      <legend>{field==='title'?'제목 충돌':`원문 충돌 ${chunk.id!.split('-')[1]}`}</legend>
      <details><summary>이전 배포본의 해당 부분</summary><pre>{chunk.base||'(빈 내용)'}</pre></details>
      <div className="bundled-comparison"><div><b>현재 내용</b><pre>{chunk.current||'(삭제)'}</pre></div><div><b>새 배포 내용</b><pre>{chunk.available||'(삭제)'}</pre></div></div>
      <label>해결 방법<select aria-label={`${chunk.id} 해결 방법`} value={resolutions[chunk.id!]?.choice||''} onChange={event=>{
        const choice=event.target.value;
        setResolutions(previous=>{const next={...previous};if(!choice)delete next[chunk.id!];else next[chunk.id!]=choice==='manual'?{choice:'manual',text:chunk.current}:{choice:choice as 'current'|'available'};return next;});
      }}><option value="">선택하세요</option><option value="current">현재 내용 유지</option><option value="available">새 배포 내용 사용</option><option value="manual">직접 합쳐 입력</option></select></label>
      {resolutions[chunk.id!]?.choice==='manual'&&<label>합친 내용<textarea aria-label={`${chunk.id} 합친 내용`} value={(resolutions[chunk.id!] as {text:string}).text} maxLength={field==='title'?500:1_000_000} rows={field==='title'?2:6} onChange={event=>setResolutions(previous=>({...previous,[chunk.id!]:{choice:'manual',text:event.target.value}}))}/></label>}
    </fieldset>)}</div>)}
    {title!==undefined&&markdown!==undefined&&<details open><summary>저장할 병합 결과</summary><h5>{title}</h5><pre>{markdown}</pre>{!valid&&<p role="alert">빈 제목·빈 원문은 저장할 수 없습니다. 제목은 500자 이하의 한 줄, 원문은 100만 자 이하로 입력하세요.</p>}</details>}
    <p>이 결과는 원문 새 버전으로 저장합니다. 사실 검증을 통과한 지식으로 표시하거나 Wiki를 자동 게시하지 않습니다.</p>
  </section>;
}
