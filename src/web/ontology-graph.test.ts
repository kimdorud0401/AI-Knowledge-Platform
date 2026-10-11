// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { api } from './api';
import { OntologyGraphView, ontologyConnections } from './views/ontology-graph';
import type { Vocabulary } from './ontology-editor-model';

vi.mock('./api', () => ({ api: vi.fn() }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const vocabulary: Vocabulary = { classes: [{ name: 'Topic', label: '주제' }, { name: 'Document', label: '문서' }],
  relation_types: [{ name: 'CITES', label: '인용', domain: ['Topic', 'Topic'], range: 'Document' }, 'UNBOUND', { name: 'LOOP', domain: 'Topic', range: 'Topic' }, { name: 'MISSING', domain: 'Topic', range: 'Hidden' }],
  properties: [{ name: 'title', label: '제목', domain: 'Document', value_type: 'string' }, { name: 'summary', label: '공통 설명' }] };
let host: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.mocked(api).mockReset().mockImplementation(async path => path.includes('/packs') ? { packs: [{ id: 'A', name: '자료 A', version: '1' }, { id: 'B', name: '자료 B', version: '1' }] } : vocabulary);
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
const render = () => act(async () => root.render(React.createElement(OntologyGraphView)));
const detail = () => host.querySelector('[aria-label="선택한 종류 상세"]')!;

it('creates only defined directed endpoints, deduplicates domains and keeps self relations', () => {
  expect(ontologyConnections(vocabulary).map(({ source, target }) => [source, target])).toEqual([['Topic', 'Document'], ['Topic', 'Topic']]);
});
it('selects nodes by keyboard, shows applicable properties, and links to real entities', async () => {
  await render();
  expect(detail().textContent).not.toContain('제목');
  expect(detail().textContent).toContain('공통 설명');
  await act(async () => host.querySelector('[aria-label="문서 종류 선택"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  expect(detail().textContent).toContain('제목');
  expect(detail().textContent).toContain('Topic → Document');
  expect(host.querySelector('a')?.getAttribute('href')).toBe('#/graph');
  expect(host.querySelectorAll('svg [role="button"]')).toHaveLength(2);
});
it('filters nodes without creating dangling connections and explains empty results', async () => {
  await render();
  const field = host.querySelector('input')!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, '없는종류'); field.dispatchEvent(new Event('input', { bubbles: true })); });
  expect(host.textContent).toContain('검색 결과가 없습니다');
  expect(host.querySelector('svg[aria-label="종류와 관계 방향 그래프"]')).toBeNull();
});
it('discards late responses after switching packs and hides previous data on access failure', async () => {
  let resolveA!: (data: Vocabulary) => void;
  vi.mocked(api).mockImplementation(path => path.includes('/packs') ? Promise.resolve({ packs: [{ id: 'A', name: 'A', version: '1' }, { id: 'B', name: 'B', version: '1' }] })
    : path.endsWith('=A') ? new Promise(resolve => { resolveA = resolve; }) : Promise.reject(new Error('접근 권한 없음')));
  await render();
  const select = host.querySelector('select')!;
  await act(async () => { select.value = 'B'; select.dispatchEvent(new Event('change', { bubbles: true })); });
  await act(async () => resolveA(vocabulary));
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('접근 권한 없음');
  expect(host.querySelector('[aria-label="선택한 종류 상세"]')).toBeNull();
});
it('shows an empty catalog without requesting a vocabulary', async () => {
  vi.mocked(api).mockResolvedValue({ packs: [] }); await render();
  expect(host.textContent).toContain('표시할 온톨로지가 없습니다'); expect(api).toHaveBeenCalledTimes(1);
});
