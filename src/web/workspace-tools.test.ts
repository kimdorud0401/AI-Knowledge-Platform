// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from './api';
import { GettingStarted, NotificationCenter, QuickLauncher } from './components/workspace-tools';

vi.mock('./api', async (original) => ({ ...await original<typeof import('./api')>(), api: vi.fn() }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.mocked(api).mockReset();
  localStorage.clear();
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
const click = async (selector: string) => { await act(async () => (host.querySelector(selector) as HTMLButtonElement).click()); };
const type = async (value: string) => {
  await act(async () => {
    const input = host.querySelector('input')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
};
const key = async (key: string, target: EventTarget = window, extra = {}) => { await act(async () => { target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ...extra })); }); };

it('launches only supplied permitted menus with keyboard selection', async () => {
  const navigate = vi.fn();
  await act(async () => root.render(React.createElement(QuickLauncher, { items: [{ id: 'home', label: '오늘의 지식' }, { id: 'documents', label: '문서 수집' }], navigate, onSearch: vi.fn() })));
  await key('k', window, { ctrlKey: true });
  expect(host.querySelectorAll('[role="option"]')).toHaveLength(2);
  expect(host.textContent).not.toContain('사용자 관리');
  await key('ArrowUp', host.querySelector('input')!);
  await key('Enter', host.querySelector('input')!);
  expect(navigate).toHaveBeenCalledWith('documents');
  expect(host.querySelector('dialog')).toBeNull();
});

it('submits a trimmed question and does not submit during Korean composition', async () => {
  const search = vi.fn();
  await act(async () => root.render(React.createElement(QuickLauncher, { items: [], navigate: vi.fn(), onSearch: search })));
  await click('[aria-label="빠른 실행 열기"]');
  await type('  보존 기간  ');
  await key('Enter', host.querySelector('input')!, { isComposing: true });
  expect(search).not.toHaveBeenCalled();
  await key('Enter', host.querySelector('input')!);
  expect(search).toHaveBeenCalledWith('보존 기간');
});

it('restores focus when the launcher is dismissed and avoids nested dialogs', async () => {
  await act(async () => root.render(React.createElement(QuickLauncher, { items: [], navigate: vi.fn(), onSearch: vi.fn() })));
  const trigger = host.querySelector('button')!; trigger.focus();
  await click('button');
  await key('k', window, { metaKey: true });
  expect(host.querySelectorAll('dialog')).toHaveLength(1);
  await act(async () => { host.querySelector('dialog')!.dispatchEvent(new Event('cancel', { cancelable: true })); });
  expect(document.activeElement).toBe(trigger);
});

it('opens a notification target through the authenticated resource API', async () => {
  vi.mocked(api).mockImplementation(async (path) => path === '/api/v1/notifications' ? { total: 1, notifications: [{ id: 'n1', change_type: 'document.version.created', target_type: 'document', target_id: 'doc-1', created_at: '2026-09-28T00:00:00Z' }] } : { title: '변경된 정책', fragments: [] });
  await act(async () => root.render(React.createElement(NotificationCenter, { scopeKey: 'employee', view: 'home' })));
  await click('[aria-label="알림 1개 열기"]');
  expect(host.textContent).toContain('문서 새 버전');
  await click('.notification-list button');
  expect(host.querySelector('.resource-dialog')?.textContent).toContain('변경된 정책');
  expect(vi.mocked(api).mock.calls.some(([path]) => path === '/api/v1/documents/doc-1')).toBe(true);
});

it('shows notification failures and recovers using retry', async () => {
  vi.mocked(api).mockRejectedValue(new Error('연결 실패'));
  await act(async () => root.render(React.createElement(NotificationCenter, { scopeKey: 'employee', view: 'home' })));
  await click('.notification-pill');
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('연결 실패');
  vi.mocked(api).mockResolvedValue({ total: 0, notifications: [] });
  await click('[role="alert"] button');
  expect(host.textContent).toContain('새로운 변경 사항이 없습니다');
});

it('can dismiss and restore the guide with a persisted preference', async () => {
  const navigate = vi.fn();
  await act(async () => root.render(React.createElement(GettingStarted, { navigate })));
  await click('.getting-started-steps button');
  expect(navigate).toHaveBeenCalledWith('documents');
  await click('.getting-started-heading button');
  expect(localStorage.getItem('paikp-start-guide-hidden')).toBe('true');
  expect(host.querySelector('section')).toBeNull();
  await click('button');
  expect(host.querySelector('section')).not.toBeNull();
});
