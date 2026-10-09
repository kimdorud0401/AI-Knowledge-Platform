// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from './api';
import { WorkflowEditor, newWorkflow } from './components/workflow-editor';
import { WorkflowRolePolicies } from './components/workflow-roles';
import { ApprovalsView } from './views/approvals';
import { WorkflowInput } from './components/workflow-form';
import { WorkflowsView } from './views/workflows';
import { WorkflowFailureDecision } from './components/workflow-failure';

vi.mock('./api',async original=>({...await original<typeof import('./api')>(),api:vi.fn()}));
Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});
let root:Root,host:HTMLDivElement;
beforeEach(()=>{vi.mocked(api).mockReset();host=document.createElement('div');document.body.append(host);root=createRoot(host);});
afterEach(async()=>{await act(async()=>root.unmount());host.remove();vi.restoreAllMocks();vi.unstubAllGlobals();});
const button=(text:string)=>[...host.querySelectorAll('button')].find(node=>node.textContent?.trim()===text)!;
const click=async(text:string)=>{await act(async()=>button(text).click());};
const submit=async(form:HTMLFormElement)=>{await act(async()=>form.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})));};
async function field(label:string,value:string) {
  const node=host.querySelector<HTMLInputElement|HTMLTextAreaElement|HTMLSelectElement>(`[aria-label="${label}"]`)!;
  await act(async()=>{const prototype=node instanceof HTMLSelectElement?HTMLSelectElement.prototype:node instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype,'value')!.set!.call(node,value);node.dispatchEvent(new Event(node instanceof HTMLSelectElement?'change':'input',{bubbles:true}));});
}
const workflow={...newWorkflow(),id:'wf_test',workflow_id:'wf_test',title:'자료 검토',revision:'current-revision',created_by:'owner',version:'1.0.0'};

it('configures read-tool retry and removes it when selecting a knowledge mutation',async()=>{
  vi.mocked(api).mockImplementation(async url=>catalog(url));
  await act(async()=>root.render(React.createElement(WorkflowEditor,{initial:newWorkflow(),editing:false,onSaved:vi.fn(),onClose:vi.fn()})));
  await field('review 단계 종류','tool');
  await act(async()=>host.querySelector<HTMLInputElement>('[aria-label="review 자동 재시도"]')!.click());
  expect(host.querySelector('[aria-label="review Agent가 보고한 실패 재시도"]')).toBeNull();
  await field('review 전체 시도 횟수','2');await submit(host.querySelector('form')!);
  const bodies=()=>vi.mocked(api).mock.calls.filter(([,options])=>options?.method==='POST').map(([,options])=>JSON.parse(String(options?.body)));
  expect(bodies()[0].definition.steps[0].retry).toEqual({max_attempts:2,backoff_seconds:30,retryable_errors:['MODEL_TIMEOUT','MODEL_CONNECTION_FAILED']});
  await field('review 사용할 도구','knowledge.propose_change');
  expect(host.querySelector('[aria-label="review 자동 재시도"]')).toBeNull();
  await submit(host.querySelector('form')!);expect(bodies().at(-1).definition.steps[0].retry).toBeUndefined();
});

it('saves analysis failure policy overrides and clears them when switching to external changes',async()=>{
  vi.mocked(api).mockImplementation(async(url,options)=>options?.method==='POST'?workflow:catalog(url));
  await act(async()=>root.render(React.createElement(WorkflowEditor,{initial:newWorkflow(),editing:false,onSaved:vi.fn(),onClose:vi.fn()})));
  await field('분석 실패 기본 처리','escalate');await field('review 단계 종류','agent');await field('review 실패 후 처리','continue');
  await submit(host.querySelector('form')!);
  let requests=vi.mocked(api).mock.calls.filter(([,options])=>options?.method==='POST');
  expect(JSON.parse(String(requests[0][1]?.body)).definition).toMatchObject({on_failure:'escalate',steps:[{on_failure:'continue',mode:'analysis'}]});
  await field('review 작업 범위','external_action');await submit(host.querySelector('form')!);
  requests=vi.mocked(api).mock.calls.filter(([,options])=>options?.method==='POST');
  expect(JSON.parse(String(requests[1][1]?.body)).definition.steps[0].on_failure).toBeUndefined();
  expect(host.querySelector('[aria-label="review 실패 후 처리"]')).toBeNull();
});

it('preserves the failure decision reason and request key after a lost response, and submits once on receipt',async()=>{
  let attempts=0;const decided=vi.fn();vi.mocked(api).mockImplementation(async()=>{if(++attempts===1)throw new Error('판단 응답 유실');return {action:'continue'};});
  await act(async()=>root.render(React.createElement(WorkflowFailureDecision,{runId:'run',failure:{step_id:'research',failure_id:'failure-1',error:'조사 실패'},onDecided:decided})));
  expect(button('판단 제출').disabled).toBe(true);
  await field('research 판단 사유','보조 조사 실패를 남기고 계속');await submit(host.querySelector('form')!);
  expect(host.textContent).toContain('판단 응답 유실');expect(host.querySelector<HTMLTextAreaElement>('textarea')!.value).toBe('보조 조사 실패를 남기고 계속');
  await submit(host.querySelector('form')!);
  const bodies=vi.mocked(api).mock.calls.map(([,options])=>JSON.parse(String(options?.body)));
  expect(bodies[0]).toEqual(bodies[1]);expect(bodies[0]).toMatchObject({failure_id:'failure-1',action:'continue',reason:'보조 조사 실패를 남기고 계속'});
  expect(decided).toHaveBeenCalledTimes(1);expect(host.querySelector('form')).toBeNull();expect(host.textContent).toContain('판단을 저장했습니다');
});

it('shows pending failure decisions in run records and preserves a failed step after continuation',async()=>{
  let resolved=false;
  vi.mocked(api).mockImplementation(async url=>{
    if(url.startsWith('/api/v1/workflow-runs?'))return {items:[{id:'failed_analysis',workflow_title:'보조 조사',workflow_version:'1.0.0',status:'running',pending_failure_count:1,created_at:'2026-10-09'}]};
    if(url.endsWith('/failure-decision')){resolved=true;return {action:'continue'};}
    if(url==='/api/v1/workflow-runs/failed_analysis')return {id:'failed_analysis',workflow_title:'보조 조사',workflow_version:'1.0.0',created_at:'2026-10-09',status:resolved?'completed':'running',runtime_steps:[{id:'research',type:'agent'}],
      step_state:[{step_id:'research',status:resolved?'failed':'waiting_resolution',failure_tolerated:resolved,failure_id:'f1',error:'자료 없음'}],outputs:{research:{status:'failed'}},
      pending_failures:resolved?[]:[{step_id:'research',failure_id:'f1',error:'자료 없음'}]};
    return catalog(url);
  });
  await act(async()=>root.render(React.createElement(WorkflowsView)));await click('실행 기록');
  const item=[...host.querySelectorAll('button')].find(node=>node.textContent?.startsWith('보조 조사'))!;
  expect(item.textContent).toContain('실패 판단 1건 대기');await act(async()=>item.click());
  expect(host.textContent).toContain('실패 후 판단 대기');await field('research 판단 사유','보조 조사 생략');await submit(host.querySelector('form')!);
  expect(host.textContent).toContain('실패 후 계속 진행');expect(host.querySelector('[aria-label="research 실패 처리"]')).toBeNull();
});
const summary={id:'wf_test',title:'자료 검토',version:'1.0.0',step_count:1,created_by:'owner'};
function catalog(url:string):any {
  if(url==='/api/v1/workflow-role-policies')return {can_manage:false,policies:[{id:'research_review',title:'연구 검토자',enabled:true,revision:1}]};
  if(url==='/api/v1/workflow-tools')return {tools:[{name:'knowledge.search',description:'자료 검색',input_schema:{type:'object',properties:{query:{type:'string'}},required:['query']},replay_policy:'read',approval_required:false},
    {name:'knowledge.propose_change',description:'근거 기반 지식 갱신',input_schema:{type:'object'},replay_policy:'verified',approval_required:false}]};
  if(url.startsWith('/api/v1/workflows?'))return {items:[summary],capabilities:{author:true,execute:true},next_cursor:null};
  if(url.endsWith('/readiness'))return {ready:true,steps:[{step_id:'review',ready:true}]};
  if(url.endsWith('/versions'))return {versions:[{version:'1.0.0'}]};
  if(url==='/api/v1/workflows/wf_test')return workflow;
  if(url==='/api/v1/agent-executors')return {executors:[]};
  return {items:[],next_cursor:null};
}

it('chooses a governed core tool, preserves dependency bindings and explains the fact gate',async()=>{
  const saved=vi.fn();
  vi.mocked(api).mockImplementation(async(url,options)=>options?.method==='POST'?workflow:catalog(url));
  await act(async()=>root.render(React.createElement(WorkflowEditor,{initial:newWorkflow(),editing:false,onSaved:saved,onClose:vi.fn()})));
  await field('review 단계 종류','tool');
  expect(host.textContent).toContain('내장 도구 실행'); expect(host.textContent).toContain('도구 입력 형식 보기');
  await field('review 사용할 도구','knowledge.propose_change');
  expect(host.textContent).toContain('출처·사실 검증을 통과한 변경만 자동 반영');
  await field('review 도구 입력',JSON.stringify({target_type:'wiki',claims:'${inputs.claims}'}));
  await submit(host.querySelector('form')!);
  const body=JSON.parse(String(vi.mocked(api).mock.calls.find(([,options])=>options?.method==='POST')![1]!.body));
  expect(body.definition.steps[0]).toMatchObject({type:'tool',runtime:'core',tool:'knowledge.propose_change',inputs:{target_type:'wiki',claims:'${inputs.claims}'}});
  expect(saved).toHaveBeenCalledTimes(1);
});

it('shows a held fact change separately from a completed tool call',async()=>{
  vi.mocked(api).mockImplementation(async url=>{
    if(url.startsWith('/api/v1/workflow-runs?'))return {items:[{id:'held_run',workflow_title:'검증 흐름',workflow_version:'1.0.0',status:'completed',created_at:'2026-10-09'}]};
    if(url==='/api/v1/workflow-runs/held_run')return {id:'held_run',workflow_title:'검증 흐름',workflow_version:'1.0.0',status:'completed',created_at:'2026-10-09',runtime_steps:[{id:'change',type:'tool'}],
      step_state:[{step_id:'change',status:'completed',core_tool:'knowledge.propose_change',output:{data:{status:'held'}}}],outputs:{change:{data:{status:'held'}}}};
    return catalog(url);
  });
  await act(async()=>root.render(React.createElement(WorkflowsView)));
  await click('실행 기록');
  const item=[...host.querySelectorAll('button')].find(node=>node.textContent?.startsWith('검증 흐름'))!;
  await act(async()=>item.click());
  expect(host.textContent).toContain('지식 변경 보류: 결과에서 검증 사유를 확인하세요.');
  expect(host.textContent).not.toContain('사실 검증 후 반영됨');
});

it('preserves a versioned draft and its request key after an uncertain save without stripping advanced fields',async()=>{
  let tries=0;const saved=vi.fn();
  vi.mocked(api).mockImplementation(async(url,options)=>{if(options?.method==='PUT'){if(++tries===1)throw new Error('연결 끊김');return {...workflow,version:'1.0.1'};}return catalog(url);});
  await act(async()=>root.render(React.createElement(WorkflowEditor,{initial:{...workflow,version:'1.0.1',max_concurrency:3,timeouts:{instance_seconds:100}},editing:true,onSaved:saved,onClose:vi.fn()})));
  await field('흐름 이름','수정한 연구 흐름');await submit(host.querySelector('form')!);
  expect(host.textContent).toContain('연결 끊김');expect(host.querySelector<HTMLInputElement>('[aria-label="흐름 이름"]')!.value).toBe('수정한 연구 흐름');
  await submit(host.querySelector('form')!);
  const requests=vi.mocked(api).mock.calls.filter(([,options])=>options?.method==='PUT');
  expect(requests).toHaveLength(2);expect(requests[1][1]?.headers).toEqual(requests[0][1]?.headers);
  expect(JSON.parse(String(requests[0][1]?.body))).toMatchObject({revision:'current-revision',definition:{title:'수정한 연구 흐름',version:'1.0.1',max_concurrency:3,timeouts:{instance_seconds:100}}});
  expect(saved).toHaveBeenCalledTimes(1);
});

it('submits typed assigned input, retains values on failure and reuses the signal receipt key',async()=>{
  let attempts=0;const received=vi.fn();
  vi.mocked(api).mockImplementation(async()=>{if(++attempts===1)throw new Error('입력 응답 유실');return {status:'received'};});
  await act(async()=>root.render(React.createElement(WorkflowInput,{input:{run_id:'r',step_id:'s',workflow_title:'입력 요청',form_schema:{type:'object',required:['count','ready'],properties:{count:{type:'integer',title:'횟수'},ready:{type:'boolean',title:'진행 여부'},note:{type:'string',title:'메모'}}}},onReceived:received})));
  await field('횟수','3');await field('진행 여부','false');await field('메모','다음 자료를 기다림');
  await submit(host.querySelector('form')!);expect(host.textContent).toContain('입력 응답 유실');
  expect(host.querySelector<HTMLTextAreaElement>('[aria-label="메모"]')!.value).toBe('다음 자료를 기다림');
  await submit(host.querySelector('form')!);
  const requests=vi.mocked(api).mock.calls.map(([,options])=>JSON.parse(String(options?.body)));
  expect(requests[0]).toMatchObject({data:{count:3,ready:false,note:'다음 자료를 기다림'}});expect(requests[1]).toEqual(requests[0]);expect(received).toHaveBeenCalledTimes(1);
});

it('pins the displayed definition on execution and does not duplicate an uncertain start',async()=>{
  let attempts=0;
  vi.mocked(api).mockImplementation(async(url,options)=>{if(url.endsWith('/execute')){if(++attempts===1)throw new Error('실행 응답 유실');return {id:'run_new'};}
    if(url==='/api/v1/workflow-runs/run_new')return {id:'run_new',workflow_title:'자료 검토',workflow_version:'1.0.0',status:'completed',created_at:'2026-01-01',definition:workflow,step_state:[],outputs:{}};
    return catalog(url);});
  await act(async()=>root.render(React.createElement(WorkflowsView)));await click('자료 검토v1.0.0 · 1개 단계 · 내 흐름');
  await field('업무 요청','원문을 비교해 주세요');await submit(host.querySelector('.wf-launch form')!);await submit(host.querySelector('.wf-launch form')!);
  const requests=vi.mocked(api).mock.calls.filter(([url])=>url.endsWith('/execute'));
  expect(requests).toHaveLength(2);expect(requests[0][1]?.headers).toEqual(requests[1][1]?.headers);
  expect(JSON.parse(String(requests[0][1]?.body))).toEqual({inputs:{question:'원문을 비교해 주세요'},definition_revision:'current-revision'});
  expect(host.querySelector('[aria-label="업무 흐름 실행 결과"]')!.textContent).toContain('완료');
  await click('내 흐름');await submit(host.querySelector('.wf-launch form')!);
  const repeated=vi.mocked(api).mock.calls.filter(([url])=>url.endsWith('/execute'));
  expect(repeated).toHaveLength(3);expect(repeated[2][1]?.headers).not.toEqual(repeated[1][1]?.headers);
});

it('ignores late results from a previously selected run',async()=>{
  let late!:(value:any)=>void;
  const run=(id:string)=>({id,workflow_title:`실행 ${id}`,workflow_version:'1.0.0',created_at:'2026-01-01',status:'completed',definition:workflow,outputs:{result:id},step_state:[]});
  vi.mocked(api).mockImplementation(url=>{
    if(url==='/api/v1/workflow-runs/old')return new Promise(resolve=>{late=resolve;});
    if(url==='/api/v1/workflow-runs/new')return Promise.resolve(run('new'));
    if(url.startsWith('/api/v1/workflow-runs?'))return Promise.resolve({items:[run('old'),run('new')]});
    return Promise.resolve(catalog(url));
  });
  await act(async()=>root.render(React.createElement(WorkflowsView)));await click('실행 기록');
  const rows=[...host.querySelectorAll<HTMLButtonElement>('[aria-label="실행 기록 목록"] > button')];
  await act(async()=>rows[0].click());await act(async()=>rows[1].click());await act(async()=>late(run('old')));
  expect(host.querySelector('[aria-label="업무 흐름 실행 결과"]')!.textContent).toContain('실행 new');
  expect(host.querySelector('[aria-label="업무 흐름 실행 결과"]')!.textContent).not.toContain('실행 old');
});

it('keeps entered form values across inbox refreshes and draft edits across tab changes',async()=>{
  const input={run_id:'r',step_id:'s',workflow_title:'내 입력',form_schema:{type:'object',properties:{answer:{type:'string',title:'답변'}}}};
  vi.mocked(api).mockImplementation(async url=>url.startsWith('/api/v1/workflow-inputs?')?{items:[input]}:catalog(url));
  vi.spyOn(document,'hidden','get').mockReturnValue(false);
  await act(async()=>root.render(React.createElement(WorkflowsView)));await click('새 업무 흐름');await field('흐름 이름','작성 중인 정의');
  await click('내 입력');await field('답변','작성 중인 입력');
  await act(async()=>document.dispatchEvent(new Event('visibilitychange')));
  expect(host.querySelector<HTMLTextAreaElement>('[aria-label="답변"]')!.value).toBe('작성 중인 입력');
  await click('내 흐름');expect(host.querySelector<HTMLInputElement>('[aria-label="흐름 이름"]')!.value).toBe('작성 중인 정의');
});

it('does not present unavailable remote executors as ready to start',async()=>{
  vi.mocked(api).mockImplementation(async url=>url.endsWith('/readiness')?{ready:false,steps:[{step_id:'agent',ready:false,reason:'실행기가 연결되지 않았습니다.'}]}:catalog(url));
  await act(async()=>root.render(React.createElement(WorkflowsView)));await click('자료 검토v1.0.0 · 1개 단계 · 내 흐름');
  expect(button('실행 시작').disabled).toBe(true);expect(host.textContent).toContain('실행기가 연결되지 않았습니다.');
});

it('creates a repeat step with a typed list, bounded concurrency and per-item input without editing the whole JSON',async()=>{
  const saved=vi.fn();vi.mocked(api).mockImplementation(async(url,options)=>options?.method==='POST'?{id:'wf_map'}:catalog(url));
  await act(async()=>root.render(React.createElement(WorkflowEditor,{initial:newWorkflow(),editing:false,onSaved:saved,onClose:vi.fn()})));
  await field('review 단계 종류','map');await field('review 동시 처리 수','3');await field('review 허용 실패 수','1');
  await field('전체 원격 동시 실행 수','4');await field('review 항목 업무 요청','자료를 검토하고 출처를 정리하세요.');
  await act(async()=>host.querySelector<HTMLInputElement>('[aria-label="review 항목 자동 재시도"]')!.click());
  await field('review 항목 전체 시도 횟수','4');
  await submit(host.querySelector('form')!);
  const request=vi.mocked(api).mock.calls.find(([,options])=>options?.method==='POST')!;
  expect(JSON.parse(String(request[1]?.body)).definition).toMatchObject({max_concurrency:4,
    inputs_schema:{properties:{items:{type:'array'}},required:expect.arrayContaining(['items'])},
    steps:[{id:'review',type:'map',items:'${inputs.items}',max_concurrency:3,failure_threshold:1,
      step:{runtime:'remote',objective:'자료를 검토하고 출처를 정리하세요.',inputs:{item:'${item}',index:'${item_index}'},retry:{max_attempts:4,backoff_seconds:30}}}]});
  expect(saved).toHaveBeenCalledOnce();
});

it('shows ordered item progress and tolerated failures even when the run is completed',async()=>{
  const run={id:'map_run',workflow_title:'자료별 반복',workflow_version:'1.0.0',status:'completed',created_at:'2026-01-01',definition:workflow,
    runtime_steps:[{id:'batch',type:'map',title:'자료 조사'},{id:'batch__map_0',type:'agent',parent_id:'batch',item_index:0,title:'조사'},{id:'batch__map_1',type:'agent',parent_id:'batch',item_index:1,title:'조사'}],
    step_state:[{step_id:'batch',status:'completed',map_progress:{total:2,completed:1,skipped:0,failed:1}},
      {step_id:'batch__map_0',status:'completed'},{step_id:'batch__map_1',status:'failed',failure_tolerated:true,error:'원격 처리 실패'}],outputs:{batch:[{status:'completed'},{status:'failed'}]}};
  vi.mocked(api).mockImplementation(async url=>url==='/api/v1/workflow-runs/map_run'?run:url.startsWith('/api/v1/workflow-runs?')?{items:[run]}:catalog(url));
  await act(async()=>root.render(React.createElement(WorkflowsView)));await click('실행 기록');
  await act(async()=>host.querySelector<HTMLButtonElement>('[aria-label="실행 기록 목록"] > button')!.click());
  const detail=host.querySelector('[aria-label="업무 흐름 실행 결과"]')!;
  expect(detail.textContent).toContain('전체 2개 · 완료 1 · 제외 0 · 실패 1');expect(detail.textContent).toContain('2번째 항목');
  expect(detail.textContent).toContain('허용 범위 내 실패');expect(detail.textContent).toContain('원격 처리 실패');
  expect(detail.textContent).toContain('상위 반복: batch');
  expect(detail.querySelector('progress')?.value).toBe(2);
});

it('saves explicit analysis retry conditions and clears retry when switching to external changes',async()=>{
  vi.mocked(api).mockImplementation(async url=>catalog(url));
  await act(async()=>root.render(React.createElement(WorkflowEditor,{initial:newWorkflow(),editing:false,onSaved:vi.fn(),onClose:vi.fn()})));
  await field('review 단계 종류','agent');await field('review 업무 요청','자료 조사');
  const checkbox=host.querySelector<HTMLInputElement>('[aria-label="review 자동 재시도"]')!;
  expect(checkbox.checked).toBe(false);await act(async()=>checkbox.click());
  await field('review 전체 시도 횟수','5');await field('review 재시도 대기 시간','120');
  await act(async()=>host.querySelector<HTMLInputElement>('[aria-label="review Agent가 보고한 실패 재시도"]')!.click());
  await submit(host.querySelector('form')!);
  const bodies=()=>vi.mocked(api).mock.calls.filter(([,options])=>options?.method==='POST').map(([,options])=>JSON.parse(String(options?.body)));
  expect(bodies()[0].definition.steps[0].retry).toEqual({max_attempts:5,backoff_seconds:120,retryable_errors:['DELEGATION_LEASE_EXPIRED','DELEGATION_EXPIRED','AGENT_REPORTED_FAILURE']});
  await field('review 작업 범위','external_action');expect(host.querySelector('[aria-label="review 자동 재시도"]')).toBeNull();
  await submit(host.querySelector('form')!);expect(bodies().at(-1).definition.steps[0]).not.toHaveProperty('retry');
});

it('shows a retry schedule and preserves failed attempt history after success',async()=>{
  const run:any={id:'retry_run',workflow_title:'조사 재시도',workflow_version:'1.0.0',status:'running',created_at:'2026-01-01',definition:workflow,
    runtime_steps:[{id:'research',type:'agent',title:'원문 조사',retry:{max_attempts:3}}],
    step_state:[{step_id:'research',status:'waiting_retry',attempt:1,next_attempt:2,retry_at:'2026-01-01T12:00:00Z',attempt_history:[{attempt:1,status:'failed',failure_code:'DELEGATION_LEASE_EXPIRED',completed_at:'2026-01-01T11:59:00Z'}]}],outputs:{}};
  vi.mocked(api).mockImplementation(async url=>url==='/api/v1/workflow-runs/retry_run'?run:url.startsWith('/api/v1/workflow-runs?')?{items:[run]}:catalog(url));
  await act(async()=>root.render(React.createElement(WorkflowsView)));await click('실행 기록');
  await act(async()=>host.querySelector<HTMLButtonElement>('[aria-label="실행 기록 목록"] > button')!.click());
  expect(host.textContent).toContain('재시도 대기');expect(host.textContent).toContain('2/3회차');expect(host.textContent).toContain('시도 이력 (1건)');
  const timestamp=host.querySelector<HTMLTimeElement>('time[datetime="2026-01-01T12:00:00Z"]')!;
  expect(timestamp.textContent).toMatch(/\d{1,2}:\d{2}:\d{2}/);
  run.status='completed';run.step_state[0]={...run.step_state[0],status:'completed',attempt:2,attempt_history:[...run.step_state[0].attempt_history,{attempt:2,status:'completed',completed_at:'2026-01-01T12:01:00Z'}]};
  const refresh=[...host.querySelector('[aria-label="업무 흐름 실행 결과"]')!.querySelectorAll<HTMLButtonElement>('button')].find(button=>button.textContent?.trim()==='새로고침')!;
  await act(async()=>refresh.click());
  expect(host.textContent).toContain('시도 이력 (2건)');expect(host.textContent).toContain('1회차 · Agent 응답 중단');expect(host.textContent).toContain('2회차 · 완료');
  expect(host.textContent).not.toContain('재시도 예정:');
});

it('saves a declared role and an approval gate without treating it as a knowledge verification',async()=>{
  const saved=vi.fn();
  vi.mocked(api).mockImplementation(async(url,options)=>options?.method==='POST'?{...workflow}:catalog(url));
  await act(async()=>root.render(React.createElement(WorkflowEditor,{initial:newWorkflow(),editing:false,onSaved:saved,onClose:vi.fn()})));
  await field('추가할 역할 이름','research_reviewer');await click('역할 추가');
  await field('research_reviewer 담당자 정책','research_review');await field('review 단계 종류','approval');
  await field('review 승인 담당 역할','research_reviewer');await field('review 승인 요청 내용','근거 자료를 검토하세요');
  await submit(host.querySelector('form')!);
  const sent=vi.mocked(api).mock.calls.find(([,options])=>options?.method==='POST')!;
  expect(JSON.parse(String(sent[1]?.body))).toMatchObject({definition:{roles:{research_reviewer:{policy:'research_review',distinct_from:['requester']}},
    steps:[{type:'approval',policy:'research_review',approver_role:'research_reviewer',summary_template:'근거 자료를 검토하세요'}]}});
  expect(host.textContent).toContain('지식 변경의 사실 검증은 별도로 적용됩니다.');
});

it('preserves role policy revisions and explains conflicts without resubmitting a stale edit',async()=>{
  const policy={id:'review_policy',title:'검토자',selection:'fixed',principal_id:'reviewer',required_role:'employee',exclude_requester:true,enabled:true,revision:2,updated_at:'2026-01-01'};
  vi.mocked(api).mockImplementation(async(_url,options)=>{if(options?.method==='PUT')throw new Error('역할 정책이 변경되었습니다. 새로고침 후 저장하세요.');
    return {can_manage:true,policies:[policy],accounts:[{id:'reviewer',display_name:'검토자',roles:['employee']}]};});
  await act(async()=>root.render(React.createElement(WorkflowRolePolicies)));
  await click('정책 review_policy 편집');await field('정책 수정 사유','담당 범위 확인');await submit(host.querySelector('form')!);
  const sent=vi.mocked(api).mock.calls.find(([,options])=>options?.method==='PUT')!;
  const payload=JSON.parse(String(sent[1]?.body));expect(payload.revision).toBe(2);expect(payload.updated_at).toBeUndefined();
  expect(host.textContent).toContain('새로고침 후 저장하세요.');expect(host.querySelector<HTMLInputElement>('[aria-label="정책 코드"]')!.disabled).toBe(true);
});

it('keeps an owner from seeing approval decision controls for another assigned reviewer',async()=>{
  vi.mocked(api).mockResolvedValue({total:1,approvals:[{id:'role_approval',summary:'연구 검토',risk_level:'R3',requested_by:'owner',expires_at:'2026-12-01',can_decide:false}]});
  await act(async()=>root.render(React.createElement(ApprovalsView)));
  expect(host.textContent).toContain('현재 배정된 승인자만 결정할 수 있습니다.');
  expect(host.querySelector('[aria-label="role_approval 결정 사유"]')).toBeNull();
  expect([...host.querySelectorAll('button')].some(button=>button.textContent?.trim()==='승인')).toBe(false);
});
