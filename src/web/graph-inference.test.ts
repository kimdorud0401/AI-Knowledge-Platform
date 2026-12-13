// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { OntologyInference } from '../shared/ontology-inference';
import { GraphView } from './views/graph';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let host: HTMLDivElement;
let root: Root;
const first = {
  id: 'r1', source_id: 'a', source_name: '서버', target_id: 'b', target_name: '저장소',
  label: '의존', type: 'DEPENDS_ON', evidence_ids: ['e1'], valid_from: '2024-01-01', valid_to: null,
};
const direct: OntologyInference = {
  entity_id: 'a', read_only: true, ontology_version: 'base:2', truncated: false,
  items: [{ ...first, ontology_version: 'base:2', rule: 'direct', conflict: false, premises: [first] }],
};
const second = {
  ...first, id: 'r2', source_id: 'b', source_name: '저장소', target_id: 'c', target_name: '디스크',
  evidence_ids: ['e2'], valid_to: '2030-12-31',
};
const derived: OntologyInference = {
  ...direct, ontology_version: 'infra:7', truncated: true,
  items: [{
    ...second, source_id: 'a', source_name: '서버', rule: 'transitive', conflict: true,
    ontology_version: 'infra:7', evidence_ids: ['e1', 'e2'], premises: [first, second],
  }],
};
const nodes = [{ id: 'a', label: '서버', type: 'System' }, { id: 'b', label: '저장소', type: 'System' }];
const ontology = '/api/v1/ontology/';
const inference = ontology + 'inference?entity_id=a';
const selectNode = (label: string) => act(async () => {
  host.querySelector(`g[aria-label^="${label},"]`)!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
});

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function inspect(reply: (url: string) => Response | Promise<Response>) {
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/v1/entities') return Response.json({ entities: nodes.map(n => ({ ...n, name: n.label })) });
    if (url.startsWith('/api/v1/graph?')) return Response.json({ nodes, edges: [] });
    if (url.startsWith('/api/v1/impact/')) return Response.json({ impacted: [] });
    return reply(url);
  });
  await act(async () => root.render(React.createElement(GraphView)));
  await selectNode('서버');
}

it('explains a direct relationship with its default ontology version and validity', async () => {
  await inspect(url => Response.json(url === inference ? direct : { packs: [] }));
  expect(host.textContent).toContain('직접 관계');
  expect(host.textContent).toContain('서버 → 저장소');
  expect(host.textContent).toContain('의존');
  expect(host.textContent).toContain('base:2');
  expect(host.textContent).toContain('2024-01-01');
});

it('shows conflicting inferences and opens the evidence for each step of a bounded pack search', async () => {
  await inspect(url => {
    if (url === ontology + 'packs?available=true') return Response.json({ packs: [{ id: 'infra', name: '인프라', status: 'active' }] });
    if (url === inference + '&package_id=infra') return Response.json(derived);
    if (url.startsWith('/api/v1/evidence/')) return Response.json({ document_title: '운영 기록', quote: url.endsWith('e2') ? '디스크 구성' : '서버 구성', location: '1' });
    return Response.json(direct);
  });
  const select = host.querySelector<HTMLSelectElement>('[aria-label="관계 설명 기준"]')!;
  expect(select?.textContent).toContain('인프라');
  await act(async () => { select.value = 'infra'; select.dispatchEvent(new Event('change', { bubbles: true })); });
  expect(host.textContent).not.toContain('base:2');
  for (const text of ['추론', '추이', '상충', '탐색 한도', '서버 → 디스크', '2030-12-31']) expect(host.textContent).toContain(text);
  await act(async () => host.querySelector('summary')!.click());
  expect(host.textContent).toContain('저장소 → 디스크');
  for (const [index, quote] of ['서버 구성', '디스크 구성'].entries()) {
    await act(async () => host.querySelector<HTMLButtonElement>(`[aria-label="${index+1}단계 근거 1"]`)!.click());
    expect(host.textContent).toContain(quote);
  }
});

it('clears all steps and open quotes while rechecking a relationship after evidence access is revoked', async () => {
  let revoked = false;
  let finish!: (response: Response) => void;
  const recheck = new Promise<Response>(resolve => { finish = resolve; });
  await inspect(url => {
    if (url === inference) return revoked ? recheck : Response.json(derived);
    if (url.startsWith('/api/v1/evidence/')) {
      if (revoked) return Response.json({ detail: '비공개' }, { status: 404 });
      return Response.json({ document_title: '운영 기록', quote: '서버 구성', location: '1' });
    }
    return Response.json({ packs: [] });
  });
  await act(async () => host.querySelector('summary')!.click());
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="1단계 근거 1"]')!.click());
  expect(host.textContent).toContain('서버 구성');
  expect(host.textContent).toContain('서버 → 디스크');
  revoked = true;
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="2단계 근거 1"]')!.click());
  for (const value of ['서버 구성', '서버 → 디스크', '저장소 → 디스크', '비공개']) expect(host.textContent).not.toContain(value);
  await act(async () => finish(Response.json({ ...direct, items: [] })));
  expect(host.textContent).toContain('미확인');
});

it('rechecks withdrawn relationships and reports unknown without treating missing evidence as false', async () => {
  let result = direct;
  await inspect(url => Response.json(url === inference ? result : { packs: [] }));
  expect(host.textContent).toContain('서버 → 저장소');
  result = { ...direct, items: [] };
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="관계 설명 새로고침"]')!.click());
  expect(host.textContent).not.toContain('서버 → 저장소');
  expect(host.textContent).toContain('미확인');
  expect(host.textContent).toContain('관계가 없다는 뜻은 아닙니다');
});

it('discards explanations, evidence and pack choices on access loss even if graph nodes stay unchanged', async () => {
  let allowed = true;
  await inspect(url => {
    if (!allowed) return Response.json({ detail: '비공개' }, { status: 404 });
    if (url === inference) return Response.json(direct);
    if (url === '/api/v1/evidence/e1') return Response.json({ document_title: '보안 정책', quote: '열람 기록', location: '1' });
    return Response.json({ packs: [{ id: 'secure', name: '보안 팩', status: 'active' }] });
  });
  await act(async () => host.querySelector('summary')!.click());
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="1단계 근거 1"]')!.click());
  expect(host.textContent).toContain('열람 기록');
  allowed = false;
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  for (const value of ['열람 기록', '서버 → 저장소', '보안 팩', '비공개']) expect(host.textContent).not.toContain(value);
  expect(host.textContent).toContain('관계를 조회할 수 없습니다');
});

it('keeps a readable path open across rechecks, then clears it when selecting another entity', async () => {
  await inspect(url => {
    if (url === inference) return Response.json(direct);
    if (url === ontology + 'inference?entity_id=b') return Response.json({ ...direct, entity_id: 'b', items: [] });
    return Response.json({ packs: [] });
  });
  await act(async () => host.querySelector('summary')!.click());
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  expect(host.querySelector('details')?.open).toBe(true);
  await selectNode('저장소');
  expect(host.textContent).not.toContain('서버 → 저장소');
  expect(host.textContent).toContain('미확인');
});

const shortcut = { ...first, id: 'r3', target_id: 'c', target_name: '디스크', evidence_ids: ['e3'] };
const multiple: OntologyInference = {
  ...direct,
  items: [{
    ...direct.items[0], ...shortcut, premises: [shortcut],
    alternative_proofs: [{
      rule: 'transitive', valid_from: first.valid_from, valid_to: second.valid_to,
      evidence_ids: ['e1', 'e2'], premises: [first, second],
    }],
  }],
};

async function chooseProof(index: number) {
  const select = host.querySelector<HTMLSelectElement>('select[aria-label="증명 경로"]')!;
  await act(async () => {
    select.selectedIndex = index;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

it('switches proofs of one conclusion with independent rules, validity, steps and evidence', async () => {
  await inspect(url => {
    if (url === inference) return Response.json(multiple);
    if (url === '/api/v1/evidence/e2') return Response.json({ document_title: '운영 기록', quote: '디스크 구성', location: '1' });
    return Response.json({ packs: [] });
  });
  expect(host.querySelectorAll('article')).toHaveLength(1);
  const article = host.querySelector('article')!;
  expect(article.querySelector('summary')?.textContent).toContain('경로 2개');
  await act(async () => article.querySelector('summary')!.click());
  await chooseProof(1);
  expect(article.textContent).toContain('추론 · 추이 규칙');
  expect(article.querySelector('small')?.textContent).toContain('2030-12-31');
  expect(Array.from(article.querySelectorAll('ol strong'), step => step.textContent)).toEqual(['서버 → 저장소', '저장소 → 디스크']);
  await act(async () => article.querySelector<HTMLButtonElement>('[aria-label="2단계 근거 1"]')!.click());
  expect(article.textContent).toContain('디스크 구성');
  await chooseProof(0);
  expect(article.textContent).toContain('직접 관계');
  expect(article.textContent).not.toContain('2030-12-31');
  expect(article.textContent).not.toContain('저장소 → 디스크');
  expect(article.textContent).not.toContain('디스크 구성');
});

it('keeps the same proof across rechecks and clears all proofs when alternate evidence is denied', async () => {
  let revoked = false;
  let finish!: (response: Response) => void;
  const recheck = new Promise<Response>(resolve => { finish = resolve; });
  await inspect(url => {
    if (url === inference) return revoked ? recheck : Response.json(multiple);
    if (url === '/api/v1/evidence/e1') return Response.json({ document_title: '운영 기록', quote: '서버 구성', location: '1' });
    if (url === '/api/v1/evidence/e2') return Response.json({ detail: '비공개' }, { status: 403 });
    return Response.json({ packs: [] });
  });
  await act(async () => host.querySelector('summary')!.click());
  await chooseProof(1);
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  expect(host.textContent).toContain('저장소 → 디스크');
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="1단계 근거 1"]')!.click());
  expect(host.textContent).toContain('서버 구성');
  revoked = true;
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="2단계 근거 1"]')!.click());
  for (const value of ['서버 구성', '서버 → 디스크', '저장소 → 디스크', '비공개']) expect(host.textContent).not.toContain(value);
  await act(async () => finish(Response.json({ ...multiple, items: [{ ...multiple.items[0], alternative_proofs: [] }] })));
  expect(host.textContent).toContain('서버 → 디스크');
  expect(host.querySelector('[aria-label="증명 경로"]')).toBeNull();
  expect(host.textContent).not.toContain('서버 구성');
});

it.each(['switching paths', 'opening evidence'])(
  'discards a withdrawn alternate proof when %s even if its evidence remains readable', async action => {
    let current = multiple;
    await inspect(url => {
      if (url === inference) return Response.json(current);
      if (url === '/api/v1/evidence/e2') return Response.json({ document_title: '운영 기록', quote: '디스크 구성', location: '1' });
      return Response.json({ packs: [] });
    });
    await act(async () => host.querySelector('summary')!.click());
    if (action === 'opening evidence') await chooseProof(1);
    current = { ...multiple, items: [{ ...multiple.items[0], alternative_proofs: [] }] };
    if (action === 'switching paths') await chooseProof(1);
    else await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="2단계 근거 1"]')!.click());
    expect(host.textContent).not.toContain('디스크 구성');
    expect(host.textContent).not.toContain('저장소 → 디스크');
    expect(host.querySelector('[aria-label="증명 경로"]')).toBeNull();
    expect(host.textContent).toContain('서버 → 디스크');
  },
);

it('discards a late quote when the proof is withdrawn during the evidence request', async () => {
  let current = multiple;
  let finish!: (response: Response) => void;
  const evidence = new Promise<Response>(resolve => { finish = resolve; });
  await inspect(url => {
    if (url === inference) return Response.json(current);
    if (url === '/api/v1/evidence/e2') return evidence;
    return Response.json({ packs: [] });
  });
  await act(async () => host.querySelector('summary')!.click());
  await chooseProof(1);
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="2단계 근거 1"]')!.click());
  expect(host.textContent).toContain('근거 확인 중');
  current = { ...multiple, items: [] };
  await act(async () => finish(Response.json({ document_title: '운영 기록', quote: '디스크 구성', location: '1' })));
  expect(host.textContent).not.toContain('디스크 구성');
  expect(host.textContent).toContain('미확인');
});
