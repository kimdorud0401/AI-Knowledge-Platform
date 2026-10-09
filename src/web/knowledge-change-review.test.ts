// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api, ApiError } from './api';
import { ReviewQueueView } from './views/review-queue';

vi.mock('./api', async original => ({...await original<typeof import('./api')>(), api: vi.fn()}));
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
let root: Root, host: HTMLDivElement;
beforeEach(() => { vi.mocked(api).mockReset(); host = document.createElement('div'); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); });
const button = (label: string) => [...host.querySelectorAll('button')].find(node => node.textContent?.trim() === label)!;
const render = () => act(async () => root.render(React.createElement(ReviewQueueView, {onResearch: vi.fn(), onManage: vi.fn()})));
const change = {id: 'held-1', status: 'held', target_type: 'wiki', proposal: {title: '장비 점검 기준', claims: [{id: 'c1', text: '점검은 7일마다 한다.', evidence: [
  {evidence_id: 'evidence-1', document_version: 1, content_hash: 'abc', quote: '점검은 7일마다 한다.'},
]}]}, verification: {claims: [{claim_id: 'c1', supported: false, reasons: ['UNRESOLVED_SOURCE_CONFLICT'], conflict_comparisons: [
  {state: 'current', title: '다른 적용 조건', document_version: 2, current_version: 2, content_hash: 'def', text: '특수 조건에서는 매일 점검한다.'}, {state: 'unavailable'},
]}]}};
const initial = {id: 'held-1', type: 'change', revision: 'rev-original', status: 'open', title: '장비 점검 기준', description: '원문과 검증 사유 확인', created_at: '2026-10-09', documents: [], change, recheck: null, can_recheck: true};
const queued = {...initial, revision: 'rev-queued', status: 'triaged', can_recheck: false, recheck: {task_id: 'task-1', status: 'queued', created_at: '2026-10-09', can_cancel: true}};
const applied = {...initial, revision: 'rev-applied', status: 'resolved', can_recheck: false, automatically_resolved: true,
  recheck: {task_id: 'task-1', status: 'succeeded', created_at: '2026-10-09', can_cancel: false, applied_and_current: true,
    result: {...change, id: 'verified-1', status: 'applied', verification: {claims: [{claim_id: 'c1', supported: true, reasons: []}]}}}};
async function field(label: string, value: string) {
  const node = host.querySelector<HTMLTextAreaElement | HTMLSelectElement>(`[aria-label="${label}"]`)!;
  await act(async () => { const prototype = node instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLTextAreaElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(node, value); node.dispatchEvent(new Event(node instanceof HTMLSelectElement ? 'change' : 'input', {bubbles: true})); });
}

it('shows the proposal alongside accessible conflicts and closes review without requesting publication', async () => {
  vi.mocked(api).mockImplementation(async (url, options) => {
    if (url === '/api/v1/pages') return {pages: []};
    if (options?.method === 'PATCH') return {...initial, status: 'resolved'};
    return {items: [initial], can_review: true, cursor: null};
  });
  await render();
  expect(host.textContent).toContain('특수 조건에서는 매일 점검한다.');
  expect(host.textContent).toContain('현재 권한 또는 보존 상태로 확인할 수 없는 자료');
  expect(host.textContent).toContain('보류된 변경을 게시하거나 사실 검증 결과를 바꾸지 않습니다.');
  await field('검토 처리 상태', 'resolved'); await field('검토 판단 근거', '원문의 적용 조건이 달라 보류 상태로 검토를 종료합니다.');
  await act(async () => host.querySelector('form')!.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true})));
  const writes = vi.mocked(api).mock.calls.filter(([, options]) => options?.method);
  expect(writes).toHaveLength(1);
  expect(writes[0][0]).toBe('/api/v1/review-queue/change/held-1');
  expect(JSON.parse(String(writes[0][1]?.body))).toEqual({revision: 'rev-original', status: 'resolved', reason: '원문의 적용 조건이 달라 보류 상태로 검토를 종료합니다.'});
});

it('replays an uncertain submission with the same key and polls the durable task to automatic application', async () => {
  vi.useFakeTimers(); let submits = 0;
  vi.mocked(api).mockImplementation(async (url, options) => {
    if (options?.method === 'POST') { if (++submits === 1) throw new Error('응답 연결이 끊어졌습니다.'); return {task_id: 'task-1', item: queued}; }
    if (url === '/api/v1/review-queue/change/held-1') return applied;
    if (url === '/api/v1/pages') return {pages: []};
    return {items: [initial], can_review: true, cursor: null};
  });
  await render(); await act(async () => button('같은 제안 다시 검증').click());
  expect(host.textContent).toContain('접수 여부를 확인하지 못했습니다.');
  await act(async () => button('재검증 요청 다시 확인').click());
  const writes = vi.mocked(api).mock.calls.filter(([, options]) => options?.method === 'POST');
  expect(writes).toHaveLength(2);
  expect(writes[0][1]?.body).toBe(writes[1][1]?.body);
  expect(JSON.parse(String(writes[0][1]?.body))).toEqual({revision: 'rev-original', request_key: expect.any(String)});
  expect(host.querySelector<HTMLSelectElement>('[aria-label="검토 처리 상태"]')?.disabled).toBe(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  expect(host.textContent).toContain('재검증을 통과해 지식을 자동 반영하고 이 검토 건을 마무리했습니다.');
  expect(button('같은 제안 다시 검증')).toBeUndefined();
  expect(host.querySelector<HTMLSelectElement>('[aria-label="검토 처리 상태"]')?.disabled).toBe(false);
  expect(host.querySelectorAll('.review-card')).toHaveLength(1);
});

it('removes previous evidence when current access is revoked while polling', async () => {
  vi.useFakeTimers();
  vi.mocked(api).mockImplementation(async url => {
    if (url === '/api/v1/review-queue/change/held-1') throw new ApiError('검토 항목을 찾을 수 없습니다.', 404, 'RESOURCE_NOT_FOUND');
    if (url === '/api/v1/pages') return {pages: []};
    return {items: [queued], can_review: true, cursor: null};
  });
  await render(); expect(host.textContent).toContain('점검은 7일마다 한다.');
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  expect(host.textContent).toContain('현재 권한 또는 보존 상태로 이 변경을 확인할 수 없습니다.');
  expect(host.textContent).not.toContain('점검은 7일마다 한다.');
  expect(host.textContent).not.toContain('특수 조건에서는 매일 점검한다.');
  expect(host.querySelector('form')).toBeNull();
});

it('cancels a pending task and keeps the held review available for another verified attempt', async () => {
  vi.mocked(api).mockImplementation(async (url, options) => {
    if (options?.method === 'POST') return {status: 'cancelled'};
    if (url === '/api/v1/review-queue/change/held-1') return {...initial, recheck: {...queued.recheck, status: 'cancelled', can_cancel: false}};
    if (url === '/api/v1/pages') return {pages: []};
    return {items: [queued], can_review: true, cursor: null};
  });
  await render(); await act(async () => button('재검증 취소').click());
  expect(vi.mocked(api).mock.calls.find(([, options]) => options?.method === 'POST')?.[0]).toBe('/api/v1/tasks/task-1/cancel');
  expect(host.textContent).toContain('취소됨'); expect(button('같은 제안 다시 검증')).toBeTruthy();
  expect(button('재검증 취소')).toBeUndefined();
});
