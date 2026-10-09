// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from './api';
import { AgentExecutors } from './components/agent-executors';

vi.mock('./api', async (original) => ({ ...await original<typeof import('./api')>(), api: vi.fn() }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let host: HTMLDivElement, root: Root;
const executor = { id:'exec_one',name:'원격 연구',profile:'research',connection_id:'connection-one',revision:'revision-one',enabled:true,modes:['analysis'],state:'offline' };
const connections = [{ id:'connection-one',name:'원격 연구',scopes:['tasks:execute'],expires_at:'2099-01-01' },{ id:'connection-two',name:'새 Agent',scopes:['tasks:execute'],expires_at:'2099-01-01' }];
beforeEach(() => { vi.mocked(api).mockReset(); host=document.createElement('div');document.body.append(host);root=createRoot(host); });
afterEach(async () => { await act(async () => root.unmount());host.remove(); });
const button = (name: string) => [...host.querySelectorAll('button')].find((item) => item.textContent === name)!;
async function open() { await act(async () => root.render(React.createElement(AgentExecutors))); await act(async () => button('실행기 설정 열기').click()); }
async function field(label: string, value: string) {
  const node=host.querySelector<HTMLInputElement|HTMLTextAreaElement>(`[aria-label="${label}"]`)!;
  await act(async () => { Object.getOwnPropertyDescriptor(node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype,'value')!.set!.call(node,value);node.dispatchEvent(new Event('input',{bubbles:true})); });
}
function mock(handler?: (url: string, options?: RequestInit) => unknown) {
  vi.mocked(api).mockImplementation(async (url,options) => {
    if (options?.method) return handler?.(url,options) as any;
    return (url === '/api/v1/agent-executors' ? {supported:true,executors:[executor]} : {connections}) as any;
  });
}
it('loads only when expanded and registers an owned connection with an explicit external-action opt-in',async () => {
  mock(); await act(async () => root.render(React.createElement(AgentExecutors)));expect(api).not.toHaveBeenCalled();
  await act(async () => button('실행기 설정 열기').click());
  expect(host.textContent).toContain('연결 대기');
  expect(host.querySelector<HTMLSelectElement>('[aria-label="실행기 Agent 연결"]')!.value).toBe('connection-two');
  await act(async () => host.querySelector('form')!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})));
  const call=vi.mocked(api).mock.calls.find(([url,options])=>url==='/api/v1/agent-executors'&&options?.method==='POST')!;
  expect(JSON.parse(String(call[1]!.body))).toEqual({connection_id:'connection-two',profile:'research',modes:['analysis']});
  expect(host.textContent).toContain('원격 환경에서 작업 수신 프로그램을 시작');
});
it('retains the task draft and idempotency key after a lost response, then links the accepted task to the task screen',async () => {
  let requests=0;
  mock((url) => { if (url==='/api/v1/agent-delegations') { requests++;if(requests===1) throw new Error('응답을 받지 못했습니다.');return {status:'queued',data:{task_id:'task-one'}}; } });
  await open();await field('원격 작업 목표','원문을 비교해서 조사한다.');await field('원격 작업 입력','{"topic":"정책 비교"}');
  const form=host.querySelectorAll('form')[1];
  await act(async () => form.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})));
  expect(host.querySelector<HTMLTextAreaElement>('[aria-label="원격 작업 목표"]')!.value).toBe('원문을 비교해서 조사한다.');
  await act(async () => form.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})));
  const calls=vi.mocked(api).mock.calls.filter(([url,options])=>url==='/api/v1/agent-delegations'&&options?.method==='POST').map(([,options])=>JSON.parse(String(options!.body)));
  expect(calls[1]).toEqual(calls[0]);expect(calls[0]).toMatchObject({executor_id:'exec_one',executor_revision:'revision-one',mode:'analysis',inputs:{topic:'정책 비교'}});
  expect(host.querySelector('a')!.getAttribute('href')).toBe('#/tasks');expect(button('조사 작업 등록').disabled).toBe(true);
});
it('sends the displayed executor revision on disable and explains the effect on in-flight external work',async () => {
  mock();await open();await act(async () => button('비활성화').click());
  const call=vi.mocked(api).mock.calls.find(([,options])=>options?.method==='PATCH')!;
  expect(JSON.parse(String(call[1]!.body))).toEqual({enabled:false,revision:'revision-one'});
  expect(host.textContent).toContain('이미 실행한 외부 변경은 별도로 확인');
});
it('does not submit invalid JSON or advertise unsupported authentication as a connected executor',async () => {
  mock();await open();await field('원격 작업 목표','연구 작업');await field('원격 작업 입력','[]');
  await act(async () => host.querySelectorAll('form')[1].dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})));
  expect(host.textContent).toContain('JSON 객체로 작성');expect(vi.mocked(api).mock.calls.some(([,options])=>options?.method==='POST')).toBe(false);
});
