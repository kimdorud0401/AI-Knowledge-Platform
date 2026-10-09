import { useCallback, useEffect, useRef, useState } from 'react';
import { api, formatDate } from '../api';
import { useResource } from '../use-resource';
import { Badge, Empty, ErrorNotice, Loading, RefreshButton, SuccessNotice } from '../components/ui';
import type { Json } from '../types';
import { statusLabels } from '../labels';
import { BundledBatch } from './bundled-batch';
import { BundledSourceMerge, type PreparedMerge } from './bundled-source-merge';
import { BundledWikiMerge } from './bundled-wiki-merge';
import './bundled-packs.css';

const names: Record<string,string> = {'world-history':'세계사','world-classics':'세계 고전 문학','ancient-philosophy':'고대철학'};
const states: Record<string,string> = {installed:'설치됨',installing:'최초 설치 중',update_available:'업데이트 대기',customized:'사용자 수정 보존',deleted:'삭제 보존'};
const actions:Record<string,string>={install_source:'새 원문 설치',update_source:'배포 원문으로 갱신',merge_source:'사용자 수정과 병합',restore_source:'배포 원문으로 복원',keep_current:'현재 내용 유지',delete_source:'이 원문 삭제',wiki_auto_apply:'Wiki 병합·검증 후 자동 반영',wiki_rollback:'Wiki와 병합 기준 복구'};
function EntryOperation({data,url,onComplete}:{data:Json;url:string;onComplete:(message:string)=>void}) {
  const [action,setAction]=useState('keep_current'),[reason,setReason]=useState(''),[confirmed,setConfirmed]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState('');
  const [merge,setMerge]=useState<PreparedMerge|null>(null);
  const prepareMerge=useCallback((value:PreparedMerge|null)=>setMerge(value),[]);
  const retry=useRef<{signature:string;key:string}|null>(null),mounted=useRef(true);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);
  const choices=['keep_current',...(data.current_version&&data.state!=='deleted'?['merge_source']:[]),data.source_deleted?'restore_source':data.current_version?'update_source':'install_source',...(data.current_version&&!data.source_deleted?['delete_source']:[])];
  const mergeReady=action!=='merge_source'||Boolean(merge?.ready&&merge.revision===data.revision);
  const submit=async(event:React.FormEvent)=>{
    event.preventDefault();if(busy||!mergeReady||reason.trim().length<5||action==='delete_source'&&!confirmed)return;
    const values={action,reason:reason.trim(),revision:data.revision,...(action==='merge_source'?{resolutions:merge!.resolutions}:{})},signature=JSON.stringify(values);
    if(retry.current?.signature!==signature)retry.current={signature,key:crypto.randomUUID()};
    setBusy(true);setError('');
    try {
      const result=await api<Json>(`${url}/operations`,{method:'POST',headers:{'idempotency-key':retry.current.key},body:JSON.stringify({...values,request_key:retry.current.key})});
      if(mounted.current)onComplete(action==='keep_current'?'이번 배포 내용을 보류하고 현재 자료를 유지했습니다.':action==='delete_source'?'원문을 삭제했습니다. 연결된 지식은 재검토 대상으로 남습니다.':action==='merge_source'?'사용자 수정과 배포 내용을 병합해 원문 새 버전으로 저장했습니다. 기존 Wiki 편집을 보존했으며 사실 검증은 별도로 필요합니다.':result.wiki_preserved?'원문을 반영하고 기존 Wiki 편집을 보존했습니다. 새 원문의 신뢰는 별도 검토가 필요합니다.':'원문과 Wiki 초안을 만들었습니다. 새 원문의 신뢰는 별도 검토가 필요합니다.');
    }catch(value){if(mounted.current)setError(value instanceof Error?value.message:'변경을 처리하지 못했습니다.');}
    finally{if(mounted.current)setBusy(false);}
  };
  return <form className="bundled-operation" onSubmit={submit} aria-label="기본 자료 변경 처리">
    <h4>원문 검토 결과 반영</h4><label>처리 방법<select aria-label="기본 자료 처리 방법" value={action} disabled={busy} onChange={event=>{setAction(event.target.value);setMerge(null);setConfirmed(false);setError('');}}>{choices.map(value=><option key={value} value={value}>{actions[value]}</option>)}</select></label>
    {action==='merge_source'?<BundledSourceMerge url={url} revision={data.revision} busy={busy} onPrepared={prepareMerge}/>:<p>{action==='keep_current'?'이번 배포 원문 변경을 보류합니다. Wiki 변경은 위의 병합·검증으로 별도 처리합니다.':action==='delete_source'?'이 원문을 검색에서 제거하고 연결된 지식과 관계를 재검토 대상으로 표시합니다. 사용자 Wiki 본문은 보존합니다.':'비교 화면의 배포 원문으로 새 버전을 저장합니다. 기존 Wiki는 보존하고 새 Wiki는 초안으로 만듭니다. 새 원문의 신뢰를 자동으로 올리지 않습니다.'}</p>}
    <label>판단 근거<textarea aria-label="기본 자료 판단 근거" value={reason} onChange={event=>setReason(event.target.value)} minLength={5} maxLength={2000} required disabled={busy} rows={3}/></label>
    {action==='delete_source'&&<label className="bundled-delete-confirm"><input type="checkbox" aria-label="원문 삭제와 연결된 지식의 재검토 처리를 확인했습니다." checked={confirmed} onChange={event=>setConfirmed(event.target.checked)} disabled={busy}/>원문 삭제와 연결된 지식의 재검토 처리를 확인했습니다.</label>}
    {error&&<ErrorNotice message={error}/>}<button className={action==='delete_source'?'outline-button':'primary-button'} type="submit" disabled={busy||!mergeReady||reason.trim().length<5||action==='delete_source'&&!confirmed}>{busy?'처리 중…':actions[action]}</button>
  </form>;
}
function EntryDetail({packKey,entryKey,onEdit,onChanged}:{packKey:string;entryKey:string;onEdit:(pageId:string)=>void;onChanged:()=>void}) {
  const [notice,setNotice]=useState('');
  const load=useCallback((signal:AbortSignal)=>api<Json>(`/api/v1/bundled-packs/${encodeURIComponent(packKey)}/entries/${encodeURIComponent(entryKey)}`,{signal}),[packKey,entryKey]);
  const {data,loading,error,reload}=useResource(load);
  if(!data)return loading?<Loading label="현재 자료와 배포된 자료를 비교합니다"/>:<ErrorNotice message={error} onRetry={reload}/>;
  return <section className="panel bundled-detail" aria-label="기본 자료 변경 비교">
    <div className="panel-head"><div><Badge tone={data.state==='customized'?'amber':'neutral'}>{states[data.state]}</Badge><h3>{data.title}</h3></div><RefreshButton loading={loading} onClick={reload}/></div>
    {error&&<ErrorNotice message={error} onRetry={reload}/>}
    {notice&&<SuccessNotice message={notice}/>}
    {data.update_deferred&&<p>이번 배포 원문 변경은 검토 후 보류했습니다. 현재 원문이 유지됩니다.</p>}
    {data.new_entry?<p>최초 설치 이후 추가된 주제입니다. 현재 검색 자료에는 포함되지 않습니다.</p>:data.state==='deleted'?<p>사용자가 삭제한 자료입니다. 재시작이나 배포 자료 변경만으로 복원하지 않습니다.</p>:data.state==='customized'?<p>사용자 편집이 있습니다. 배포된 내용으로 덮어쓰지 않고 변경을 보존합니다.</p>:<p>현재 원문과 최근 감지한 배포 자료를 비교합니다.</p>}
    <div className="bundled-comparison"><section><h4>현재 원문{data.current?` · v${data.current.version}`:''}</h4>{data.current?.title&&<p className="bundled-source-title">{data.current.title}</p>}<pre>{data.current?.normalized_content||'설치한 원문이 없거나 현재 접근할 수 없습니다.'}</pre></section><section><h4>최근 배포된 자료</h4><p className="bundled-source-title">{data.available.title||data.title}</p><pre>{data.available.markdown}</pre></section></div>
    {data.installed&&<details><summary>마지막 반영 시점의 원문 · v{data.installed.version}</summary><pre>{data.installed.normalized_content}</pre></details>}
    {data.page&&<details><summary>현재 Wiki · {data.page.title}</summary><p>Wiki 상태: {statusLabels[data.page.status]||data.page.status}</p><pre>{(data.page.body.sections||[]).map((section:Json|string)=>typeof section==='string'?section:section.text||section.content||'').join('\n\n')}</pre><button type="button" className="outline-button" onClick={()=>onEdit(data.page.id)}>현재 Wiki 편집</button></details>}
    {data.page?.stale&&<p>현재 Wiki는 이전 원문에 연결되어 재검토가 필요합니다.</p>}
    {data.page&&data.state!=='deleted'&&<BundledWikiMerge key={`wiki-${data.revision}`} url={`/api/v1/bundled-packs/${encodeURIComponent(packKey)}/entries/${encodeURIComponent(entryKey)}`} revision={data.revision} onComplete={message=>{setNotice(message);void reload();onChanged();}}/>}
    <details><summary>설치·변경 감지 이력 · 최근 {data.history.length}건</summary><ol className="bundled-history">{data.history.map((event:Json,index:number)=><li key={index}><time>{formatDate(event.created_at,true)}</time><b>{actions[event.action]||(event.action==='installed'?'최초 설치 완료':'배포 자료 또는 사용자 변경 감지')}</b><span>{event.before?`${states[event.before.state]} → `:''}{states[event.after.state]}</span>{event.after.reason&&<p>{event.after.reason}</p>}{event.after.actor_id&&<span>처리자: {event.after.actor_id}</span>}</li>)}</ol></details>
    <EntryOperation key={`source-${data.revision}`} data={data} url={`/api/v1/bundled-packs/${encodeURIComponent(packKey)}/entries/${encodeURIComponent(entryKey)}`} onComplete={message=>{setNotice(message);void reload();onChanged();}}/>
    <p className="muted">검증하지 않은 배포 변경은 현재 지식에 자동 반영하지 않습니다.</p>
  </section>;
}
function EntryList({packKey,onEdit,onChanged}:{packKey:string;onEdit:(pageId:string)=>void;onChanged:()=>void}) {
  const [state,setState]=useState('all'),[selected,setSelected]=useState(''),[more,setMore]=useState<Json|null>(null),[paging,setPaging]=useState(false),[failure,setFailure]=useState('');
  const request=useRef<AbortController|null>(null);
  useEffect(()=>()=>request.current?.abort(),[]);
  const url=`/api/v1/bundled-packs/${encodeURIComponent(packKey)}/entries?state=${state}`;
  const load=useCallback(async(signal:AbortSignal)=>{const value=await api<Json>(url,{signal});return {...value,query:url};},[url]);
  const {data,loading,error,reload}=useResource<Json>(load);
  const current=more?.query===url?more:data?.query===url?data:null;
  const entries:Json[]=current?.entries||[],cursor=current?.cursor;
  const refresh=()=>{request.current?.abort();setMore(null);setPaging(false);setSelected('');void reload();};
  const loadMore=async()=>{
    if(!cursor||paging)return;const controller=new AbortController();request.current?.abort();request.current=controller;setPaging(true);setFailure('');
    try{const page=await api<Json>(`${url}&cursor=${encodeURIComponent(cursor)}`,{signal:controller.signal});if(!controller.signal.aborted)setMore({...page,query:url,entries:[...entries,...page.entries]});}
    catch(value){if(!controller.signal.aborted)setFailure(value instanceof Error?value.message:'이전 자료를 불러오지 못했습니다.');}
    finally{if(!controller.signal.aborted)setPaging(false);}
  };
  return <><div className="bundled-toolbar"><label>검토 상태<select aria-label="기본 자료 상태" value={state} onChange={event=>{request.current?.abort();setState(event.target.value);setMore(null);setPaging(false);setSelected('');}}><option value="all">전체</option><option value="update_available">배포된 변경 있음</option><option value="customized">사용자 수정</option><option value="deleted">삭제 보존</option></select></label><RefreshButton loading={loading} onClick={refresh}/></div>
    {(error||failure)&&<ErrorNotice message={error||failure} onRetry={refresh}/>}
    <div className="bundled-layout"><section className="panel bundled-entry-list" aria-label="기본 자료 목록">{loading&&!entries.length?<Loading/>:entries.length?entries.map(entry=><button type="button" aria-pressed={selected===entry.entry_key} key={entry.entry_key} onClick={()=>setSelected(entry.entry_key)}><b>{entry.title}</b><small>{states[entry.state]}{entry.update_available&&entry.state!=='update_available'?' · 배포된 변경 있음':''}</small></button>):<Empty title="이 조건의 자료가 없습니다" body="다른 검토 상태를 선택하세요."/>}{cursor&&<button type="button" className="outline-button" disabled={paging} onClick={loadMore}>{paging?'불러오는 중…':'기본 자료 더 보기'}</button>}</section>
      {selected?<EntryDetail key={selected} packKey={packKey} entryKey={selected} onEdit={onEdit} onChanged={()=>{request.current?.abort();setMore(null);setPaging(false);void reload();onChanged();}}/>:<Empty title="비교할 자료를 선택하세요" body="현재 원문·배포된 자료·Wiki와 감지 이력을 확인합니다."/>}
    </div></>;
}
export function BundledPacksView({onEdit,onChanged}:{onEdit:(pageId:string)=>void;onChanged?:()=>void}) {
  const [selected,setSelected]=useState(''),[generation,setGeneration]=useState(0);
  const load=useCallback((signal:AbortSignal)=>api<Json>('/api/v1/bundled-packs',{signal}),[]);
  const {data,loading,error,reload}=useResource(load);
  const packs:Json[]=data?.packs||[];
  const key=packs.some(pack=>pack.key===selected)?selected:packs[0]?.key||'';
  return <div className="bundled-packs"><h2>기본 자료 업데이트 검토</h2><p>설치한 학습 자료의 새 내용과 사용자 편집·삭제 상태를 확인합니다.</p>
    {error&&<ErrorNotice message={error} onRetry={reload}/>}{loading&&!data?<Loading/>:!packs.length?<Empty title="설치한 기본 자료가 없습니다" body="기본 학습 자료가 설치되면 이곳에서 변경 내역을 확인할 수 있습니다."/>:<>
      <label>기본 자료 팩<select aria-label="검토할 기본 자료 팩" value={key} onChange={event=>setSelected(event.target.value)}>{packs.map(pack=><option key={pack.key} value={pack.key}>{names[pack.key]||pack.key} · {pack.total}개 · 변경 {pack.updates}개</option>)}</select></label>
      <BundledBatch key={key} packKey={key} onChanged={()=>{setGeneration(value=>value+1);void reload();onChanged?.();}}/>
      <EntryList key={`${key}:${generation}`} packKey={key} onEdit={onEdit} onChanged={()=>{void reload();onChanged?.();}}/>
    </>}
  </div>;
}
