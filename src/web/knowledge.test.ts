// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from './api';
import { KnowledgeView } from './views/knowledge';
import { GraphView } from './views/graph';

vi.mock('./api', async (original) => ({ ...await original<typeof import('./api')>(), api: vi.fn() }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.mocked(api).mockReset();
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
  HTMLElement.prototype.scrollIntoView = vi.fn();
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

it('shows a failed load and allows retry to an explicit empty state', async () => {
  vi.mocked(api).mockRejectedValue(new Error('연결 실패'));
  await act(async () => root.render(React.createElement(KnowledgeView)));
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('연결 실패');
  expect(host.querySelector('[role="status"]')).toBeNull();
  vi.mocked(api).mockImplementation(async (url) => url === '/api/v1/pages' ? { pages: [] } : { entities: [] });
  await act(async () => host.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.textContent).toContain('표시할 지식이 없습니다');
});

it('renders structured Wiki sections and opens the original evidence fragment', async () => {
  vi.mocked(api).mockImplementation(async (url) => {
    if (url === '/api/v1/pages') return { pages: [{ id: 'wiki1', page_type: 'wiki', title: '보존 규정',
      evidence_ids: ['ev1'], body: { sections: [{ heading: '보존 기간', text: '3년간 보존' }, '예외 규정'] } }] };
    if (url === '/api/v1/entities') return { entities: [] };
    if (url === '/api/v1/evidence/ev1') return { document_id: 'doc1', fragment_id: 'frg1', document_title: '원본 규정' };
    return { title: '원본 규정', fragments: [{ id: 'frg1', heading: '조항', content: '원문 내용', location: '1' }] };
  });
  await act(async () => root.render(React.createElement(KnowledgeView)));
  await act(async () => host.querySelector<HTMLButtonElement>('.knowledge-card')!.click());
  expect(host.textContent).toContain('3년간 보존');
  await act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent === '원문 근거 1 열기')!.click());
  expect(host.querySelector('dialog[open]')?.textContent).toContain('원문 내용');
  expect(host.querySelector('.resource-fragment-selected')).not.toBeNull();
});

it('selects an accessible graph root instead of a fixed demo project and reports truncation', async () => {
  vi.mocked(api).mockImplementation(async (url) => {
    if (url === '/api/v1/entities') return { entities: [{ id: 'own-project', type: 'Project', name: '내 프로젝트' }] };
    return { nodes: [{ id: 'own-project', type: 'Project', label: '내 프로젝트', securityLabel: 'internal' }], edges: [], truncated: true };
  });
  await act(async () => root.render(React.createElement(GraphView)));
  expect(host.querySelector('select')?.value).toBe('own-project');
  expect(vi.mocked(api).mock.calls.some(([url]) => String(url).includes('root=own-project'))).toBe(true);
  expect(vi.mocked(api).mock.calls.some(([url]) => String(url).includes('prj_atlas'))).toBe(false);
  expect(host.textContent).toContain('일부 연결만 표시');
});

it('shows an empty graph state when the user has no accessible entities', async () => {
  vi.mocked(api).mockImplementation(async (url) => url === '/api/v1/entities' ? { entities: [] } : { nodes: [], edges: [], truncated: false });
  await act(async () => root.render(React.createElement(GraphView)));
  expect(host.textContent).toContain('표시할 연결 지식이 없습니다');
});

it('distinguishes unresolved mentions from concepts in graph choices, nodes and details',async()=>{
 const nodes=[{id:'mention',type:'System',label:'Server A',identityKind:'unresolved',securityLabel:'internal'},
  {id:'concept',type:'System',label:'Server',identityKind:'concept',securityLabel:'internal'}];
 vi.mocked(api).mockImplementation(async url=>url==='/api/v1/entities' ? {entities:nodes.map(n=>({...n,name:n.label,identity_kind:n.identityKind}))}
  : url.startsWith('/api/v1/impact/') ? {impacted:[],edges:[]} : {nodes,edges:[]});
 await act(async()=>root.render(React.createElement(GraphView)));
 expect(host.querySelector('select')?.textContent).toContain('식별 미확정');
 expect(host.querySelector('svg[role="group"]')?.textContent).toContain('개념');
 await act(async()=>host.querySelector<SVGGElement>('g[role="button"]')!.dispatchEvent(new MouseEvent('click',{bubbles:true})));
 expect(host.querySelector('.graph-inspector')?.textContent).toContain('대상 구분: 식별 미확정');
});

it('renders sourced Markdown without metadata or executable links and navigates related Wiki pages', async () => {
  vi.mocked(api).mockImplementation(async (url) => {
    if (String(url).startsWith('/api/v1/pages')) return { pages: [
      { id: 'wiki1', page_type: 'wiki', title: '철학 길잡이', body: { sections: ['---\ndomain: ancient_philosophy\n---\n\n# 철학 길잡이\n\n## 참고 자료\n\n- [학술 출처](https://plato.stanford.edu/entries/plato/)\n- [다음 문서](pkp://wiki/wiki2)\n- [위험 링크](javascript:alert)\n\n<script>alert(1)</script>'] } },
      { id: 'wiki2', page_type: 'wiki', title: '다음 문서', body: { sections: ['# 다음 문서\n\n연결된 철학 문서'] } },
    ] };
    return { entities: [] };
  });
  await act(async () => root.render(React.createElement(KnowledgeView)));
  await act(async () => host.querySelector<HTMLButtonElement>('.knowledge-card')!.click());
  expect(host.querySelector('.wiki-article')?.textContent).not.toContain('domain:');
  expect(host.querySelector('.wiki-article h3')?.textContent).toBe('참고 자료');
  expect(host.querySelector('a')?.href).toBe('https://plato.stanford.edu/entries/plato/');
  expect(host.querySelector('a[href^="javascript:"]')).toBeNull();
  expect(host.querySelector('script')).toBeNull();
  await act(async () => host.querySelector<HTMLButtonElement>('.wiki-inline-link')!.click());
  expect(host.querySelector('dialog[open]')?.textContent).toContain('연결된 철학 문서');
});
