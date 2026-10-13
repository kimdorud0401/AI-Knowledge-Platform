// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from './api';
import { UsersView } from './views/users';
import { AgentConnections } from './components/agent-connections';
vi.mock('./api', async (original) => ({ ...await original<typeof import('./api')>(), api: vi.fn() }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let host: HTMLDivElement, root: Root;
const user = { id: 'u1', email: 'user@example.com', username: 'user', display_name: 'User', roles: ['employee'], collection_ids: ['c1'], project_ids: [], status: 'active', clearance: 'internal', created_at: '2026-10-11' };
const collections = [{ id: 'c1', name: '자료 하나' }, { id: 'c2', name: '자료 둘' }];
beforeEach(() => { vi.mocked(api).mockReset(); host = document.createElement('div'); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
const button = (name: string) => [...host.querySelectorAll('button')].find((node) => node.textContent === name)!;
async function click(name: string) { await act(async () => button(name).click()); }
function mockUsers(ids = user.collection_ids) {
  vi.mocked(api).mockImplementation(async (url, options) => {
    if (options?.method === 'PATCH') return { ...user, ...JSON.parse(String(options.body)) } as any;
    return (url === '/api/v1/admin/users' ? { users: [{ ...user, collection_ids: ids }] } : { collections }) as any;
  });
}
it('shows names and IDs, saves individual and bulk selections, and permits explicit removal of all access', async () => {
  mockUsers(); await act(async () => root.render(React.createElement(UsersView)));
  const boxes = () => [...host.querySelectorAll<HTMLInputElement>('.user-collections input')];
  expect(host.textContent).toContain('자료 하나'); expect(host.textContent).toContain('c2');
  expect(boxes().map((box) => box.checked)).toEqual([true, false]);
  await click('모두 선택'); expect(boxes().every((box) => box.checked)).toBe(true);
  await act(async () => boxes()[0].click()); await click('변경 저장');
  let calls = vi.mocked(api).mock.calls.filter(([, options]) => options?.method === 'PATCH');
  expect(JSON.parse(String(calls[0][1]!.body)).collection_ids).toEqual(['c2']);
  await click('모두 해제'); await click('변경 저장');
  calls = vi.mocked(api).mock.calls.filter(([, options]) => options?.method === 'PATCH');
  expect(JSON.parse(String(calls[1][1]!.body)).collection_ids).toEqual([]);
});
it('preserves existing IDs absent from the catalog until explicitly removed', async () => {
  mockUsers(['legacy']); await act(async () => root.render(React.createElement(UsersView)));
  expect(host.textContent).toContain('목록에 없는 기존 접근 ID: legacy');
  await click('모두 선택'); await click('변경 저장');
  const call = vi.mocked(api).mock.calls.find(([, options]) => options?.method === 'PATCH')!;
  expect(JSON.parse(String(call[1]!.body)).collection_ids).toEqual(['legacy', 'c1', 'c2']);
});
it('blocks editing if the collection catalog fails to load', async () => {
  vi.mocked(api).mockImplementation(async (url) => { if (url === '/api/v1/collections') throw new Error('자료 목록 조회 실패'); return { users: [user] } as any; });
  await act(async () => root.render(React.createElement(UsersView)));
  expect(host.textContent).toContain('자료 목록 조회 실패'); expect(host.querySelector('.user-card')).toBeNull();
});
it('lets Agent users select all or none of their allowed collections', async () => {
  vi.mocked(api).mockResolvedValue({ supported: true, collections, scopes: ['knowledge:read'], endpoint: '/mcp', connections: [] });
  await act(async () => root.render(React.createElement(AgentConnections)));
  const boxes = () => collections.map((item) => host.querySelector<HTMLInputElement>(`[aria-label="${item.name}"]`)!);
  await click('모두 해제'); expect(boxes().every((box) => !box.checked)).toBe(true);
  await click('모두 선택'); expect(boxes().every((box) => box.checked)).toBe(true);
});
it('explains missing access without silently disabling the issuance button', async () => {
  vi.mocked(api).mockResolvedValue({ supported: true, collections: [], scopes: ['knowledge:read'], endpoint: '/mcp', connections: [] });
  await act(async () => root.render(React.createElement(AgentConnections)));
  expect(host.textContent).toContain('접근 가능한 자료가 없습니다'); expect(button('연결 발급').disabled).toBe(false);
});

it('guides missing Agent input, then submits selected access and displays credentials', async () => {
  const data = { supported: true, collections, scopes: ['knowledge:read'], endpoint: '/mcp', connections: [] };
  vi.mocked(api).mockImplementation(async (_url, options) => (options?.method === 'POST'
    ? { access_token: 'test-access', refresh_token: 'test-refresh' } : data) as any);
  await act(async () => root.render(React.createElement(AgentConnections)));
  await click('연결 발급');
  expect(host.textContent).toContain('Agent 이름을 입력하세요');
  const input = host.querySelector<HTMLInputElement>('[aria-label="Agent 이름"]')!;
  expect(document.activeElement).toBe(input);
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '내 MCP'); input.dispatchEvent(new Event('input', { bubbles: true })); });
  await click('모두 해제'); await click('연결 발급');
  expect(host.textContent).toContain('접근할 자료를 1개 이상 선택하세요');
  expect(vi.mocked(api).mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(0);
  await click('모두 선택'); await click('연결 발급');
  const calls = vi.mocked(api).mock.calls.filter(([, options]) => options?.method === 'POST');
  expect(calls).toHaveLength(1);
  expect(JSON.parse(String(calls[0][1]!.body))).toMatchObject({ name: '내 MCP', collection_ids: ['c1', 'c2'], scopes: ['knowledge:read'] });
  expect(host.querySelector<HTMLInputElement>('[aria-label="접근 토큰"]')!.value).toBe('test-access');
});

async function inputValue(label: string, value: string) {
  const input = host.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); });
}
it('copies usable header configuration only on explicit action without exposing the token in preview', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  const data = { supported: true, collections, scopes: ['knowledge:read'], endpoint: 'https://example.test/mcp', connections: [] };
  vi.mocked(api).mockImplementation(async (_url, options) => (options?.method === 'POST'
    ? { access_token: 'test-secret-token', refresh_token: 'test-secret-refresh' } : data) as any);
  await act(async () => root.render(React.createElement(AgentConnections)));
  await inputValue('Agent 이름', 'Pi'); await click('연결 발급');
  const preview = host.querySelector('[aria-label="MCP 설정 미리보기"]')!.textContent!;
  expect(JSON.parse(preview).mcpServers.cratos.headers.Authorization).toBe('Bearer ${CRATOS_ACCESS_TOKEN}');
  expect(host.textContent).not.toContain('test-secret-token');
  expect(writeText).not.toHaveBeenCalled();
  await click('접근 토큰 포함 설정 복사');
  expect(JSON.parse(writeText.mock.calls[0][0]).mcpServers.cratos).toEqual({ url: data.endpoint, headers: { Authorization: 'Bearer test-secret-token' } });
  await click('저장 완료·화면에서 지우기');
  expect(host.querySelector('[aria-label="MCP 설정 미리보기"]')).toBeNull();
});
it('filters collection names and IDs while retaining selections outside the search', async () => {
  vi.mocked(api).mockResolvedValue({ supported: true, collections, scopes: ['knowledge:read'], endpoint: '/mcp', connections: [] });
  await act(async () => root.render(React.createElement(AgentConnections)));
  await click('모두 해제'); await inputValue('자료 검색', 'c2'); await click('검색 결과 선택');
  expect(host.querySelector('[aria-label="자료 하나"]')).toBeNull();
  await inputValue('자료 검색', '자료 하나'); await click('검색 결과 선택'); await inputValue('자료 검색', '');
  expect(collections.every((item) => host.querySelector<HTMLInputElement>(`[aria-label="${item.name}"]`)!.checked)).toBe(true);
});
it('copies only currently allowed permissions from an old connection without mutating it', async () => {
  const connection = { id: 'old', name: 'Old Agent', scopes: ['knowledge:read', 'tasks:execute'], collection_ids: ['c1', 'unavailable'], expires_at: '2099-01-01' };
  vi.mocked(api).mockResolvedValue({ supported: true, collections, scopes: ['knowledge:read'], endpoint: '/mcp', connections: [connection] });
  await act(async () => root.render(React.createElement(AgentConnections)));
  expect(host.textContent).not.toContain('검색·작업 실행');
  await click('이 설정으로 새 연결 준비');
  expect(host.querySelector<HTMLInputElement>('[aria-label="Agent 이름"]')!.value).toBe('Old Agent');
  expect(host.querySelector<HTMLInputElement>('[aria-label="자료 하나"]')!.checked).toBe(true);
  expect(host.querySelector<HTMLInputElement>('[aria-label="자료 둘"]')!.checked).toBe(false);
  expect(host.textContent).toContain('기존 연결은 유지');
  expect(vi.mocked(api).mock.calls.some(([, options]) => options?.method)).toBe(false);
});
it('changes scope presets without adding operations outside the chosen purpose', async () => {
  vi.mocked(api).mockResolvedValue({ supported: true, collections, scopes: ['knowledge:read','documents:write','knowledge:propose','tasks:execute'], endpoint: '/mcp', connections: [] });
  await act(async () => root.render(React.createElement(AgentConnections)));
  await click('문서 수집·제안');
  expect(host.querySelector<HTMLInputElement>('[aria-label="원문 문서 수집·갱신"]')!.checked).toBe(true);
  expect(host.querySelector<HTMLInputElement>('[aria-label="작업 실행·취소"]')!.checked).toBe(false);
  await click('검색·작업 실행');
  expect(host.querySelector<HTMLInputElement>('[aria-label="원문 문서 수집·갱신"]')!.checked).toBe(false);
  expect(host.querySelector<HTMLInputElement>('[aria-label="작업 실행·취소"]')!.checked).toBe(true);
  await click('검색만 허용');
  expect(host.querySelector<HTMLInputElement>('[aria-label="작업 실행·취소"]')!.checked).toBe(false);
});
