import { useCallback, useEffect, useRef, useState } from 'react';
import { api, formatDate } from '../api';
import { useResource } from '../use-resource';
import { Badge, Empty, ErrorNotice, Loading, PageHeading, RefreshButton, SuccessNotice } from '../components/ui';
import { TaskReportView } from '../components/task-report';
import { ResourceDrawer, type ResourceTarget } from '../resource-drawer';
import { researchReportMarkdown } from '../../shared/research-report';
import type { Json } from '../types';
import './research.css';

type Pack={id:string;name:string;collection_id?:string|null};
const states:Record<string,string>={queued:'대기',running:'조사 중',succeeded:'완료',failed:'실패',cancelled:'취소됨'};
function ScopeChoice({value,onChange,packs,disabled=false}:{value:string;onChange:(value:string)=>void;packs:Pack[];disabled?:boolean}){
  return <select aria-label="연구 자료 범위" value={value} disabled={disabled} onChange={event=>onChange(event.target.value)}><option value="">접근 가능한 전체</option>{value&&!packs.some(pack=>pack.id===value)&&<option value={value}>현재 접근할 수 없는 범위</option>}{packs.map(pack=><option value={pack.id} key={pack.id}>{pack.name}</option>)}</select>;
}
function SpaceSettings({space,packs,onSave}:{space:Json;packs:Pack[];onSave:(body:Json)=>Promise<void>}){
  const [title,setTitle]=useState(space.title),[description,setDescription]=useState(space.description),[pack,setPack]=useState(space.scope.ontology_package_id||'');
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  return <details className="research-settings"><summary>주제·설명·자료 범위 편집</summary><form onSubmit={async event=>{event.preventDefault();if(busy)return;setBusy(true);setError('');try{await onSave({revision:space.revision,title,description,scope:pack?{ontology_package_id:pack}:{}});}catch(value){setError(value instanceof Error?value.message:'연구 설정을 저장하지 못했습니다.');}finally{setBusy(false);}}}>
    <label>주제<input aria-label="연구 주제 편집" maxLength={200} required value={title} disabled={busy} onChange={event=>setTitle(event.target.value)}/></label>
    <label>설명<textarea aria-label="연구 설명" rows={3} maxLength={10000} value={description} disabled={busy} onChange={event=>setDescription(event.target.value)}/></label>
    <label>앞으로 조사할 자료 범위<ScopeChoice value={pack} onChange={setPack} packs={packs} disabled={busy}/></label><p>범위 변경은 새 질문에 적용합니다. 이전 결과와 근거는 당시 내용으로 남습니다.</p>
    {error&&<ErrorNotice message={error}/>}<button className="primary-button" disabled={busy||!title.trim()}>{busy?'저장 중…':'연구 설정 저장'}</button>
  </form></details>;
}
function SourceFinder({scope,onAdd}:{scope:Json;onAdd:(body:Json)=>Promise<void>}){
  const [query,setQuery]=useState(''),[rows,setRows]=useState<Json[]>([]),[busy,setBusy]=useState(false),[error,setError]=useState('');
  const request=useRef<AbortController|null>(null);
  useEffect(()=>()=>request.current?.abort(),[]);
  useEffect(()=>{request.current?.abort();setRows([]);setBusy(false);setError('');},[scope.collection_id,scope.ontology_package_id]);
  const search=async(event:React.FormEvent)=>{event.preventDefault();request.current?.abort();const controller=new AbortController();request.current=controller;setBusy(true);setError('');
    try{const params=new URLSearchParams({q:query,limit:'10',...(scope.collection_id?{collection:scope.collection_id}:{}),...(scope.ontology_package_id?{ontology_package_id:scope.ontology_package_id}:{})});
      const data=await api<Json>(`/api/v1/search?${params}`,{signal:controller.signal});if(!controller.signal.aborted)setRows(data.results||[]);
    }catch(value){if(!controller.signal.aborted)setError(value instanceof Error?value.message:'자료를 찾지 못했습니다.');}finally{if(!controller.signal.aborted)setBusy(false);}};
  return <details className="research-source-picker"><summary>자료 찾아 북마크</summary><form onSubmit={search}><label>자료 검색<input aria-label="연구에 저장할 자료 검색" value={query} maxLength={300} onChange={event=>setQuery(event.target.value)} required/></label><button className="outline-button" disabled={busy||!query.trim()}>{busy?'검색 중…':'자료 찾기'}</button></form>
    {error&&<ErrorNotice message={error}/>}<div className="research-source-results">{rows.map(row=><article key={`${row.type}:${row.id}`}><div><b>{row.title}</b><p>{row.snippet}</p></div><button type="button" className="outline-button" disabled={busy} onClick={async()=>{if(busy)return;setBusy(true);setError('');try{await onAdd({kind:'bookmark',resource_type:row.evidence?'evidence':['wiki','faq','document'].includes(row.type)?row.type:'entity',resource_id:row.evidence?.evidenceId||row.id});setRows(old=>old.filter(item=>item.id!==row.id));}catch(value){setError(value instanceof Error?value.message:'자료를 저장하지 못했습니다.');}finally{setBusy(false);}}}>북마크</button></article>)}</div>
  </details>;
}
function ResearchItem({item,onPatch,onFollow,onTaskAction,onOpen,onGraph,readOnly}:{item:Json;onPatch:(item:Json,body:Json)=>Promise<void>;onFollow:(item:Json)=>void;onTaskAction:(item:Json,action:'cancel'|'retry')=>Promise<void>;onOpen:(target:ResourceTarget)=>void;onGraph:(id:string)=>void;readOnly:boolean}){
  const [editing,setEditing]=useState(false),[content,setContent]=useState(item.kind==='note'?item.body.text:item.body.note||'');
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  const run=async(operation:()=>Promise<void>)=>{if(busy)return;setBusy(true);setError('');try{await operation();setEditing(false);}catch(value){setError(value instanceof Error?value.message:'연구 항목을 변경하지 못했습니다.');}finally{setBusy(false);}};
  return <article className="panel research-item"><div className="research-item-heading"><span>{item.kind==='note'?'메모':item.kind==='bookmark'?'북마크':item.parent_id?'후속 질문':item.kind==='question'?'질문':'저장한 결과'}</span><small>{formatDate(item.created_at,true)}</small>{item.task&&<Badge tone={item.task.status==='succeeded'?'green':item.task.status==='failed'?'red':'neutral'}>{states[item.task.status]}</Badge>}</div>
    <h3>{item.body.question||item.body.title||item.resource?.title||'현재 접근할 수 없는 자료'}</h3>
    {item.kind==='note'&&!editing&&<p className="research-note-text">{item.body.text}</p>}
    {item.kind==='bookmark'&&<>{!editing&&item.body.note&&<p className="research-note-text">{item.body.note}</p>}{item.resource?<><p className="research-note-text">{item.resource.quote}</p>{item.resource.stale&&<p className="research-warning">저장한 근거 이후 원문 버전이 변경되었습니다.</p>}<div className="research-item-actions"><button type="button" className="outline-button" onClick={()=>onOpen({type:item.resource.type,id:item.resource.id,title:item.resource.title,fragmentId:item.resource.fragment_id,version:item.resource.version})}>원문 보기</button>{item.resource.type==='entity'&&<button type="button" className="outline-button" onClick={()=>onGraph(item.resource.id)}>연결 지식 탐색</button>}</div></>:<p>현재 이 자료에 접근할 수 없습니다. 북마크를 보존하거나 목록에서 뺄 수 있습니다.</p>}</>}
    {item.unavailable&&<p className="research-warning">결과 원문에 현재 접근할 수 없습니다.</p>}
    {item.report&&<TaskReportView report={item.report}/>} {!item.report&&!item.unavailable&&item.task&&<p>{item.task.status==='running'?'원문을 조사하고 있습니다. 완료되면 근거와 함께 표시합니다.':'아직 결과가 준비되지 않았습니다.'}</p>}
    {editing&&<form onSubmit={event=>{event.preventDefault();void run(()=>onPatch(item,item.kind==='note'?{text:content}:{note:content}));}}><label>메모 편집<textarea aria-label="연구 메모 편집" rows={5} maxLength={item.kind==='note'?50000:5000} value={content} onChange={event=>setContent(event.target.value)} disabled={busy}/></label><button className="primary-button" disabled={busy||item.kind==='note'&&!content.trim()}>메모 저장</button><button type="button" className="outline-button" onClick={()=>setEditing(false)}>편집 취소</button></form>}
    {error&&<ErrorNotice message={error}/>}{!readOnly&&<div className="research-item-actions">{['note','bookmark'].includes(item.kind)&&!editing&&<button type="button" className="text-button" onClick={()=>setEditing(true)}>메모 편집</button>}{item.kind==='question'&&item.task?.status==='succeeded'&&!item.unavailable&&<button type="button" className="outline-button" onClick={()=>onFollow(item)}>후속 질문</button>}{item.task?.can_cancel&&<button type="button" className="outline-button" disabled={busy} onClick={()=>void run(()=>onTaskAction(item,'cancel'))}>조사 취소</button>}{item.kind==='question'&&item.task?.can_retry&&<button type="button" className="outline-button" disabled={busy} onClick={()=>void run(()=>onTaskAction(item,'retry'))}>조사 재시도</button>}<button type="button" className="text-button" disabled={busy} onClick={()=>void run(()=>onPatch(item,{deleted:true}))}>목록에서 빼기</button></div>}
  </article>;
}
function ResearchWorkspace({spaceId,packs,onChanged,onGraph}:{spaceId:string;packs:Pack[];onChanged:()=>Promise<unknown>;onGraph:(id:string)=>void}){
  const base=`/api/v1/research-spaces/${encodeURIComponent(spaceId)}`;
  const load=useCallback(async(signal:AbortSignal)=>{const [space,items]=await Promise.all([api<Json>(base,{signal}),api<Json>(`${base}/items`,{signal})]);return {space,...items};},[base]);
  const {data,loading,error,reload}=useResource<Json>(load);
  const [more,setMore]=useState<Json|null>(null),[paging,setPaging]=useState(false),[notice,setNotice]=useState(''),[failure,setFailure]=useState('');
  const [question,setQuestion]=useState(''),[parent,setParent]=useState<Json|null>(null),[note,setNote]=useState(''),[busy,setBusy]=useState(false);
  const [removed,setRemoved]=useState<Json|null>(null),[target,setTarget]=useState<ResourceTarget|null>(null);
  const questionInput=useRef<HTMLTextAreaElement>(null),pageRequest=useRef<AbortController|null>(null),keys=useRef(new Map<string,string>()),pending=useRef(false);
  const items:Json[]=more?.items||data?.items||[],cursor=more?more.cursor:data?.cursor,space=data?.space;
  useEffect(()=>{setMore(null);pageRequest.current?.abort();setPaging(false);},[data]);
  useEffect(()=>()=>pageRequest.current?.abort(),[]);
  useEffect(()=>{
    if(more||loading||error||!items.some(item=>['queued','running'].includes(item.task?.status)))return;
    const refresh=()=>{if(!document.hidden)void reload();};const timer=setTimeout(refresh,2000);document.addEventListener('visibilitychange',refresh);
    return()=>{clearTimeout(timer);document.removeEventListener('visibilitychange',refresh);};
  },[data,more,loading,error,reload]);
  const add=async(body:Json)=>{
    const signature=JSON.stringify(body);if(!keys.current.has(signature))keys.current.set(signature,crypto.randomUUID());
    await api(`${base}/items`,{method:'POST',body:JSON.stringify({...body,request_key:keys.current.get(signature)})});keys.current.delete(signature);await reload();
  };
  const submit=async(body:Json,clear:()=>void)=>{if(pending.current)return;pending.current=true;setBusy(true);setFailure('');try{await add(body);clear();setNotice(body.kind==='question'?'질문을 접수했습니다. 조사 결과는 이 연구 공간에 남습니다.':'메모를 저장했습니다.');}catch(value){setFailure(value instanceof Error?value.message:'연구 항목을 저장하지 못했습니다.');}finally{pending.current=false;setBusy(false);}};
  const patch=async(item:Json,body:Json)=>{const updated=await api<Json>(`${base}/items/${item.id}`,{method:'PATCH',body:JSON.stringify({...body,revision:item.revision})});if(body.deleted)setRemoved(updated);await reload();};
  const saveSpace=async(body:Json)=>{await api(base,{method:'PATCH',body:JSON.stringify(body)});setParent(null);await reload();await onChanged();};
  const loadMore=async()=>{if(!cursor||paging)return;pageRequest.current?.abort();const controller=new AbortController();pageRequest.current=controller;setPaging(true);setFailure('');try{const next=await api<Json>(`${base}/items?cursor=${encodeURIComponent(cursor)}`,{signal:controller.signal});if(!controller.signal.aborted)setMore({...next,items:[...items,...next.items]});}catch(value){if(!controller.signal.aborted)setFailure(value instanceof Error?value.message:'이전 연구 항목을 불러오지 못했습니다.');}finally{if(!controller.signal.aborted)setPaging(false);}};
  const download=()=>{const uri=URL.createObjectURL(new Blob([researchReportMarkdown(space!,items)],{type:'text/markdown;charset=utf-8'}));const anchor=document.createElement('a');anchor.href=uri;anchor.download='연구 기록.md';anchor.click();setTimeout(()=>URL.revokeObjectURL(uri),1000);};
  if(!space)return <section>{loading?<Loading label="저장한 연구 공간을 불러오고 있습니다"/>:<ErrorNotice message={error} onRetry={reload}/>}</section>;
  return <section className="research-workspace" aria-label="선택한 연구 공간"><header className="panel research-space-heading"><div><span className="eyebrow">{space.status==='archived'?'보관한 연구':'진행 중인 연구'}</span><h2>{space.title}</h2><p>{space.description}</p><small>자료 범위: {space.scope_label}</small></div><div className="research-item-actions"><RefreshButton onClick={reload} loading={loading}/><button type="button" className="outline-button" onClick={download} disabled={!items.length}>화면 내용 내보내기</button><button type="button" className="text-button" disabled={busy} onClick={async()=>{setBusy(true);setFailure('');try{await saveSpace({revision:space.revision,status:space.status==='active'?'archived':'active'});}catch(value){setFailure(value instanceof Error?value.message:'상태를 변경하지 못했습니다.');}finally{setBusy(false);}}}>{space.status==='active'?'연구 보관':'연구 다시 열기'}</button></div><SpaceSettings key={space.revision} space={space} packs={packs} onSave={saveSpace}/></header>
    {(failure||error)&&<ErrorNotice message={failure||error} onRetry={()=>{setFailure('');void reload();}}/>}{notice&&<SuccessNotice message={notice}/>}
    {removed&&<div className="success-notice" role="status"><span>항목을 목록에서 뺐습니다.</span><button type="button" onClick={async()=>{try{await patch(removed,{deleted:false});setRemoved(null);}catch(value){setFailure(value instanceof Error?value.message:'항목을 복구하지 못했습니다.');}}}>되돌리기</button></div>}
    {space.status==='active'&&<section className="panel research-composer"><form onSubmit={event=>{event.preventDefault();void submit({kind:'question',question,...(parent?{parent_id:parent.id}:{})},()=>{setQuestion('');setParent(null);});}}><h3>{parent?'후속 질문':'새 질문'}</h3>{parent&&<p className="research-parent">이전 질문: {parent.body.question} <button type="button" className="text-button" onClick={()=>setParent(null)}>새 질문으로 바꾸기</button></p>}<label>조사할 질문<textarea ref={questionInput} aria-label="연구 질문" rows={3} value={question} maxLength={2000} required disabled={busy||!space.scope_available} onChange={event=>setQuestion(event.target.value)}/></label><button className="primary-button" disabled={busy||!question.trim()||!space.scope_available}>{busy?'처리 중…':'조사하고 저장'}</button></form>
      <details><summary>연구 메모 남기기</summary><form onSubmit={event=>{event.preventDefault();void submit({kind:'note',text:note},()=>setNote(''));}}><label>메모<textarea aria-label="새 연구 메모" rows={4} maxLength={50000} required value={note} disabled={busy} onChange={event=>setNote(event.target.value)}/></label><button className="outline-button" disabled={busy||!note.trim()}>메모 추가</button></form></details>
      {space.scope_available&&<SourceFinder scope={space.scope} onAdd={add}/>} {!space.scope_available&&<p>자료 범위를 다시 선택하면 새 조사를 시작할 수 있습니다.</p>}
    </section>}
    <p className="research-loaded">표시한 항목: {items.length}개{cursor?' · 이전 항목을 더 불러올 수 있습니다.':''}</p>
    {!items.length&&!loading&&<Empty title="아직 연구 기록이 없습니다" body="첫 질문을 조사하거나 메모와 원문 북마크를 추가하세요."/>}
    {items.map(item=><ResearchItem key={`${item.id}:${item.revision}`} item={item} readOnly={space.status!=='active'} onPatch={patch} onOpen={setTarget} onGraph={onGraph} onFollow={value=>{setParent(value);questionInput.current?.focus();questionInput.current?.scrollIntoView({block:'center'});}}
      onTaskAction={async(value,action)=>{if(action==='cancel'){await api(`/api/v1/tasks/${value.task_id}/cancel`,{method:'POST',body:'{}'});await reload();}else await add({kind:'question',question:value.body.question,...(value.parent_id?{parent_id:value.parent_id}:{} )});}}/>)}
    {cursor&&<button type="button" className="outline-button" disabled={paging} onClick={loadMore}>{paging?'불러오는 중…':'이전 연구 항목 더 보기'}</button>}
    {target&&<ResourceDrawer target={target} onClose={()=>setTarget(null)}/>}
  </section>;
}
export function ResearchView({packs=[],scopeKey,onGraph}:{packs?:Pack[];scopeKey:string;onGraph:(id:string)=>void}){
  const preference=`paikp-research:${scopeKey}`;
  const [selected,setSelected]=useState(()=>{try{return localStorage.getItem(preference)||'';}catch{return '';}});
  const [status,setStatus]=useState('active'),[query,setQuery]=useState(''),[title,setTitle]=useState(''),[pack,setPack]=useState('');
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[more,setMore]=useState<Json|null>(null);
  const request=useRef<AbortController|null>(null),key=useRef<{body:string;key:string}|null>(null),pending=useRef(false);
  const url=`/api/v1/research-spaces?status=${status}&q=${encodeURIComponent(query)}`;
  const load=useCallback((signal:AbortSignal)=>api<Json>(url,{signal}),[url]);const {data,loading,error:loadError,reload}=useResource(load);
  useEffect(()=>{setMore(null);request.current?.abort();},[data,url]);useEffect(()=>()=>request.current?.abort(),[]);
  const choose=(value:string)=>{setSelected(value);try{localStorage.setItem(preference,value);}catch{/* Optional selection preference. */}};
  const create=async(event:React.FormEvent)=>{event.preventDefault();if(pending.current)return;pending.current=true;setBusy(true);setError('');const body=JSON.stringify({title,scope:pack?{ontology_package_id:pack}:{}});if(key.current?.body!==body)key.current={body,key:crypto.randomUUID()};
    try{const space=await api<Json>('/api/v1/research-spaces',{method:'POST',body:JSON.stringify({...JSON.parse(body),request_key:key.current.key})});key.current=null;setTitle('');choose(space.id);await reload();}catch(value){setError(value instanceof Error?value.message:'연구 공간을 만들지 못했습니다.');}finally{pending.current=false;setBusy(false);}};
  const spaces=more?.spaces||data?.spaces||[],cursor=more?more.cursor:data?.cursor;
  return <div className="page research-page"><PageHeading eyebrow="Personal research" title="연구 공간" description="주제별로 질문, 원문, 메모와 결과를 모으고 다음 조사로 이어갑니다."/>
    <div className="research-layout"><aside className="panel research-list" aria-label="내 연구 공간"><h2>내 연구</h2><label>주제 찾기<input aria-label="내 연구 주제 찾기" value={query} onChange={event=>setQuery(event.target.value)}/></label><label>연구 상태<select aria-label="연구 상태 필터" value={status} onChange={event=>setStatus(event.target.value)}><option value="active">진행 중</option><option value="archived">보관함</option></select></label>
      {(loadError||error)&&<ErrorNotice message={loadError||error} onRetry={reload}/>}<div className="research-space-list">{spaces.map((space:Json)=><button type="button" key={space.id} aria-pressed={selected===space.id} onClick={()=>choose(space.id)}><b>{space.title}</b><small>{space.scope_label}</small></button>)}</div>
      {!loading&&!spaces.length&&<p>이 조건의 연구 공간이 없습니다.</p>}{cursor&&<button type="button" className="outline-button" disabled={busy} onClick={async()=>{if(busy)return;setBusy(true);request.current?.abort();const controller=new AbortController();request.current=controller;try{const page=await api<Json>(`${url}&cursor=${encodeURIComponent(cursor)}`,{signal:controller.signal});if(!controller.signal.aborted)setMore({...page,spaces:[...spaces,...page.spaces]});}catch(value){if(!controller.signal.aborted)setError(value instanceof Error?value.message:'연구 공간을 불러오지 못했습니다.');}finally{setBusy(false);}}}>연구 공간 더 보기</button>}
      <form onSubmit={create}><h3>새 연구</h3><label>주제<input aria-label="새 연구 주제" required maxLength={200} value={title} disabled={busy} onChange={event=>setTitle(event.target.value)}/></label><label>자료 범위<ScopeChoice value={pack} onChange={setPack} packs={packs} disabled={busy}/></label><button className="primary-button" disabled={busy||!title.trim()}>{busy?'처리 중…':'연구 공간 만들기'}</button></form>
    </aside>{selected?<ResearchWorkspace key={`${scopeKey}:${selected}`} spaceId={selected} packs={packs} onChanged={reload} onGraph={onGraph}/>:<Empty title="주제를 정하고 연구를 시작하세요" body="새 연구 공간을 만들거나 저장한 연구를 선택하세요. 기록은 현재 계정에 저장됩니다."/>}</div>
  </div>;
}
