// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from './api';
import { DocumentPacksView } from './views/document-packs';
vi.mock('./api', async (original) => ({ ...await original<typeof import('./api')>(), api: vi.fn() }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let host: HTMLDivElement; let root: Root;
const input = { format: 'document-pack@1', name: 'Test pack', mode: 'import', collection_id: 'c1', security_label: 'internal', documents: [
  { key: 'a', title: 'First', markdown: '# First\nContent A' }, { key: 'b', title: 'Second', markdown: '# Second\nContent B' },
] };
const pack = { id: 'p1', name: 'Test pack', status: 'draft', completed: 0, failed: 0, total: 1, items: [{ key: 'a', title: 'First', status: 'pending' }] };
beforeEach(() => {
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  vi.mocked(api).mockReset();
  vi.mocked(api).mockImplementation(async (path, options) => {
    if (path.endsWith('/preview')) return { manifest: JSON.parse(String(options?.body)) };
    if (path.endsWith('/start')) throw new Error('Start connection failed');
    if (options?.method === 'POST') return pack;
    return { engine: 'builtin', packs: [] };
  });
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
async function click(text: string) {
  const button = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)!;
  expect(button).toBeDefined(); await act(async () => button.click());
}
async function type(label: string, value: string) {
  await act(async () => {
    const node = host.querySelector(`[aria-label="${label}"]`)!;
    const proto = node.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(node, value);
    node.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function mount() {
  await act(async () => root.render(React.createElement(DocumentPacksView, { collections: [{ id: 'c1', name: 'Collection' }], categories: [], onChanged: vi.fn() })));
}
it('submits selected documents only and preserves a saved pack when starting fails', async () => {
  await mount();
  expect(host.textContent).toContain('내장 근거 추출기');
  await click('JSON 팩 가져오기');
  await type('문서 팩 JSON', JSON.stringify(input));
  await click('목록 미리보기');
  await act(async () => (host.querySelectorAll('input[type=checkbox]')[1] as HTMLInputElement).click());
  await click('1개 초안 등록 시작');
  const create = vi.mocked(api).mock.calls.find(([path, options]) => path === '/api/v1/document-packs' && options?.method === 'POST')!;
  expect(JSON.parse(String(create[1]?.body)).documents.map((d: any) => d.key)).toEqual(['a']);
  expect(host.textContent).toContain('Start connection failed');
  expect(host.textContent).toContain('미완료 항목 계속 처리');
  await click('미완료 항목 계속 처리');
  expect(vi.mocked(api).mock.calls.filter(([path, options]) => path === '/api/v1/document-packs' && options?.method === 'POST')).toHaveLength(1);
});
it('invalidates preview when source input changes, preventing stale bulk insertion', async () => {
  await mount(); await click('JSON 팩 가져오기'); await type('문서 팩 JSON', JSON.stringify(input)); await click('목록 미리보기');
  expect(host.querySelector('[aria-label="문서 팩 미리보기"]')).not.toBeNull();
  await type('문서 팩 JSON', JSON.stringify({ ...input, name: 'Changed pack' }));
  expect(host.querySelector('[aria-label="문서 팩 미리보기"]')).toBeNull();
});
it('shows an automatically assembled pack and gives source access without a draft page', async () => {
  const automatic = { ...pack, automatic: true, status: 'completed', completed: 1,
    items: [{ key: 'doc1', title: 'Uploaded guide', status: 'completed', document_id: 'doc1', evidence_ids: ['ev1'] }] };
  vi.mocked(api).mockImplementation(async (path) => path.endsWith('/p1') ? automatic : { engine: 'builtin', packs: [automatic] });
  await mount();
  const entry = [...host.querySelectorAll('.pack-history button')][0] as HTMLButtonElement;
  expect(entry.textContent).toContain('자동 구성');
  await act(async () => entry.click());
  expect(host.textContent).toContain('원문 보기');
  expect(host.textContent).not.toContain('미완료 항목 계속 처리');
});
