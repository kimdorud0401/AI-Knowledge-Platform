// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from './api';
import { ResearchView } from './views/research';
import { SaveTaskToResearch } from './components/save-task-to-research';
import { ResourceDrawer } from './resource-drawer';
import { researchReportMarkdown } from '../shared/research-report';

vi.mock('./api', async (original) => ({ ...await original<typeof import('./api')>(), api: vi.fn() }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.mocked(api).mockReset(); localStorage.clear();
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const button = (label: string) => [...host.querySelectorAll('button')].find((node) => node.textContent?.trim() === label)!;
const space = { id:'research-1', title:'장비 연구', description:'운용 기준 조사', revision:'r1', status:'active', scope:{ontology_package_id:'equipment',collection_id:'col-equipment'}, scope_label:'장비', scope_available:true };
const report = {title:'저장된 조사',summary:'원문으로 확인한 내용',sections:[{heading:'답변',text:'점검 주기는 7일이다.'}],evidence:[{id:'e1',title:'장비 지침',quote:'점검 주기는 7일이다.',uri:'pkp://document/d1/fragment/f1'}],warnings:[]};
const question = {id:'question-1',kind:'question',revision:'q1',created_at:'2026-01-01',body:{question:'장비의 점검 주기는?'},task_id:'task-1',task:{status:'succeeded'},report};
const note = {id:'note-1',kind:'note',revision:'n1',created_at:'2026-01-02',body:{title:'원문 확인',text:'담당자에게 확인할 항목'}};
function mockWorkspace(items: unknown[] = [question, note]) {
  vi.mocked(api).mockImplementation(async (url) => {
    if (url === '/api/v1/research-spaces/research-1') return space;
    if (url.includes('/items')) return {items,cursor:null};
    return {spaces:[space],cursor:null};
  });
}
async function mount() {
  await act(async () => root.render(React.createElement(ResearchView,{scopeKey:'owner',packs:[{id:'equipment',name:'장비',collection_id:'col-equipment'}],onGraph:vi.fn()})));
}
async function field(label: string, value: string) {
  const node = host.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(`[aria-label="${label}"]`)!;
  await act(async () => {
    const prototype = node instanceof HTMLSelectElement ? HTMLSelectElement.prototype : node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype,'value')!.set!.call(node,value);
    node.dispatchEvent(new Event(node instanceof HTMLSelectElement ? 'change' : 'input',{bubbles:true}));
  });
}
async function submitField(label: string) {
  await act(async () => { host.querySelector(`[aria-label="${label}"]`)!.closest('form')!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})); });
}

it('retains scope and the same creation key when the response is lost', async () => {
  let attempts = 0;
  vi.mocked(api).mockImplementation(async (url,options) => {
    if (options?.method === 'POST') { if (++attempts === 1) throw new Error('응답을 받지 못했습니다.'); return space; }
    if (url === '/api/v1/research-spaces/research-1') return space;
    if (url.includes('/items')) return {items:[],cursor:null};
    return {spaces:[],cursor:null};
  });
  await mount(); await field('새 연구 주제','장비 연구'); await field('연구 자료 범위','equipment');
  await submitField('새 연구 주제'); expect(host.textContent).toContain('응답을 받지 못했습니다.');
  await submitField('새 연구 주제');
  const posts = vi.mocked(api).mock.calls.filter(([,options])=>options?.method==='POST').map(([,options])=>JSON.parse(String(options?.body)));
  expect(posts).toHaveLength(2); expect(posts[0]).toEqual(posts[1]);
  expect(posts[0]).toMatchObject({title:'장비 연구',scope:{ontology_package_id:'equipment'}});
  expect(localStorage.getItem('paikp-research:owner')).toBe(space.id);
});

it('restores a selected space, submits a follow-up against its saved parent and exports the displayed results without rerunning', async () => {
  localStorage.setItem('paikp-research:owner',space.id); mockWorkspace();
  let downloaded: Blob | undefined;
  vi.stubGlobal('URL',Object.assign(class extends URL {},{createObjectURL:(blob:Blob)=>{downloaded=blob;return 'blob:research';},revokeObjectURL:vi.fn()}));
  vi.spyOn(HTMLAnchorElement.prototype,'click').mockImplementation(()=>undefined);
  await mount(); expect(host.textContent).toContain('점검 주기는 7일이다.');
  await act(async()=>button('화면 내용 내보내기').click());
  const contents = await new Promise<string>((resolve)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result));reader.readAsText(downloaded!);});
  expect(contents).toBe(researchReportMarkdown(space,[question,note]));
  expect(vi.mocked(api).mock.calls.some(([,options])=>options?.method==='POST')).toBe(false);
  await act(async()=>button('후속 질문').click()); await field('연구 질문','그 점검의 담당자는?'); await submitField('연구 질문');
  const post = vi.mocked(api).mock.calls.find(([,options])=>options?.method==='POST')!;
  expect(post[0]).toBe('/api/v1/research-spaces/research-1/items');
  expect(JSON.parse(String(post[1]?.body))).toMatchObject({kind:'question',question:'그 점검의 담당자는?',parent_id:question.id});
});

it('uses the saved scope to find and bookmark exact evidence, and preserves a failed request key', async () => {
  localStorage.setItem('paikp-research:owner',space.id); let attempts = 0;
  vi.mocked(api).mockImplementation(async (url,options) => {
    if (options?.method==='POST') { if (++attempts===1) throw new Error('저장 응답 없음'); return {}; }
    if (url.startsWith('/api/v1/search?')) return {results:[{id:'f1',type:'fragment',title:'장비 지침',snippet:'점검 주기는 7일이다.',evidence:{evidenceId:'e1'}}]};
    if (url === '/api/v1/research-spaces/research-1') return space;
    if (url.includes('/items')) return {items:[],cursor:null};
    return {spaces:[space],cursor:null};
  });
  await mount(); await field('연구에 저장할 자료 검색','점검'); await submitField('연구에 저장할 자료 검색');
  const search = vi.mocked(api).mock.calls.find(([url])=>url.startsWith('/api/v1/search?'))![0];
  expect(search).toContain('collection=col-equipment'); expect(search).toContain('ontology_package_id=equipment');
  await act(async()=>button('북마크').click()); expect(host.textContent).toContain('저장 응답 없음');
  await act(async()=>button('북마크').click());
  const posts=vi.mocked(api).mock.calls.filter(([,options])=>options?.method==='POST').map(([,options])=>JSON.parse(String(options?.body)));
  expect(posts[0]).toEqual(posts[1]); expect(posts[1]).toMatchObject({kind:'bookmark',resource_type:'evidence',resource_id:'e1'});
});

it('saves a completed task by reference, without executing it again on a retry', async () => {
  let attempts = 0;
  vi.mocked(api).mockImplementation(async (_url,options) => {
    if (options?.method==='POST' && ++attempts===1) throw new Error('저장 응답 없음');
    return {spaces:[space]};
  });
  await act(async()=>root.render(React.createElement(SaveTaskToResearch,{taskId:'task-1'})));
  await act(async()=>button('연구 공간에 저장').click()); await field('결과를 저장할 연구 공간',space.id);
  await submitField('결과를 저장할 연구 공간'); await submitField('결과를 저장할 연구 공간');
  const posts=vi.mocked(api).mock.calls.filter(([,options])=>options?.method==='POST');
  expect(posts.map(([url])=>url)).toEqual(Array(2).fill('/api/v1/research-spaces/research-1/items'));
  expect(posts[0][1]?.body).toBe(posts[1][1]?.body);
  expect(JSON.parse(String(posts[0][1]?.body))).toMatchObject({kind:'task',task_id:'task-1'});
  expect(host.textContent).toContain('작업 결과를 연구 공간에 저장했습니다.');
});

it('opens the saved source version rather than substituting the current document body', async () => {
  Object.defineProperty(HTMLDialogElement.prototype,'showModal',{configurable:true,value:vi.fn()});
  Object.defineProperty(HTMLDialogElement.prototype,'close',{configurable:true,value:vi.fn()});
  vi.mocked(api).mockImplementation(async (url)=>url.includes('/versions/1')?{title:'장비 원문',version:1,normalized_content:'처음 검사 주기는 7일이다.'}:{subscriptions:[]});
  await act(async()=>root.render(React.createElement(ResourceDrawer,{target:{type:'document',id:'d1',title:'장비 원문',version:1},onClose:vi.fn()})));
  expect(host.textContent).toContain('저장한 근거의 원문 v1'); expect(host.textContent).toContain('처음 검사 주기는 7일이다.');
  expect(vi.mocked(api).mock.calls.some(([url])=>url==='/api/v1/documents/d1')).toBe(false);
});
