// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from './api';
import { ManagementView } from './views/management';

vi.mock('./api', async (original) => ({ ...await original<typeof import('./api')>(), api: vi.fn() }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root; let host: HTMLDivElement;
beforeEach(() => { vi.mocked(api).mockReset(); host = document.createElement('div'); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
const button = (text: string) => [...host.querySelectorAll('button')].find((b) => b.textContent?.includes(text))!;

it('compares page revisions and submits the saved revision to the approval workflow', async () => {
  const page = { id: 'p1', title: '보존 정책', summary: '새 요약', page_type: 'wiki', body: { sections: ['새 본문'] }, evidence_ids: ['e1'], revision: 'r2', status: 'draft' };
  vi.mocked(api).mockImplementation(async (url) => {
    if (url.endsWith('/revisions')) return { revisions: [{ id: 'r1', created_at: '2026-09-23T00:00:00Z', created_by: '검수자', page: { title: '이전 정책', summary: '이전 요약', body: { sections: ['이전 본문'] } } }] };
    if (url === '/api/v1/page-management') return { pages: [page] };
    if (url === '/api/v1/relation-management') return { entities: [], relations: [] };
    return { relation_types: ['DEPENDS_ON'] };
  });
  await act(async () => root.render(React.createElement(ManagementView)));
  await act(async () => button('보존 정책 · 초안').click());
  const selector = [...host.querySelectorAll('select')].find((s) => s.textContent?.includes('버전 선택'))!;
  await act(async () => { selector.value = 'r1'; selector.dispatchEvent(new Event('change', { bubbles: true })); });
  expect(host.querySelector('.revision-compare')?.textContent).toContain('이전 본문');
  expect(host.querySelector('.revision-compare')?.textContent).toContain('새 본문');
  await act(async () => button('저장된 내용 게시 검토 요청').click());
  expect(vi.mocked(api)).toHaveBeenCalledWith('/api/v1/page-management/p1/publish', { method: 'POST', body: JSON.stringify({ revision: 'r2' }) });
  expect(host.textContent).toContain('게시 검토 중입니다');
  expect(host.querySelector('fieldset[disabled]')).not.toBeNull();
});
it('shows permission failures and can recover with refresh', async () => {
  vi.mocked(api).mockRejectedValue(new Error('지식 검수자 또는 관리자 권한이 필요합니다.'));
  await act(async () => root.render(React.createElement(ManagementView)));
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('권한');
  vi.mocked(api).mockImplementation(async (url) => url.includes('page-management') ? { pages: [] } : url.includes('relation-management') ? { entities: [], relations: [] } : { relation_types: [] });
  await act(async () => button('새로고침').click());
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.textContent).toContain('아직 등록된 항목이 없습니다');
});

it('creates and edits a pack relation using the types offered for the selected evidence', async () => {
  const url = '/api/v1/relation-management', type = 'NARROWER_THAN_CONCEPT';
  const relation = { source_id: 'a', target_id: 'b', label: '하위 개념', type, evidence_id: 'e1', status: 'candidate' };
  const saved = { ...relation, id: 'rel1', revision: 'r1' };
  const entities = ['a', 'b'].map((id) => ({ id, name: id, type: 'Concept' }));
  vi.mocked(api).mockImplementation(async (path, options) => {
    if (path === '/api/v1/page-management') return { pages: [] };
    if (path === url && !options) return { entities, relations: [saved] };
    if (path === `${url}/types?evidence_id=e1`) return { relation_types: ['USES', type] };
    if (path.startsWith('/api/v1/search?')) return { results: [
      { id: 'f1', title: '분류', evidence: { evidenceId: 'e1', quote: '분류' } },
      { id: 'f2', title: '일반', evidence: { evidenceId: 'e2', quote: '일반' } },
    ] };
    if (path.startsWith('/api/v1/evidence/')) return { document_title: '분류' };
    if (options) return { id: 'rel1' };
    return { relation_types: ['USES'] };
  });
  const input = (label: string, value: string) => act(async () => {
    const element = host.querySelector(`input[aria-label="${label}"]`)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const select = (label: string) => [...host.querySelectorAll('label')].find((el) => el.textContent?.startsWith(label))!.querySelector('select')!;
  const choose = (label: string, value: string) => act(async () => {
    const field = select(label);
    field.value = value;
    field.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await act(async () => root.render(React.createElement(ManagementView)));
  await act(async () => button('관계 관리').click());
  expect(select('관계 유형').textContent).not.toContain(type);
  await choose('시작 항목', 'a');
  await choose('대상 항목', 'b');
  await input('관계 설명', relation.label);
  await input('근거 문서 검색', '분류');
  await act(async () => button('근거 검색').click());
  await act(async () => button('추가: 분류').click());
  expect(select('관계 유형').textContent).toContain(type);
  await choose('관계 유형', type);
  await act(async () => button('추가: 일반').click());
  expect(select('관계 유형').textContent).not.toContain(type);
  expect(button('관계 저장').disabled).toBe(true);
  await act(async () => button('추가: 분류').click());
  await choose('관계 유형', type);
  await act(async () => button('관계 저장').click());
  expect(api).toHaveBeenCalledWith(url, { method: 'POST', body: expect.any(String) });
  const post = vi.mocked(api).mock.calls.find(([, options]) => options?.method === 'POST')!;
  expect(JSON.parse(String(post[1]!.body))).toEqual(relation);
  await act(async () => button('하위 개념 ·').click());
  expect(select('관계 유형').value).toBe(type);
  await input('관계 설명', '수정');
  await act(async () => button('관계 저장').click());
  expect(api).toHaveBeenCalledWith(`${url}/rel1`, { method: 'PATCH', body: JSON.stringify({ ...saved, label: '수정' }) });
});

it('shows the reason and review path in place of editing an automatic relation', async () => {
  const reason = '자동 추출한 관계는 직접 편집하거나 승인할 수 없습니다. 온톨로지의 자동 관계 검증에서 원문과 검증 상태를 확인하세요.';
  const relation = { id: 'auto', source_id: 'a', target_id: 'b', type: 'USES', label: '사용한다', evidence_id: 'ev',
    status: 'draft', revision: 'r1', extractor_version: 'ontology-auto@3.4.0', read_only_reason: reason };
  vi.mocked(api).mockImplementation(async (path) => {
    if (path === '/api/v1/page-management') return { pages: [] };
    if (path === '/api/v1/relation-management') return { entities: [{ id: 'a', name: '서버' }, { id: 'b', name: '저장소' }], relations: [relation] };
    return { relation_types: ['USES'] };
  });
  await act(async () => root.render(React.createElement(ManagementView)));
  await act(async () => button('관계 관리').click());
  await act(async () => button('사용한다 ·').click());
  expect(host.textContent).toContain(reason);
  expect(host.textContent).toContain('서버');
  expect(host.textContent).toContain('저장소');
  expect(host.querySelector('a[href="#/ontology"]')?.textContent).toContain('자동 관계 검증');
  expect(button('관계 저장')).toBeUndefined();
  await act(async () => button('새로 만들기').click());
  expect(button('관계 저장')).toBeDefined();
});
