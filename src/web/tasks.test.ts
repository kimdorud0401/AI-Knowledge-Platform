// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from './api';
import { TasksView } from './views/tasks';
import { taskReportMarkdown } from '../shared/task-report';

vi.mock('./api', async (original) => ({ ...await original<typeof import('./api')>(), api: vi.fn() }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root, host: HTMLDivElement;
beforeEach(() => { vi.mocked(api).mockReset(); host = document.createElement('div'); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const button = (text: string) => [...host.querySelectorAll('button')].find((node) => node.textContent?.trim() === text)!;
async function field(label: string, value: string) {
  const node = host.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(`[aria-label="${label}"]`)!;
  await act(async () => {
    const prototype = node instanceof HTMLSelectElement ? HTMLSelectElement.prototype : node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(node, value);
    node.dispatchEvent(new Event(node instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
}
const row = (id: string, status = 'succeeded') => ({ task_id: id, tool: 'knowledge.ask', label: `조사 ${id}`, status, attempts: 1, created_at: '2026-01-01', can_cancel: status === 'running' });
const report = { title: '저장된 조사', summary: '실제 표시된 요약', sections: [{ heading: '답변', text: '점검 주기는 7일이다. [e-1]' }], evidence: [{ id: 'e-1', title: '점검 원문', quote: '점검 주기는 7일이다.', uri: 'pkp://document/d-1' }], warnings: [] };

it('keeps the scoped request and idempotency key after an uncertain network failure', async () => {
  let attempts = 0;
  vi.mocked(api).mockImplementation(async (_url, options) => {
    if (options?.method === 'POST') { if (++attempts === 1) throw new Error('연결이 끊겼습니다.'); return row('new'); }
    return { tasks: [], can_submit: true, cursor: null };
  });
  await act(async () => root.render(React.createElement(TasksView, { ontologyPacks: [{ id: 'history', name: '세계사', collection_id: 'col_history' }] })));
  await field('작업 지식 영역', 'history'); await field('작업 조사 질문', '시대별 제도의 차이를 조사해 주세요.');
  const submit = () => host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await act(async () => { submit(); });
  expect(host.textContent).toContain('연결이 끊겼습니다.');
  expect(host.querySelector('textarea')!.value).toContain('시대별 제도');
  await act(async () => { submit(); });
  const requests = vi.mocked(api).mock.calls.filter(([, options]) => options?.method === 'POST').map(([, options]) => JSON.parse(String(options?.body)));
  expect(requests).toHaveLength(2); expect(requests[1]).toEqual(requests[0]);
  expect(requests[1]).toMatchObject({ tool: 'knowledge.ask', args: { question: '시대별 제도의 차이를 조사해 주세요.', ontology_package_id: 'history' } });
  expect(host.textContent).toContain('작업을 접수했습니다.');
});

it('ignores a late result from the previous selection and exports the report currently displayed', async () => {
  let late!: (value: unknown) => void;
  vi.mocked(api).mockImplementation((url) => {
    if (url.endsWith('/old/result')) return new Promise((resolve) => { late = resolve; });
    if (url.endsWith('/new/result')) return Promise.resolve({ ...row('new'), report });
    return Promise.resolve({ tasks: [row('old'), row('new')], can_submit: false, cursor: null });
  });
  let downloaded: Blob | undefined;
  const create = vi.fn((blob: Blob) => { downloaded = blob; return 'blob:test'; });
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: create, revokeObjectURL: vi.fn() }));
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  await act(async () => root.render(React.createElement(TasksView)));
  const resultButtons = [...host.querySelectorAll('button')].filter((node) => node.textContent === '결과 보기');
  await act(async () => resultButtons[0].click());
  await act(async () => resultButtons[1].click());
  await act(async () => late({ ...row('old'), report: { ...report, title: '폐기할 이전 결과' } }));
  expect(host.querySelector('[aria-label="선택한 작업 결과"]')!.textContent).toContain('점검 주기는 7일이다.');
  expect(host.textContent).not.toContain('폐기할 이전 결과');
  await act(async () => button('화면 내용 내보내기').click());
  const contents = await new Promise<string>((resolve) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.readAsText(downloaded!); });
  expect(contents).toBe(taskReportMarkdown(report));
});

it('resumes status refresh when the user returns to the page and resets the page cursor on a filter change', async () => {
  let refreshed = false;
  vi.mocked(api).mockImplementation(async (url) => {
    if (url.includes('status=failed')) return { tasks: [row('failed', 'failed')], can_submit: false, cursor: null };
    if (url.includes('cursor=')) return { tasks: [row('older')], can_submit: false, cursor: null };
    return { tasks: [row('active', refreshed ? 'succeeded' : 'running')], can_submit: false, cursor: 'page2' };
  });
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  await act(async () => root.render(React.createElement(TasksView)));
  expect(host.querySelector('.task-row')!.textContent).toContain('실행 중'); refreshed = true;
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  expect(host.querySelector('.task-row')!.textContent).not.toContain('실행 중');
  await act(async () => button('작업 더 보기').click()); expect(host.textContent).toContain('조사 older');
  await field('작업 상태 필터', 'failed');
  expect(host.textContent).toContain('조사 failed'); expect(host.textContent).not.toContain('조사 older');
});

it('submits only the selected documents and exact versions for comparison', async () => {
  vi.mocked(api).mockImplementation(async (url, options) => {
    if (url.startsWith('/api/v1/documents')) return { documents: [{ id: 'd-1', title: '지침', current_version: 3 }], cursor: null };
    if (options?.method === 'POST') return row('comparison');
    return { tasks: [], can_submit: true, cursor: null };
  });
  await act(async () => root.render(React.createElement(TasksView)));
  await field('새 작업 종류', 'comparison');
  await field('이전 문서 선택', 'd-1'); await field('비교 문서 선택', 'd-1');
  await field('작업 이전 문서 버전', '1');
  await act(async () => host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  const request = vi.mocked(api).mock.calls.find(([, options]) => options?.method === 'POST')!;
  expect(JSON.parse(String(request[1]?.body))).toMatchObject({ tool: 'document.compare_versions', args: { left: { document_id: 'd-1', version: 1 }, right: { document_id: 'd-1', version: 3 } } });
});
