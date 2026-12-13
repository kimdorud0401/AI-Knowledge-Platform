// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from './api';
import { OntologyPacksView } from './views/ontology-packs';
import { deletionDependencies, draftDefinition, draftError, newDraft } from './ontology-editor-model';

vi.mock('./api', async (original) => ({ ...await original<typeof import('./api')>(), api: vi.fn() }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it('keeps property types, null policy and explicit schemas when editing a definition',()=>{
 const original={name:'diameter',label:'직경',domain:['Wafer'],value_type:'number',nullable:true,schema:{minimum:1}};
 const draft={...newDraft('properties',original),reason:'타입 점검'};
 expect(draft.valueType).toBe('number');expect(draft.nullable).toBe(true);
 expect(draftDefinition({...draft,valueType:'integer',nullable:false})).toMatchObject({value_type:'integer',schema:{minimum:1}});
 expect(draftDefinition({...draft,valueType:'integer',nullable:false}).nullable).toBeUndefined();
 expect(draftError({...draft,valueType:'unsupported'},{properties:[original]})).toContain('형식');
});

it('renders property type selection and preserves null and required as separate options',async()=>{
 const {OntologyEditor}=await import('./components/ontology-editor');
 let draft={...newDraft('properties'),label:'직경',sources:['Wafer'],reason:'수치형 관리'};
 const render=()=>root.render(React.createElement(OntologyEditor,{state:{},effective:{classes:['Wafer']},draft,onDraft:next=>{draft=next!;render();},onSubmit:async()=>{},disabled:false,packName:'측정',active:true}));
 await act(async()=>render());
 const select=host.querySelector<HTMLSelectElement>('[aria-label="설명 항목 값 형식"]')!;
 await act(async()=>{select.value='integer';select.dispatchEvent(new Event('change',{bubbles:true}));});
 await act(async()=>host.querySelector<HTMLInputElement>('[aria-label="null 값 허용"]')!.click());
 expect(draft.valueType).toBe('integer');expect(draft.nullable).toBe(true);expect(draft.required).toBe(false);
 await act(async()=>button('변경 내용 확인').click());
 expect(host.querySelector('[role="status"]')?.textContent).toContain('integer');
});

it('shows bounded legacy diagnosis pages without offering automatic data conversion',async()=>{
 const {OntologyEntityDiagnostics}=await import('./components/ontology-entity-diagnostics');
 vi.mocked(api).mockResolvedValueOnce({items:[{entity_id:'old',name:'기존 웨이퍼',type:'Wafer',errors:['diameter must have type number.']}],checked:2,cursor:'next',ontology_version:'1'})
  .mockResolvedValueOnce({items:[],checked:3,cursor:null,ontology_version:'1'});
 await act(async()=>root.render(React.createElement(OntologyEntityDiagnostics,{packageId:'A'})));
 await act(async()=>button('기존 값 진단').click());
 expect(host.textContent).toContain('diameter must have type number');
 expect(host.querySelector('[role="status"]')?.textContent).toContain('아직 검사하지 않은');
 await act(async()=>button('다음 항목 진단').click());
 expect(vi.mocked(api).mock.calls[1][0]).toContain('cursor=next');
 expect(host.querySelector('[role="status"]')?.textContent).toContain('5개');
 expect(host.textContent).toContain('자동 변환하거나 삭제하지 않습니다');
});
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

async function openClasses(classes: Array<string | Record<string, unknown>>) {
  vi.mocked(api).mockImplementation(async (path, options) => options?.method === 'POST' ? { approval_id: 'a1' }
    : path === '/api/v1/ontology/packs' ? { packs } : path === '/api/v1/overview' ? { collections: [] }
    : path.startsWith('/api/v1/ontology?') ? { classes: ['Entity', 'Person', ...classes] } : { ...details, state: { classes } });
  await act(async () => root.render(React.createElement(OntologyPacksView)));
}
const parentChoice = (label: string) => host.querySelector<HTMLInputElement>(`[aria-label="상위 지식 종류: ${label}"]`)!;

it('shows direct parents by display name for both single and multiple inheritance', async () => {
  await openClasses([
    { name: 'Staff', label: '직원', subClassOf: ' Person ' },
    { name: 'Expert', label: '전문가' },
    { name: 'Engineer', label: '기술자', subClassOf: [' Staff ', 'Expert'] },
  ]);
  expect(host.textContent).toContain('상위 지식 종류: 사람');
  expect(host.textContent).toContain('상위 지식 종류: 직원 · 전문가');
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="기술자 수정"]')!.click());
  expect(parentChoice('직원').checked).toBe(true);
  expect(parentChoice('전문가').checked).toBe(true);
  expect(parentChoice('사람').checked).toBe(false);
});

it('previews parent labels and submits their IDs when adding a class', async () => {
  await openClasses([{ name: 'Expert', label: '전문가' }]);
  await act(async () => button('지식 종류 추가').click());
  await input('[aria-label="정의 표시 이름"]', '기술자');
  await act(async () => parentChoice('사람').click());
  await act(async () => parentChoice('전문가').click());
  await input('[aria-label="쉬운 편집 변경 이유"]', '분류 추가');
  await act(async () => button('변경 내용 확인').click());
  expect(host.querySelector('.ontology-change-review')?.textContent).toContain('상위 지식 종류: 사람 · 전문가');
  await act(async () => button('정의 저장').click());
  const call = vi.mocked(api).mock.calls.find(([, options]) => options?.method === 'POST')!;
  expect(JSON.parse(String(call[1]?.body))).toMatchObject({ change_kind: 'addition', classes: [{ label: '기술자', subClassOf: ['Person', 'Expert'] }] });
});

it('removes the last parent on approval request without changing other class metadata', async () => {
  const staff = { name: 'Staff', label: '직원', aliases: ['사원, 임직원'], schema: { required: ['department'] } };
  await openClasses([{ ...staff, subClassOf: ' Person ' }]);
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="직원 수정"]')!.click());
  await act(async () => parentChoice('사람').click());
  await input('[aria-label="쉬운 편집 변경 이유"]', '상속 해제');
  await act(async () => button('변경 내용 확인').click());
  expect(host.querySelector('.ontology-change-review')?.textContent).toContain('상위 지식 종류: 사람 → 없음');
  await act(async () => button('승인 요청').click());
  const call = vi.mocked(api).mock.calls.find(([, options]) => options?.method === 'POST')!;
  expect(JSON.parse(String(call[1]?.body)).classes).toEqual([staff]);
});

it('retains the original single parent declaration when editing the description', () => {
  const staff = { name: 'Staff', title: '직원', subClassOf: ' Person ' };
  expect(draftDefinition({ ...newDraft('classes', staff), description: '소속 직원' }))
    .toEqual({ ...staff, description: '소속 직원' });
});

it('prevents choosing the class itself or a descendant through any parent path', async () => {
  await openClasses([
    { name: 'Staff', label: '직원' },
    { name: 'Manager', label: '관리자', subClassOf: ['Person', ' Staff '] },
    { name: 'Director', label: '이사', subClassOf: 'Manager' },
  ]);
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="직원 수정"]')!.click());
  expect(parentChoice('직원').disabled).toBe(true);
  expect(parentChoice('관리자').disabled).toBe(true);
  expect(parentChoice('이사').disabled).toBe(true);
  expect(parentChoice('사람').disabled).toBe(false);
});

it('rechecks a reviewed parent selection for cycles after the pack changes', () => {
  const staff = { name: 'Staff', label: '직원' };
  const draft = { ...newDraft('classes', staff), parents: ['Expert'], reason: '분류 변경', preview: true };
  const expert = { name: 'Expert', subClassOf: ' Staff ' };
  expect(draftError(draft, { classes: [staff, expert] })).toContain('순환');
});

it('keeps Entity above every class even when no explicit parent is declared', () => {
  const draft = { ...newDraft('classes', 'Entity'), parents: ['Person'], reason: '분류 변경' };
  expect(draftError(draft, { classes: ['Entity', 'Person'] })).toContain('순환');
});

it('names the dependent classes and blocks removal of their parent', async () => {
  await openClasses([
    { name: 'Staff', label: '직원' },
    { name: 'Manager', label: '관리자', subClassOf: ' Staff ' },
    { name: 'Expert', label: '전문가', subClassOf: ['Person', ' Staff '] },
  ]);
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="직원 삭제"]')!.click());
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('관리자, 전문가');
  expect(button('변경 내용 확인').disabled).toBe(true);
});

it('allows a removed parent to be cleared from a stale draft before review', async () => {
  const classes = [{ name: 'Staff', label: '직원' }, { name: 'Expert', label: '전문가' }];
  await openClasses(classes);
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="직원 수정"]')!.click());
  await act(async () => parentChoice('전문가').click());
  await input('[aria-label="쉬운 편집 변경 이유"]', '분류 변경');
  classes.pop();
  await act(async () => button('새로고침').click());
  await act(async () => button('변경 내용 확인').click());
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('Expert');
  await act(async () => parentChoice('Expert').click());
  await act(async () => parentChoice('사람').click());
  await act(async () => button('변경 내용 확인').click());
  expect(host.querySelector('.ontology-change-review')?.textContent).toContain('상위 지식 종류: 없음 → 사람');
  await act(async () => button('승인 요청').click());
  const call = vi.mocked(api).mock.calls.find(([, options]) => options?.method === 'POST')!;
  expect(JSON.parse(String(call[1]?.body)).classes).toEqual([{ name: 'Staff', label: '직원', subClassOf: ['Person'] }]);
});

it('reviews mutually exclusive classes by label and submits their identifiers', async () => {
  await openClasses([{ name: 'Staff', label: '직원' }, { name: 'Supplier', label: '공급사' }]);
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="직원 수정"]')!.click());
  await act(async () => host.querySelector<HTMLInputElement>('[aria-label="함께 분류할 수 없는 종류: 공급사"]')!.click());
  await input('[aria-label="쉬운 편집 변경 이유"]', '소속 구분');
  await act(async () => button('변경 내용 확인').click());
  expect(host.querySelector('.ontology-change-review')?.textContent).toContain('함께 분류할 수 없는 종류: 없음 → 공급사');
  await act(async () => button('승인 요청').click());
  const post = vi.mocked(api).mock.calls.find(([, options]) => options?.method === 'POST')!;
  expect(JSON.parse(String(post[1]?.body)).classes).toEqual([{ name: 'Staff', label: '직원', disjointWith: ['Supplier'] }]);
});

it('reviews relation consistency rules and submits explicit limits including zero', async () => {
  const relation = { name: 'LEADS', label: '지휘한다', domain: ['Person'], range: ['Person'] };
  const state = { classes: ['Person'], relation_types: [relation, { name: 'REPORTS', label: '보고한다' }] };
  vi.mocked(api).mockImplementation(async path => path === '/api/v1/ontology/packs' ? { packs }
    : path === '/api/v1/overview' ? { collections: [] } : path.startsWith('/api/v1/ontology?') ? state : { ...details, state });
  await act(async () => root.render(React.createElement(OntologyPacksView)));
  await act(async () => host.querySelectorAll<HTMLButtonElement>('.ontology-kind-switch button')[2].click());
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="지휘한다 수정"]')!.click());
  await input('[aria-label="쉬운 편집 변경 이유"]', '지휘 체계 확인');
  await input('[aria-label="최소 도착 개체 수"]', '0');
  await input('[aria-label="최대 도착 개체 수"]', '3');
  await act(async () => host.querySelector<HTMLInputElement>('[aria-label="순환 금지"]')!.click());
  await act(async () => host.querySelector<HTMLInputElement>('[aria-label="동시에 성립할 수 없는 관계: 보고한다"]')!.click());
  await act(async () => button('변경 내용 확인').click());
  expect(host.querySelector('.ontology-change-review')?.textContent).toContain('최소 0개 · 최대 3개 · 순환 금지 · 동시에 성립할 수 없는 관계: 보고한다');
  await act(async () => button('승인 요청').click());
  const post = vi.mocked(api).mock.calls.find(([, options]) => options?.method === 'POST')!;
  expect(JSON.parse(String(post[1]?.body)).relation_types).toMatchObject([
    { ...relation, minCount: 0, maxCount: 3, acyclic: true, conflictsWith: ['REPORTS'] },
  ]);
});

it('blocks invalid destination counts before review', () => {
  const draft = { ...newDraft('relation_types'), label: '지휘한다', reason: '지휘 체계 확인', sources: ['Person'], targets: ['Person'] };
  for (const [minCount, maxCount] of [['-1', ''], ['', '0.5'], ['2', '1']]) {
    expect(draftError({ ...draft, minCount, maxCount }, { classes: ['Person'] })).toContain('도착 개체 수');
  }
});

it('protects definitions referenced by exclusion rules until the references are cleared', () => {
  const staff = { name: 'Staff', label: '직원', disjointWith: ' Supplier ' };
  const leads = { name: 'LEADS', label: '지휘한다', conflictsWith: ['REPORTS'] };
  const vocabulary = { classes: [staff, 'Supplier'], relation_types: [leads, 'REPORTS'] };
  expect(deletionDependencies(newDraft('classes', 'Supplier'), vocabulary)).toEqual(['직원']);
  expect(deletionDependencies(newDraft('relation_types', 'REPORTS'), vocabulary)).toEqual(['지휘한다']);
});

it('preserves single exclusion references and relation metadata on description edits', () => {
  const staff = { name: 'Staff', disjointWith: 'Supplier' };
  const leads = { name: 'LEADS', sourceTypes: ['Person'], targetTypes: ['Person'], conflictsWith: 'REPORTS', acyclic: false, maxCount: 0 };
  expect(draftDefinition({ ...newDraft('classes', staff), description: '소속' })).toEqual({ ...staff, description: '소속' });
  expect(draftDefinition({ ...newDraft('relation_types', leads), description: '지휘' })).toEqual({ ...leads, description: '지휘' });
});

const leader = { name: 'LEADS', label: '지휘한다', domain: ['Person'], range: ['Person'], metadata: { curator: '팀장' } };
const inference = { inverseOf: 'REPORTS', symmetric: true, transitive: true, propertyChain: ['MANAGES', 'EMPLOYS'] };

async function editRelation(rules = {}) {
  const state = { classes: ['Person'], relation_types: [
    { ...leader, ...rules }, { name: 'REPORTS', label: '보고한다' },
    { name: 'EMPLOYS', label: '고용한다' }, { name: 'MANAGES', label: '관리한다' },
  ] };
  vi.mocked(api).mockImplementation(async path => path === '/api/v1/ontology/packs' ? { packs }
    : path === '/api/v1/overview' ? { collections: [] } : path.startsWith('/api/v1/ontology?') ? state : { ...details, state });
  await act(async () => root.render(React.createElement(OntologyPacksView)));
  await act(async () => button('관계 ').click());
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="지휘한다 수정"]')!.click());
  await input('[aria-label="쉬운 편집 변경 이유"]', '관계 추론 변경');
}

async function selectRelation(label: string, value: string) {
  const select = host.querySelector<HTMLSelectElement>(`[aria-label="${label}"]`)!;
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

async function toggleInference() {
  for (const label of ['대칭 관계', '전이 관계']) {
    await act(async () => host.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!.click());
  }
}

async function submitRelation() {
  await act(async () => button('승인 요청').click());
  const post = vi.mocked(api).mock.calls.find(([, options]) => options?.method === 'POST')!;
  return JSON.parse(String(post[1]?.body)).relation_types;
}

it('reviews relation inference by label and submits ordered predicate names with existing metadata', async () => {
  await editRelation();
  await selectRelation('역관계', 'REPORTS');
  await selectRelation('첫 번째 관계', 'MANAGES');
  await selectRelation('두 번째 관계', 'EMPLOYS');
  await toggleInference();
  await act(async () => button('변경 내용 확인').click());
  expect(host.querySelector('.ontology-change-review')?.textContent).toContain('역관계: 보고한다 · 대칭 관계 · 전이 관계 · 관계 조합: 관리한다 → 고용한다');
  expect(await submitRelation()).toEqual([{ ...leader, ...inference }]);
});

it('clears all relation inference rules without removing other relation metadata', async () => {
  await editRelation(inference);
  await selectRelation('역관계', '');
  await selectRelation('첫 번째 관계', '');
  await selectRelation('두 번째 관계', '');
  await toggleInference();
  await act(async () => button('변경 내용 확인').click());
  expect(host.querySelector('.ontology-change-review')?.textContent).toContain('역관계: 없음 · 대칭 미선택 · 전이 미선택 · 관계 조합: 없음');
  expect(await submitRelation()).toEqual([leader]);
});

it('blocks incomplete or unavailable relation inference references before review', async () => {
  await editRelation({ inverseOf: 'RETIRED' });
  await act(async () => button('변경 내용 확인').click());
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('RETIRED');
  await selectRelation('역관계', 'LEADS');
  await act(async () => button('변경 내용 확인').click());
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('자기 자신');
  await selectRelation('역관계', '');
  await selectRelation('두 번째 관계', 'EMPLOYS');
  await act(async () => button('변경 내용 확인').click());
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('두 관계');
});

it('protects every predicate used by relation inference from deletion', async () => {
  await editRelation(inference);
  for (const label of ['보고한다', '관리한다', '고용한다']) {
    await act(async () => button('편집 취소').click());
    await act(async () => host.querySelector<HTMLButtonElement>(`[aria-label="${label} 삭제"]`)!.click());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('지휘한다');
    expect(button('변경 내용 확인').disabled).toBe(true);
  }
});

it('resolves mixed-case relation references while preserving their spelling on unrelated edits', async () => {
  const rules = { inverseOf: ' reports ', propertyChain: ['manages', 'Employs'], conflictsWith: ['employs'] };
  await editRelation(rules);
  expect(host.querySelector<HTMLSelectElement>('[aria-label="역관계"]')?.value).toBe('REPORTS');
  expect(host.querySelector<HTMLSelectElement>('[aria-label="첫 번째 관계"]')?.value).toBe('MANAGES');
  expect(host.querySelector<HTMLInputElement>('[aria-label="동시에 성립할 수 없는 관계: 고용한다"]')?.checked).toBe(true);
  await input('[aria-label="정의 설명"]', '관계 설명');
  await act(async () => button('변경 내용 확인').click());
  expect(host.querySelector('.ontology-change-review')?.textContent).toContain('역관계: 보고한다');
  expect(await submitRelation()).toEqual([{ ...leader, ...rules, description: '관계 설명' }]);
});

it('protects relation dependencies using the registered name regardless of case', () => {
  const vocabulary = {
    relation_types: ['PARENT_OF', { name: 'CHILD_OF', inverseOf: 'parent_of' },
      { name: 'GRANDPARENT_OF', propertyChain: ['Parent_Of', 'Parent_Of'] },
      { name: 'SIBLING_OF', conflictsWith: 'parent_of' }],
    constraints: [{ name: 'family', relation_type: 'parent_of' }],
  };
  expect(deletionDependencies(newDraft('relation_types', 'PARENT_OF'), vocabulary))
    .toEqual(['CHILD_OF', 'GRANDPARENT_OF', 'SIBLING_OF', 'family']);
});

it('shows the classification cycle default and saves an explicit opt-out', () => {
  const original = { name: 'NARROWER_THAN_CONCEPT' };
  const draft = newDraft('relation_types', original);
  expect(draft.acyclic).toBe(true);
  expect(draftDefinition(draft)).toEqual(original);
  expect(draftDefinition({ ...draft, acyclic: false })).toEqual({ ...original, acyclic: false });
});
