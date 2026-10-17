// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { api } from './api';
import { OntologyGraphView, ontologyConnections } from './views/ontology-graph';
import type { Vocabulary } from './ontology-editor-model';
import { downloadGraphify } from './components/graphify-panel';
import type { GraphifyVisualization } from '../shared/ontology-graph';

vi.mock('./api', () => ({ api: vi.fn() }));
vi.mock('./views/knowledge-pack-graph', () => ({ KnowledgePackGraphView: () => null }));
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
const render = async () => {
  await act(async () => root.render(React.createElement(OntologyGraphView)));
  await act(async () => [...host.querySelectorAll('button')].find(button => button.textContent === '팩 내부 구조')!.click());
};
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

it('draws Graphify on demand in an isolated iframe and retains a basic accessible view', async () => {
  vi.mocked(api).mockImplementation(async path => path.includes('/packs') ? { packs: [{ id: 'A', name: '자료 A', version: '1' }] }
    : path.includes('/graphify?') ? { html: '<!DOCTYPE html><p>Graphify test</p>', version: '0.9.92', unlinked_relations: 2, graph: { nodes: [{ id: 'Topic' }], links: [] } } : vocabulary);
  await render();
  expect(host.querySelector('iframe')).toBeNull();
  const toggle = () => [...host.querySelectorAll('button')].find(button => button.textContent === 'Graphify로 그래프 그리기' || button.textContent === '기본 구조도로 돌아가기')!;
  await act(async () => toggle().click());
  const frame = host.querySelector('iframe')!;
  expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
  expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');
  expect(frame.getAttribute('title')).toContain('자료 A');
  expect(host.textContent).toContain('관계 정의 2개는 연결선에서 제외');
  expect(host.textContent).toContain('Graphify JSON 저장');
  expect(host.querySelector('[aria-label="선택한 종류 상세"]')).toBeNull();
  await act(async () => toggle().click());
  expect(host.querySelector('iframe')).toBeNull();
  expect(detail()).not.toBeNull();
});
it('discards a pending Graphify render after switching to an inaccessible pack', async () => {
  let finish!: (value: unknown) => void;
  vi.mocked(api).mockImplementation(path => path.includes('/packs') ? Promise.resolve({ packs: [{ id: 'A', name: 'A', version: '1' }, { id: 'B', name: 'B', version: '1' }] })
    : path.includes('/graphify?') ? new Promise(resolve => { finish = resolve; })
      : path.endsWith('=B') ? Promise.reject(new Error('접근 권한 없음')) : Promise.resolve(vocabulary));
  await render();
  await act(async () => [...host.querySelectorAll('button')].find(button => button.textContent === 'Graphify로 그래프 그리기')!.click());
  const select = host.querySelector('select')!;
  await act(async () => { select.value = 'B'; select.dispatchEvent(new Event('change', { bubbles: true })); });
  await act(async () => finish({ html: '<!DOCTYPE html><p>hidden pack</p>', graph: { nodes: [], links: [] } }));
  expect(host.querySelector('iframe')).toBeNull();
  expect(host.textContent).toContain('접근 권한 없음');
});

it('downloads the rendered HTML or graph JSON and releases the object URL', () => {
  vi.useFakeTimers();
  const create = vi.fn(() => 'blob:graphify-test'), revoke = vi.fn();
  vi.stubGlobal('URL', { createObjectURL: create, revokeObjectURL: revoke });
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    expect(this.download).toMatch(/^ontology-graph\.(html|json)$/);
    expect(this.href).toBe('blob:graphify-test');
  });
  try {
    const value = { html: '<!DOCTYPE html><p>safe export</p>', graph: { nodes: [], links: [] } } as unknown as GraphifyVisualization;
    downloadGraphify(value, 'html'); downloadGraphify(value, 'json');
    expect(create.mock.calls.map(call => (call as unknown as [Blob])[0].type)).toEqual(['text/html;charset=utf-8', 'application/json;charset=utf-8']);
    expect(click).toHaveBeenCalledTimes(2);
    vi.runAllTimers(); expect(revoke).toHaveBeenCalledTimes(2);
  } finally { click.mockRestore(); vi.unstubAllGlobals(); vi.useRealTimers(); }
});
