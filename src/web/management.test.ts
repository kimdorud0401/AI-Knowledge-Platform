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
