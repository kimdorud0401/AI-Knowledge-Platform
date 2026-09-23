// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from './api';
import { OntologyPacksView } from './views/ontology-packs';

vi.mock('./api', async (original) => ({ ...await original<typeof import('./api')>(), api: vi.fn() }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root; let host: HTMLDivElement;
const packs = ['A', 'B'].map((id) => ({ id, name: `팩 ${id}`, description: '', collection_id: null, version: '0.0.0', status: 'active' }));
const details = { extensions: [], versions: [], current_version: '0.0.0', state: {} };
const button = (text: string) => [...host.querySelectorAll('button')].find((item) => item.textContent?.includes(text))!;
async function input(selector: string, value: string) {
  const element = host.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
  await act(async () => {
    const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
beforeEach(() => {
  vi.mocked(api).mockReset();
  vi.mocked(api).mockImplementation(async (path) => path === '/api/v1/ontology/packs'
    ? { packs } : path === '/api/v1/overview' ? { collections: [] } : details);
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

it('keeps unfinished ontology proposals with their original pack', async () => {
  await act(async () => root.render(React.createElement(OntologyPacksView)));
  await input('[aria-label="온톨로지 팩 변경 설명"]', 'A 전용 정의');
  await input('textarea', '["OnlyA"]');
  await act(async () => button('팩 B').click());
  expect(host.querySelector<HTMLInputElement>('[aria-label="온톨로지 팩 변경 설명"]')!.value).toBe('');
  expect(host.querySelector('textarea')!.value).toBe('[]');
  await act(async () => button('팩 A').click());
  expect(host.querySelector<HTMLInputElement>('[aria-label="온톨로지 팩 변경 설명"]')!.value).toBe('A 전용 정의');
  expect(host.querySelector('textarea')!.value).toBe('["OnlyA"]');
});

it('hides editable details after a failed pack switch and recovers on retry', async () => {
  await act(async () => root.render(React.createElement(OntologyPacksView)));
  vi.mocked(api).mockImplementation(async (path) => {
    if (path.includes('package_id=B')) throw new Error('팩 B 조회 실패');
    return path === '/api/v1/ontology/packs' ? { packs } : path === '/api/v1/overview' ? { collections: [] } : details;
  });
  await act(async () => button('팩 B').click());
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('팩 B 조회 실패');
  expect(host.querySelector('[aria-label="팩 이름 수정"]')).toBeNull();
  await act(async () => button('팩 A').click());
  expect(host.querySelector<HTMLInputElement>('[aria-label="팩 이름 수정"]')?.value).toBe('팩 A');
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it('distinguishes pending approval from applied changes and locks selection during submission', async () => {
  let complete!: (value: unknown) => void;
  const pending = new Promise((resolve) => { complete = resolve; });
  vi.mocked(api).mockImplementation(async (path, options) => {
    if (options?.method === 'POST') return pending;
    return path === '/api/v1/ontology/packs' ? { packs } : path === '/api/v1/overview' ? { collections: [] } : details;
  });
  await act(async () => root.render(React.createElement(OntologyPacksView)));
  await input('[aria-label="온톨로지 팩 변경 설명"]', '승인이 필요한 변경');
  await input('textarea', '["Customer"]');
  await act(async () => button('팩 변경 적용').click());
  expect(button('팩 B').disabled).toBe(true);
  await act(async () => complete({ extension: { status: 'pending_review' }, approval_id: 'approval-1' }));
  expect(host.textContent).toContain('변경이 승인 대기 상태입니다');
  expect(host.textContent).not.toContain('변경을 팩에 적용하고 새 버전을 기록했습니다');
});

it('disables changes for archived packs and explains how to restore editing', async () => {
  vi.mocked(api).mockImplementation(async (path) => path === '/api/v1/ontology/packs'
    ? { packs: [{ ...packs[0], status: 'archived' }] } : path === '/api/v1/overview' ? { collections: [] } : details);
  await act(async () => root.render(React.createElement(OntologyPacksView)));
  await input('[aria-label="온톨로지 팩 변경 설명"]', '보관 팩 수정');
  await input('textarea', '["Customer"]');
  expect(button('팩 변경 적용').disabled).toBe(true);
  expect(host.textContent).toContain('팩 설정에서 상태를 먼저 바꾸세요');
});
