// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from './api';
import { SubscriptionButton } from './components/subscription-button';
import { NotificationCenter } from './components/workspace-tools';
import { ReviewQueueView } from './views/review-queue';

vi.mock('./api', async (original) => ({ ...await original<typeof import('./api')>(), api: vi.fn() }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.mocked(api).mockReset(); host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open',''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
const button = (text: string) => [...host.querySelectorAll('button')].find((node) => node.textContent?.trim() === text)!;
async function field(label: string, value: string) {
  const node = host.querySelector<HTMLTextAreaElement | HTMLSelectElement>(`[aria-label="${label}"]`)!;
  await act(async () => { const prototype = node instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLTextAreaElement.prototype;
    Object.getOwnPropertyDescriptor(prototype,'value')!.set!.call(node,value); node.dispatchEvent(new Event(node instanceof HTMLSelectElement ? 'change' : 'input', { bubbles:true })); });
}

it('creates and removes a subscription to the displayed source and shows recoverable errors', async () => {
  let subscribed = false, failed = true;
  vi.mocked(api).mockImplementation(async (_url, options) => {
    if (options?.method === 'POST') { if (failed) { failed = false; throw new Error('구독 연결 실패'); } subscribed = true; return { id:'sub-1' }; }
    if (options?.method === 'DELETE') { subscribed = false; return undefined; }
    return { subscriptions: subscribed ? [{id:'sub-1'}] : [] };
  });
  await act(async () => root.render(React.createElement(SubscriptionButton, { type:'document',targetId:'source-1' })));
  await act(async () => button('자료 변경 구독').click()); expect(host.textContent).toContain('구독 연결 실패');
  await act(async () => button('자료 변경 구독').click()); expect(button('구독 해지')).toBeTruthy();
  const create = vi.mocked(api).mock.calls.find(([, options]) => options?.method === 'POST')!;
  expect(JSON.parse(String(create[1]?.body))).toEqual({target_type:'document',target_id:'source-1'});
  await act(async () => button('구독 해지').click()); expect(button('자료 변경 구독')).toBeTruthy();
  expect(vi.mocked(api).mock.calls.some(([url,options]) => url === '/api/v1/subscriptions/sub-1' && options?.method === 'DELETE')).toBe(true);
});

it('uses the unread count, shows a source name and keeps unsubscribe available for inaccessible sources', async () => {
  let read = false;
  vi.mocked(api).mockImplementation(async (url, options) => {
    if (options?.method === 'PATCH') { read = true; return {read_at:'2026-01-01'}; }
    if (options?.method === 'DELETE') return undefined;
    if (url === '/api/v1/subscriptions') return {subscriptions:[{id:'old-sub',title:'더 이상 접근할 수 없는 자료',available:false}]};
    return {total:1,unread:read ? 0 : 1,notifications:[{id:'notice-1',target_type:'document',target_id:'source-1',target_title:'장비 점검 기준',read_at:read ? '2026-01-01' : null,change_type:'document.version.created',created_at:'2026-01-01'}]};
  });
  await act(async () => root.render(React.createElement(NotificationCenter,{scopeKey:'user',view:'home'})));
  await act(async () => host.querySelector<HTMLButtonElement>('.notification-pill')!.click());
  expect(host.textContent).toContain('장비 점검 기준'); expect(host.textContent).not.toContain('source-1');
  await act(async () => button('읽음 처리').click());
  expect(host.querySelector('.notification-pill')!.getAttribute('aria-label')).toBe('알림 0개 열기');
  await act(async () => button('구독 관리').click()); expect(host.textContent).toContain('더 이상 접근할 수 없는 자료');
  await act(async () => button('구독 해지').click()); expect(host.textContent).toContain('구독한 자료가 없습니다');
});

const review = {id:'gap-1',type:'gap',revision:'v1',status:'open',title:'연구 질문',description:'원문 부족',created_at:'2026-01-01',documents:[]};
it('keeps the review explanation on a version conflict and sends the original revision', async () => {
  vi.mocked(api).mockImplementation(async (_url,options) => { if(options?.method === 'PATCH') throw new Error('검토 항목이 변경되었습니다.'); return {items:[review],can_review:false,cursor:null}; });
  const research = vi.fn();
  await act(async () => root.render(React.createElement(ReviewQueueView,{onResearch:research,onManage:vi.fn()})));
  expect(button('검토 결과 저장').disabled).toBe(true);
  await act(async () => button('다시 조사하기').click()); expect(research).toHaveBeenCalledWith('연구 질문');
  await field('검토 처리 상태','resolved'); await field('검토 판단 근거','새 원문과 답변을 대조했습니다.');
  await act(async () => host.querySelector('form')!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})));
  expect(host.textContent).toContain('검토 항목이 변경되었습니다.'); expect(host.querySelector('textarea')!.value).toBe('새 원문과 답변을 대조했습니다.');
  expect(JSON.parse(String(vi.mocked(api).mock.calls.find(([,options]) => options?.method === 'PATCH')![1]?.body))).toMatchObject({revision:'v1',status:'resolved',reason:'새 원문과 답변을 대조했습니다.'});
});

it('requires a current replacement before resolving stale knowledge and opens the exact editing target', async () => {
  let saved = false;
  vi.mocked(api).mockImplementation(async (url,options) => {
    if(options?.method === 'PATCH') { saved=true; return {}; }
    if(url === '/api/v1/pages') return {pages:[{id:'current-page',page_type:'wiki',title:'수정한 장비 지식'}]};
    return {items:saved ? [] : [{...review,id:'old-page',type:'stale'}],can_review:true,cursor:null};
  });
  const manage = vi.fn();
  await act(async () => root.render(React.createElement(ReviewQueueView,{onResearch:vi.fn(),onManage:manage})));
  await act(async () => button('지식 수정하기').click()); expect(manage).toHaveBeenCalledWith('old-page');
  await field('검토 처리 상태','resolved'); await field('검토 판단 근거','새 지식에서 최신 근거를 확인했습니다.');
  expect(button('검토 결과 저장').disabled).toBe(true);
  await field('검토 완료한 대체 지식','current-page');
  await act(async () => host.querySelector('form')!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})));
  expect(JSON.parse(String(vi.mocked(api).mock.calls.find(([,options]) => options?.method === 'PATCH')![1]?.body))).toMatchObject({replacement_id:'current-page',status:'resolved'});
  expect(host.textContent).toContain('검토 결과와 판단 근거를 기록했습니다.');
});
