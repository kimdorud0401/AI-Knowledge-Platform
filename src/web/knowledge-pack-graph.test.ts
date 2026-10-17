// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { KnowledgePackGraph } from '../shared/knowledge-pack-graph';
import { api } from './api';
import { OntologyGraphView } from './views/ontology-graph';

vi.mock('./api', () => ({ api: vi.fn() }));
vi.mock('./resource-drawer', () => ({ ResourceDrawer: ({ target }: { target: { id: string } }) => React.createElement('div', { 'data-source': target.id }) }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const graph: KnowledgePackGraph = {
  packs: [
    { id: 'A', name: '철학', description: '철학과 사상', version: '1', collection_id: 'ca', document_count: 2 },
    { id: 'B', name: '역사', description: '문명과 사건', version: '2', collection_id: 'cb', document_count: 3 },
    { id: 'C', name: '독립 팩', description: '아직 연결 없는 자료', version: '1', collection_id: 'cc', document_count: 1 },
  ],
  connections: [
    { id: 'ref', source: 'A', target: 'B', type: 'document_reference', count: 8, examples: [{ label: '인용 자료', source_document_id: 'a', source_document_title: '철학 문서', target_document_id: 'b', target_document_title: '역사 문서' }] },
    { id: 'shared', source: 'A', target: 'B', type: 'shared_concept', count: 2, examples: [{ label: '<script>공통 개념</script>', source_document_id: 'a', source_document_title: '철학 문서', target_document_id: 'b', target_document_title: '역사 문서' }] },
  ],
};
const visualization = { html: '<!DOCTYPE html><p>Pack atlas</p>', version: '0.9.92', unlinked_relations: 0, graph: { nodes: graph.packs.map(pack => ({ id: pack.id })), links: graph.connections } };
let host: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.mocked(api).mockReset().mockImplementation(async path => path === '/api/v1/ontology/pack-graph' ? graph
    : path === '/api/v1/ontology/pack-graph/graphify' ? visualization
      : path.includes('/packs?') ? { packs: graph.packs } : { classes: ['Topic'], relation_types: [] });
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
const render = () => act(async () => root.render(React.createElement(OntologyGraphView)));
const button = (text: string) => [...host.querySelectorAll('button')].find(item => item.textContent === text)!;
const detail = () => host.querySelector('[aria-label="선택한 지식팩 연결"]')!;
const input = async (value: string) => act(async () => {
  const field = host.querySelector<HTMLInputElement>('[aria-label="지식팩 목록 검색"]')!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
  field.dispatchEvent(new Event('input', { bubbles: true }));
});

it('opens the full graph by default with isolated packs and an isolated Graphify iframe', async () => {
  await render();
  expect(button('전체 지식팩').getAttribute('aria-pressed')).toBe('true');
  const frame = host.querySelector('iframe')!;
  expect(frame.title).toBe('전체 지식팩 연결 Graphify 관계 지도');
  expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
  expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');
  expect(host.querySelector('[aria-label="독립 팩 지식팩 선택"]')?.textContent).toContain('연결 없음');
  expect(detail().textContent).toContain('8건 문서 참조');
  expect(detail().textContent).toContain('2개 개념명');
  expect(detail().textContent).toContain('<script>공통 개념</script>');
  expect(detail().querySelector('script')).toBeNull();
  expect(api).toHaveBeenCalledTimes(2);
  expect(vi.mocked(api).mock.calls.some(([path]) => path.includes('package_id='))).toBe(false);
});

it('offers focusable native pack controls, keeps isolated packs visible, and opens document evidence', async () => {
  await render();
  const isolated = host.querySelector<HTMLButtonElement>('[aria-label="독립 팩 지식팩 선택"]')!;
  expect(isolated.tagName).toBe('BUTTON'); expect(isolated.tabIndex).toBe(0);
  isolated.focus(); expect(document.activeElement).toBe(isolated);
  await act(async () => isolated.click());
  expect(isolated.getAttribute('aria-pressed')).toBe('true');
  expect(detail().textContent).toContain('공통 개념명이 아직 없습니다');
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="철학 지식팩 선택"]')!.click());
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="대상 문서 열기: 역사 문서"]')!.click());
  expect(host.querySelector('[data-source="b"]')).not.toBeNull();
});

it('filters the accessible relationship list and searches packs without hiding the whole graph', async () => {
  await render();
  const type = host.querySelector<HTMLSelectElement>('[aria-label="목록의 관계 종류"]')!;
  await act(async () => { type.value = 'shared_concept'; type.dispatchEvent(new Event('change', { bubbles: true })); });
  expect(detail().textContent).not.toContain('8건 문서 참조');
  expect(detail().querySelector('[aria-label="양방향 연결"]')?.textContent).toBe('↔');
  expect(host.querySelectorAll('.knowledge-pack-directory li')).toHaveLength(3);
  await input('문명');
  expect(host.querySelectorAll('.knowledge-pack-directory li')).toHaveLength(1);
  expect(detail().querySelector('h2')?.textContent).toBe('역사');
  await input('찾을수없는지식팩');
  expect(host.textContent).toContain('검색 결과가 없습니다');
  expect(detail()).toBeNull();
  expect(host.querySelector('iframe')).not.toBeNull();
});

it('navigates from a pack to its internal structure and can return to the full atlas', async () => {
  await render();
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="역사 지식팩 선택"]')!.click());
  await act(async () => button('이 팩 내부 구조 보기 →').click());
  expect(button('팩 내부 구조').getAttribute('aria-pressed')).toBe('true');
  expect(host.querySelector<HTMLSelectElement>('[aria-label="시각화할 자료팩"]')?.value).toBe('B');
  expect(api).toHaveBeenCalledWith('/api/v1/ontology?package_id=B', expect.objectContaining({ signal: expect.any(AbortSignal) }));
  await act(async () => button('전체 지식팩').click());
  expect(host.querySelector('iframe')).not.toBeNull();
});

it('hides the graph and all prior pack names after a reload fails', async () => {
  await render();
  vi.mocked(api).mockRejectedValue(new Error('접근 권한이 변경되었습니다'));
  await act(async () => host.querySelector<HTMLButtonElement>('.knowledge-pack-ledger-heading button')!.click());
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('접근 권한이 변경되었습니다');
  expect(host.textContent).not.toContain('철학');
  expect(host.querySelector('iframe')).toBeNull();
});

it('keeps the accessible pack connections usable when Graphify is unavailable', async () => {
  vi.mocked(api).mockImplementation(path => path.endsWith('/graphify') ? Promise.reject(new Error('그래프 렌더러를 사용할 수 없습니다')) : Promise.resolve(graph));
  await render();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('그래프 렌더러를 사용할 수 없습니다');
  expect(detail().textContent).toContain('8건 문서 참조');
  expect(host.querySelectorAll('.knowledge-pack-directory li')).toHaveLength(3);
  expect(host.querySelector('iframe')).toBeNull();
});

it('aborts stale atlas requests on switching views and avoids drawing an empty atlas', async () => {
  let resolve!: (value: KnowledgePackGraph) => void;
  let signal!: AbortSignal;
  vi.mocked(api).mockImplementation((path, options) => path === '/api/v1/ontology/pack-graph' ? new Promise(done => { resolve = done; signal = options!.signal!; }) : Promise.resolve({ packs: [] }));
  await render();
  await act(async () => button('팩 내부 구조').click());
  expect(signal.aborted).toBe(true);
  await act(async () => resolve(graph));
  expect(host.textContent).not.toContain('철학');
  vi.mocked(api).mockResolvedValue({ packs: [], connections: [] });
  await act(async () => button('전체 지식팩').click());
  expect(host.textContent).toContain('표시할 지식팩이 없습니다');
  expect(vi.mocked(api).mock.calls.some(([path]) => path.includes('/graphify') || path.includes('package_id='))).toBe(false);
});
