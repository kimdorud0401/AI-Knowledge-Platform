// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from './api';
import { OntologyPacksView } from './views/ontology-packs';
import { draftDefinition, draftError, newDraft } from './ontology-editor-model';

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

it('creates a definition without JSON only after review, keeping each pack draft separate', async () => {
  await act(async () => root.render(React.createElement(OntologyPacksView)));
  await act(async () => button('지식 종류 추가').click());
  await input('[aria-label="정의 표시 이름"]', '고객 문의');
  await input('[aria-label="쉬운 편집 변경 이유"]', '고객 지원 분류');
  await act(async () => button('팩 B').click());
  expect(host.querySelector('[aria-label="정의 표시 이름"]')).toBeNull();
  await act(async () => button('팩 A').click());
  expect(host.querySelector<HTMLInputElement>('[aria-label="정의 표시 이름"]')!.value).toBe('고객 문의');
  await act(async () => button('변경 내용 확인').click());
  expect(vi.mocked(api).mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(0);
  await act(async () => button('정의 저장').click());
  const call = vi.mocked(api).mock.calls.find(([, options]) => options?.method === 'POST')!;
  expect(JSON.parse(String(call[1]?.body))).toMatchObject({ package_id: 'A', change_kind: 'addition', classes: [{ label: '고객 문의', name: expect.stringMatching(/^Concept_/) }] });
  expect(host.textContent).toContain('정의를 저장하고 새 버전을 기록했습니다');
});

it('validates required fields and preserves the form after a save failure', async () => {
  vi.mocked(api).mockImplementation(async (path, options) => {
    if (options?.method === 'POST') throw new Error('저장 연결 실패');
    return path === '/api/v1/ontology/packs' ? { packs } : path === '/api/v1/overview' ? { collections: [] } : details;
  });
  await act(async () => root.render(React.createElement(OntologyPacksView)));
  await act(async () => button('지식 종류 추가').click());
  await act(async () => button('변경 내용 확인').click());
  expect(host.textContent).toContain('표시 이름을 입력하세요');
  await input('[aria-label="정의 표시 이름"]', '문의');
  await input('[aria-label="쉬운 편집 변경 이유"]', '신규 분류');
  await act(async () => button('변경 내용 확인').click());
  await act(async () => button('정의 저장').click());
  expect(host.textContent).toContain('저장 연결 실패');
  expect(host.querySelector<HTMLInputElement>('[aria-label="정의 표시 이름"]')!.value).toBe('문의');
});

it('prevents deletion of a referenced class and preserves hidden metadata during an edit', async () => {
  const concept = { name: 'Ticket', label: '문의', schema: { type: 'object' }, custom_rule: { retain: true } };
  const state = { classes: [concept], relation_types: [{ name: 'HANDLES', label: '처리한다', domain: ['Person'], range: ['Ticket'] }] };
  vi.mocked(api).mockImplementation(async (path) => path === '/api/v1/ontology/packs' ? { packs }
    : path === '/api/v1/overview' ? { collections: [] } : path.startsWith('/api/v1/ontology?') ? { ...state, classes: ['Person', concept] } : { ...details, state });
  await act(async () => root.render(React.createElement(OntologyPacksView)));
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="문의 삭제"]')!.click());
  expect(host.textContent).toContain('이 항목을 사용하는 정의가 있습니다: 처리한다');
  expect(button('변경 내용 확인').disabled).toBe(true);
  await act(async () => button('편집 취소').click());
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="문의 수정"]')!.click());
  await input('[aria-label="정의 표시 이름"]', '고객 문의');
  await input('[aria-label="쉬운 편집 변경 이유"]', '이름 명확화');
  await act(async () => button('변경 내용 확인').click());
  await act(async () => button('승인 요청').click());
  const call = vi.mocked(api).mock.calls.find(([, options]) => options?.method === 'POST')!;
  expect(JSON.parse(String(call[1]?.body))).toMatchObject({ change_kind: 'narrowing', classes: [{ ...concept, label: '고객 문의' }] });
});

it('builds a directed relation from class choices and blocks incomplete endpoints', async () => {
  vi.mocked(api).mockImplementation(async (path) => path === '/api/v1/ontology/packs' ? { packs }
    : path === '/api/v1/overview' ? { collections: [] } : path.startsWith('/api/v1/ontology?') ? { classes: ['Person', 'Project'] } : details);
  await act(async () => root.render(React.createElement(OntologyPacksView)));
  await act(async () => host.querySelectorAll<HTMLButtonElement>('.ontology-kind-switch button')[2].click());
  await act(async () => button('관계 추가').click());
  await input('[aria-label="정의 표시 이름"]', '담당한다');
  await input('[aria-label="쉬운 편집 변경 이유"]', '담당 관계 등록');
  await act(async () => button('변경 내용 확인').click());
  expect(host.textContent).toContain('적용할 지식 종류를 하나 이상 선택하세요');
  const choices = host.querySelectorAll<HTMLFieldSetElement>('.ontology-choice-list');
  await act(async () => choices[0].querySelector<HTMLInputElement>('input')!.click());
  await act(async () => choices[1].querySelectorAll<HTMLInputElement>('input')[1].click());
  expect(host.textContent).toContain('사람 → 담당한다 → 프로젝트');
  await act(async () => button('변경 내용 확인').click());
  await act(async () => button('정의 저장').click());
  const call = vi.mocked(api).mock.calls.find(([, options]) => options?.method === 'POST')!;
  expect(JSON.parse(String(call[1]?.body))).toMatchObject({ relation_types: [{ label: '담당한다', domain: ['Person'], range: ['Project'] }] });
});

it('keeps complex constraints intact and supports editing simple required-field rules', () => {
  const complex = { name: 'custom', entity_type: 'Person', schema: { required: ['name'] }, vendor: { tag: 'preserve' } };
  expect(draftDefinition({ ...newDraft('constraints', complex), label: '이름 확인', reason: '설명 수정' })).toMatchObject(complex);
  const simple = { name: 'required', entity_type: 'Person', required_properties: ['email'] };
  expect(draftDefinition({ ...newDraft('constraints', simple), requiredFields: ['phone'] })).toMatchObject({ name: 'required', entity_type: 'Person', required_properties: ['phone'] });
  expect(draftError({ ...newDraft('constraints', simple), reason: '정비' }, { constraints: [{ ...simple, required_properties: ['phone'] }] })).toContain('원래 정의가 변경');
});

it('creates a required-field rule through ordinary controls and sends deletion for approval', async () => {
  const state = { properties: [{ name: 'department', label: '담당 부서', domain: ['Person'] }] };
  vi.mocked(api).mockImplementation(async (path, options) => options?.method === 'POST' ? { approval_id: 'a1' } : path === '/api/v1/ontology/packs' ? { packs }
    : path === '/api/v1/overview' ? { collections: [] } : path.startsWith('/api/v1/ontology?') ? { ...state, classes: ['Person'] } : { ...details, state });
  await act(async () => root.render(React.createElement(OntologyPacksView)));
  await act(async () => host.querySelectorAll<HTMLButtonElement>('.ontology-kind-switch button')[3].click());
  await act(async () => button('입력 규칙 추가').click());
  await input('[aria-label="정의 표시 이름"]', '담당 부서 필수');
  await input('[aria-label="쉬운 편집 변경 이유"]', '담당 누락 방지');
  await act(async () => {
    const select = host.querySelector<HTMLSelectElement>('[aria-label="규칙 대상"]')!;
    select.value = 'Person'; select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await act(async () => host.querySelector<HTMLInputElement>('.ontology-choice-list input')!.click());
  await act(async () => button('변경 내용 확인').click());
  await act(async () => button('승인 요청').click());
  let posts = vi.mocked(api).mock.calls.filter(([, options]) => options?.method === 'POST');
  expect(JSON.parse(String(posts[0][1]?.body))).toMatchObject({ change_kind: 'narrowing', constraints: [{ entity_type: 'Person', required_properties: ['department'] }] });
  expect(host.textContent).toContain('변경이 승인 대기 상태입니다');
  await act(async () => host.querySelectorAll<HTMLButtonElement>('.ontology-kind-switch button')[1].click());
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="담당 부서 삭제"]')!.click());
  await input('[aria-label="쉬운 편집 변경 이유"]', '사용 종료');
  await act(async () => button('변경 내용 확인').click());
  await act(async () => button('승인 요청').click());
  posts = vi.mocked(api).mock.calls.filter(([, options]) => options?.method === 'POST');
  expect(JSON.parse(String(posts[1][1]?.body))).toMatchObject({ change_kind: 'removal', properties: [state.properties[0]] });
});
