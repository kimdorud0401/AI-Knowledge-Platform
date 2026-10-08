import { useCallback, useEffect, useRef, useState } from 'react';
import { api, formatDate } from '../api';
import { useResource } from '../use-resource';
import { Badge, Empty, ErrorNotice, Loading, RefreshButton } from '../components/ui';
import type { Json } from '../types';
import './bundled-packs.css';

const names: Record<string,string> = {'world-history':'세계사','world-classics':'세계 고전 문학','ancient-philosophy':'고대철학'};
const states: Record<string,string> = {installed:'설치됨',installing:'최초 설치 중',update_available:'업데이트 대기',customized:'사용자 수정 보존',deleted:'삭제 보존'};
function EntryDetail({packKey,entryKey,onEdit}:{packKey:string;entryKey:string;onEdit:(pageId:string)=>void}) {
  const load=useCallback((signal:AbortSignal)=>api<Json>(`/api/v1/bundled-packs/${encodeURIComponent(packKey)}/entries/${encodeURIComponent(entryKey)}`,{signal}),[packKey,entryKey]);
  const {data,loading,error,reload}=useResource(load);
  if(!data)return loading?<Loading label="현재 자료와 배포된 자료를 비교합니다"/>:<ErrorNotice message={error} onRetry={reload}/>;
  return <section className="panel bundled-detail" aria-label="기본 자료 변경 비교">
    <div className="panel-head"><div><Badge tone={data.state==='customized'?'amber':'neutral'}>{states[data.state]}</Badge><h3>{data.title}</h3></div><RefreshButton loading={loading} onClick={reload}/></div>
    {error&&<ErrorNotice message={error} onRetry={reload}/>}
    {data.new_entry?<p>최초 설치 이후 추가된 주제입니다. 현재 검색 자료에는 포함되지 않습니다.</p>:data.state==='deleted'?<p>사용자가 삭제한 자료입니다. 재시작이나 배포 자료 변경만으로 복원하지 않습니다.</p>:data.state==='customized'?<p>사용자 편집이 있습니다. 배포된 내용으로 덮어쓰지 않고 변경을 보존합니다.</p>:<p>현재 원문과 최근 감지한 배포 자료를 비교합니다.</p>}
    <div className="bundled-comparison"><section><h4>현재 원문{data.current?` · v${data.current.version}`:''}</h4><pre>{data.current?.normalized_content||'설치한 원문이 없거나 현재 접근할 수 없습니다.'}</pre></section><section><h4>최근 배포된 자료</h4><pre>{data.available.markdown}</pre></section></div>
    {data.installed&&<details><summary>처음 설치한 원문 · v{data.installed.version}</summary><pre>{data.installed.normalized_content}</pre></details>}
    {data.page&&<details><summary>현재 Wiki · {data.page.title}</summary><pre>{(data.page.body.sections||[]).map((section:Json|string)=>typeof section==='string'?section:section.text||section.content||'').join('\n\n')}</pre><button type="button" className="outline-button" onClick={()=>onEdit(data.page.id)}>현재 Wiki 편집</button></details>}
    <details><summary>설치·변경 감지 이력 · 최근 {data.history.length}건</summary><ol className="bundled-history">{data.history.map((event:Json,index:number)=><li key={index}><time>{formatDate(event.created_at,true)}</time><b>{event.action==='installed'?'최초 설치 완료':'배포 자료 또는 사용자 변경 감지'}</b><span>{event.before?`${states[event.before.state]} → `:''}{states[event.after.state]}</span></li>)}</ol></details>
    <p className="muted">검증하지 않은 배포 변경은 현재 지식에 자동 반영하지 않습니다.</p>
  </section>;
}
function EntryList({packKey,onEdit}:{packKey:string;onEdit:(pageId:string)=>void}) {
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
      {selected?<EntryDetail key={selected} packKey={packKey} entryKey={selected} onEdit={onEdit}/>:<Empty title="비교할 자료를 선택하세요" body="현재 원문·배포된 자료·Wiki와 감지 이력을 확인합니다."/>}
    </div></>;
}
export function BundledPacksView({onEdit}:{onEdit:(pageId:string)=>void}) {
  const [selected,setSelected]=useState('');
  const load=useCallback((signal:AbortSignal)=>api<Json>('/api/v1/bundled-packs',{signal}),[]);
  const {data,loading,error,reload}=useResource(load);
  const packs:Json[]=data?.packs||[];
  const key=packs.some(pack=>pack.key===selected)?selected:packs[0]?.key||'';
  return <div className="bundled-packs"><h2>기본 자료 업데이트 검토</h2><p>설치한 학습 자료의 새 내용과 사용자 편집·삭제 상태를 확인합니다.</p>
    {error&&<ErrorNotice message={error} onRetry={reload}/>}{loading&&!data?<Loading/>:!packs.length?<Empty title="설치한 기본 자료가 없습니다" body="기본 학습 자료가 설치되면 이곳에서 변경 내역을 확인할 수 있습니다."/>:<>
      <label>기본 자료 팩<select aria-label="검토할 기본 자료 팩" value={key} onChange={event=>setSelected(event.target.value)}>{packs.map(pack=><option key={pack.key} value={pack.key}>{names[pack.key]||pack.key} · {pack.total}개 · 변경 {pack.updates}개</option>)}</select></label>
      <EntryList key={key} packKey={key} onEdit={onEdit}/>
    </>}
  </div>;
}
