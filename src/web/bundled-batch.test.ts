// @vitest-environment jsdom
import React, {act} from 'react';
import {createRoot, type Root} from 'react-dom/client';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {api} from './api';
import {BundledBatch} from './views/bundled-batch';
vi.mock('./api', async original => ({...await original<typeof import('./api')>(), api: vi.fn()}));
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
let host: HTMLDivElement, root: Root;
beforeEach(() => {vi.mocked(api).mockReset(); host = document.createElement('div'); document.body.append(host); root = createRoot(host);});
afterEach(async () => {await act(async () => root.unmount()); host.remove();});
const pendingItem = {entry_key: 'new', title: '새 연구 자료', action: 'install_source', revision: 'b'.repeat(64), status: 'pending'};
const preview = {action: 'install_missing', include_customized: false, revision: 'a'.repeat(64), items: [pendingItem, {entry_key: 'edited', title: '개인 메모', action: null, status: 'skipped', skip_reason: '사용자 수정 보존'}]};
const batch = {id: 'batch-1', created_at: '2026-10-09T00:00:00Z', action: 'install_missing', status: 'pending', counts: {pending: 1, applied: 0, failed: 0, skipped: 1}, items: preview.items};
const completed = {...batch, status: 'completed', counts: {...batch.counts, pending: 0, applied: 1}, items: [{...pendingItem, status: 'applied'}, preview.items[1]]};
const button = (text: string) => [...host.querySelectorAll('button')].find(node => node.textContent?.trim() === text)!;
async function reason(value: string) {const node = host.querySelector<HTMLTextAreaElement>('[aria-label="팩 일괄 판단 근거"]')!; await act(async () => {Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(node, value); node.dispatchEvent(new Event('input', {bubbles: true}));});}

it('requires review of the actual preview and reuses the same request after a lost create response', async () => {
  const creates: RequestInit[] = [], changed = vi.fn();
  vi.mocked(api).mockImplementation(async (url, options) => {
    if (url.endsWith('/preview')) return preview;
    if (url.endsWith('/run')) return completed;
    if (options?.method === 'POST') {creates.push(options); if (creates.length === 1) throw new Error('응답이 유실됐습니다.'); return batch;}
    return {batches: []};
  });
  await act(async () => root.render(React.createElement(BundledBatch, {packKey: 'reference', onChanged: changed})));
  await act(async () => button('처리 대상 미리보기').click());
  expect(host.textContent).toContain('처리 대상 1개 · 유지 1개'); expect(host.textContent).toContain('사용자 수정 보존');
  expect(button('확인한 항목 처리').disabled).toBe(true); await reason('표시한 원문과 유지 항목을 확인했습니다.');
  expect(button('확인한 항목 처리').disabled).toBe(true);
  await act(async () => host.querySelector<HTMLInputElement>('[aria-label="표시한 처리 대상과 유지 항목을 확인했습니다"]')!.click());
  await act(async () => button('확인한 항목 처리').click()); expect(host.textContent).toContain('응답이 유실됐습니다.');
  await act(async () => button('확인한 항목 처리').click());
  expect(creates).toHaveLength(2); expect(creates[0].body).toBe(creates[1].body); expect(creates[0].headers).toEqual(creates[1].headers);
  expect(JSON.parse(String(creates[0].body))).toMatchObject({revision: preview.revision, include_customized: false});
  expect(host.textContent).toContain('반영 1 · 실패 0 · 유지 1 · 남음 0'); expect(changed).toHaveBeenCalledOnce();
});

it('loads durable progress before resuming and stops between chunks when requested', async () => {
  let finish!: (value: unknown) => void;
  const changed = vi.fn(), calls: string[] = [];
  const remaining = {...batch, counts: {...batch.counts, pending: 2}};
  vi.mocked(api).mockImplementation(async (url, options) => {
    calls.push(`${options?.method || 'GET'} ${url}`);
    if (url.endsWith('/run')) return new Promise(resolve => {finish = resolve;});
    if (url.endsWith('/batch-1')) return remaining;
    return {batches: [batch]};
  });
  await act(async () => root.render(React.createElement(BundledBatch, {packKey: 'reference', onChanged: changed})));
  await act(async () => host.querySelector<HTMLButtonElement>('.bundled-batch-history button')!.click());
  await act(async () => button('남은 항목 이어서 처리').click());
  await act(async () => button('현재 처리 구간 후 멈추기').click());
  await act(async () => finish({...batch, counts: {...batch.counts, applied: 1}}));
  expect(calls.filter(call => call.endsWith('/run'))).toHaveLength(1);
  expect(calls.filter(call => call === 'GET /api/v1/bundled-packs/reference/batches/batch-1')).toHaveLength(2);
  expect(button('남은 항목 이어서 처리').disabled).toBe(false); expect(changed).toHaveBeenCalledOnce();
});

it('invalidates a preview when the requested action or inclusion of customized documents changes', async () => {
  vi.mocked(api).mockImplementation(async url => url.endsWith('/preview') ? preview : {batches: []});
  await act(async () => root.render(React.createElement(BundledBatch, {packKey: 'reference', onChanged: vi.fn()})));
  await act(async () => button('처리 대상 미리보기').click());
  const select = host.querySelector<HTMLSelectElement>('[aria-label="팩 일괄 처리 방법"]')!;
  await act(async () => {select.value = 'delete_sources'; select.dispatchEvent(new Event('change', {bubbles: true}));});
  expect(host.querySelector('[aria-label="팩 일괄 처리 미리보기"]')).toBe(null);
  await act(async () => button('처리 대상 미리보기').click());
  await act(async () => host.querySelector<HTMLInputElement>('[aria-label="사용자가 수정한 원문도 삭제 대상에 포함"]')!.click());
  expect(host.querySelector('[aria-label="팩 일괄 처리 미리보기"]')).toBe(null);
  expect(vi.mocked(api).mock.calls.filter(([url, options]) => options?.method && !url.endsWith('/preview'))).toEqual([]);
});
