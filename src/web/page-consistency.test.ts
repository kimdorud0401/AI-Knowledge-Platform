// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from './api';
import { UsersView } from './views/users';
import { OperationsView } from './views/operations';
import { AgentView } from './views/agent';
import { DocumentsView } from './views/documents';
import { HomeView } from './views/home';

vi.mock('./api', async (original) => ({ ...await original<typeof import('./api')>(), api: vi.fn() }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root; let host: HTMLDivElement;
beforeEach(() => { vi.mocked(api).mockReset(); host = document.createElement('div'); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
const button = (text: string) => [...host.querySelectorAll('button')].find((item) => item.textContent?.includes(text))!;
async function input(selector: string, value: string) {
  const element = host.querySelector<HTMLInputElement | HTMLSelectElement>(selector)!;
  await act(async () => {
    const prototype = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(element, value);
    element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
}
const overview = { collections: [{ id: 'col_custom', name: '선택한 업무' }], recent_jobs: [], recent_documents: [], counts: { documents: 0, fragments: 0, entities: 0 }, stage_budget: [] };
const healthy = { status: 'healthy', audit_chain: { valid: true }, database_bytes: 10, mode: 'offline' };
function mockPageData() {
  vi.mocked(api).mockImplementation(async (url) => {
    if (url === '/api/v1/overview') return overview;
    if (url === '/api/v1/health') return healthy;
    if (url.startsWith('/api/v1/audit')) return { entries: [], chain: { valid: true, checked: 0 } };
    if (url === '/api/v1/telemetry') return null;
    return { documents: [], total: 0, users: [], tools: [], models: [], agents: [], backups: [] };
  });
}
it.each([
  ['사용자 관리', () => React.createElement(UsersView)],
  ['운영과 감사', () => React.createElement(OperationsView)],
  ['Agent Gateway', () => React.createElement(AgentView)],
  ['문서 수집', () => React.createElement(DocumentsView)],
  ['오늘의 지식', () => React.createElement(HomeView, { navigate: vi.fn(), onSearch: vi.fn(), profile: 'employee' })],
] as const)('%s keeps its heading, stops the spinner on failure, and offers recovery', async (title, element) => {
  vi.mocked(api).mockRejectedValue(new Error('연결 오류'));
  await act(async () => root.render(element()));
  expect(host.querySelector('h1')?.textContent).toBe(title);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('연결 오류');
  expect(host.querySelector('.loading')).toBeNull();
  expect(host.textContent).not.toContain('등록된 사용자가 없습니다');
  mockPageData();
  // Independent sections expose their own recovery actions.
  await act(async () => { for (const retry of [...host.querySelectorAll('button')].filter((item) => item.textContent?.trim() === '다시 시도')) retry.click(); });
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.querySelectorAll('h1')).toHaveLength(1);
});

it('sends the selected ontology pack when building an Agent context pack', async () => {
  const contextPack = { context_pack_id: 'ctx_world_history', evidence: [], entities: {}, relationships: [],
    token_budget: { used: 120 }, acl_fingerprint: 'a'.repeat(64) };
  vi.mocked(api).mockImplementation(async (url) => {
    if (url === '/api/v1/tools') return { tools: [] };
    if (url === '/api/v1/models') return { models: [] };
    if (url === '/api/v1/agents') return { agents: [] };
    if (url === '/api/v1/sessions') return { session_id: 'session_world_history' };
    if (url === '/api/v1/context-packs') return contextPack;
    return {};
  });
  await act(async () => root.render(React.createElement(AgentView, { ontologyPacks: [
    { id: 'ontology_world_history_v1', name: '세계사 온톨로지', version: '1.0.0', collection_id: 'col_world_history' },
  ] })));
  await input('[aria-label="Agent 지식 영역과 온톨로지 팩"]', 'ontology_world_history_v1');
  await act(async () => button('Context Pack 생성').click());
  const call = vi.mocked(api).mock.calls.find(([url]) => url === '/api/v1/context-packs')!;
  expect(JSON.parse(String(call[1]?.body))).toMatchObject({ ontology_package_id: 'ontology_world_history_v1' });
  expect(host.textContent).toContain('Pack이 계약 검증을 통과했습니다');
});

it('preserves sequential edits and other users drafts when saving an account', async () => {
  const users = ['one', 'two'].map((id) => ({ id, email: `${id}@example.test`, username: id, display_name: id,
    roles: ['employee'], status: 'pending', clearance: 'internal', collection_ids: [], created_at: '2026-09-24' }));
  vi.mocked(api).mockImplementation(async (_url, options) => options?.method === 'PATCH'
    ? { ...users[0], ...JSON.parse(String(options.body)) } : { users, collections: [] });
  await act(async () => root.render(React.createElement(UsersView)));
  await input('[aria-label="one@example.test 표시 이름"]', '변경 이름');
  await input('.user-card select', 'active');
  await input('[aria-label="two@example.test 표시 이름"]', '보존할 초안');
  await act(async () => button('승인하고 저장').click());
  const call = vi.mocked(api).mock.calls.find(([, options]) => options?.method === 'PATCH')!;
  expect(JSON.parse(String(call[1]?.body))).toMatchObject({ display_name: '변경 이름', status: 'active' });
  expect(host.querySelector<HTMLInputElement>('[aria-label="two@example.test 표시 이름"]')!.value).toBe('보존할 초안');
});

it('uploads to the chosen collection and security level instead of a fixed collection', async () => {
  mockPageData();
  await act(async () => root.render(React.createElement(DocumentsView)));
  await act(async () => button('문서 업로드').click());
  await input('[aria-label="업로드 보안 등급"]', 'public');
  const fileInput = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  await act(async () => {
    Object.defineProperty(fileInput, 'files', { value: [new File(['업무 문서'], 'guide.doc')] });
    fileInput.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const call = vi.mocked(api).mock.calls.find(([, options]) => options?.method === 'POST')!;
  const form = call[1]?.body as FormData;
  expect(form.get('collection_id')).toBe('col_custom'); expect(form.get('security_label')).toBe('public');
  expect(fileInput.accept).toContain('.doc,');
});

it('never labels a damaged audit chain as healthy', async () => {
  mockPageData(); const original = vi.mocked(api).getMockImplementation()!;
  vi.mocked(api).mockImplementation(async (url, options) => url === '/api/v1/health' ? { ...healthy, audit_chain: { valid: false } } : original(url, options));
  await act(async () => root.render(React.createElement(OperationsView)));
  expect(host.textContent).toContain('서비스 점검이 필요합니다');
  expect(host.textContent).not.toContain('모든 핵심 서비스 정상');
});

it('opens the selected collection or recent document from home', async () => {
  mockPageData(); const original = vi.mocked(api).getMockImplementation()!;
  vi.mocked(api).mockImplementation(async (url, options) => url === '/api/v1/overview'
    ? {...overview, recent_documents: [{id: 'doc_recent', title: '최근 업무 문서', author: '작성자', updated_at: '2026-10-16'}]} : original(url, options));
  const onOpenDocuments = vi.fn();
  await act(async () => root.render(React.createElement(HomeView, {navigate: vi.fn(), onSearch: vi.fn(), profile: 'employee', onOpenDocuments})));
  await act(async () => host.querySelector<HTMLButtonElement>('.collection-card')!.click());
  expect(onOpenDocuments).toHaveBeenLastCalledWith({collectionId: 'col_custom'});
  await act(async () => button('최근 업무 문서').click());
  expect(onOpenDocuments).toHaveBeenLastCalledWith({documentId: 'doc_recent'});
});

it('shows unverified model connections and recovery goals as requiring checks', async () => {
  mockPageData(); const original = vi.mocked(api).getMockImplementation()!;
  vi.mocked(api).mockImplementation(async (url, options) => url === '/api/v1/health' ? {...healthy, status: 'unknown'} : original(url, options));
  await act(async () => root.render(React.createElement(OperationsView)));
  expect(host.textContent).toContain('외부 모델 연결 확인 필요');
  expect(host.textContent).toContain('별도 복원 시험 필요');
  expect(host.textContent).not.toContain('Release gate');
});
