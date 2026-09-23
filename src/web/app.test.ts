// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from './api';
import { App } from './App';
import type { PortalIdentity } from './Portal';

vi.mock('./api', async (original) => ({ ...await original<typeof import('./api')>(), api: vi.fn() }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const AppWithIdentity = App as React.ComponentType<{ identity?: PortalIdentity }>;

let root: Root;
let host: HTMLDivElement;

const pack = {
  id: 'pack-support', name: '고객 지원', description: '지원 지식 어휘', collection_id: null,
  version: '1.0.0', status: 'active', health: 'healthy',
  metrics: { documents: 2, chunks: 4, nodes: 1, edges: 1, definitions: 2, extensions: 1, applied_extensions: 1, pending_extensions: 0, versions: 2 },
  checks: [],
};

function identity(roles: string[]): PortalIdentity {
  return { mode: 'local', offline: true, principal: { displayName: '관리자', roles, email: 'admin@example.test' } };
}

function mockOntologyApi() {
  vi.mocked(api).mockImplementation(async (path) => {
    if (path === '/api/v1/notifications') return { total: 0 };
    if (path.startsWith('/api/v1/ontology/packs')) return { total: 1, packs: [pack] };
    if (path === '/api/v1/overview') return { collections: [] };
    if (path.startsWith('/api/v1/ontology/extensions')) return {
      current_version: '1.0.0', extensions: [], versions: [],
      state: { classes: ['SupportCase'], properties: ['owner'], relation_types: ['ASSIGNED_TO'], constraints: [], tool_aliases: {} },
    };
    return {};
  });
}

beforeEach(() => {
  vi.mocked(api).mockReset();
  window.history.replaceState({}, '', '/#/ontology');
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  window.history.replaceState({}, '', '/');
});

it('opens the ontology pack manager from the main navigation for platform administrators', async () => {
  mockOntologyApi();
  await act(async () => root.render(React.createElement(AppWithIdentity, { identity: identity(['platform-admin']) })));

  const ontologyLink = [...host.querySelectorAll('nav[aria-label="주요 메뉴"] button')]
    .find((button) => button.textContent?.includes('온톨로지 관리'));
  expect(ontologyLink).toBeDefined();
  expect(ontologyLink?.getAttribute('aria-current')).toBe('page');
  expect(host.textContent).toContain('고객 지원');
  expect(host.textContent).toContain('SupportCase');
  expect(vi.mocked(api).mock.calls.some(([path]) => path === '/api/v1/ontology/packs')).toBe(true);
});

it('keeps ontology administration hidden and blocks a direct link for employees', async () => {
  mockOntologyApi();
  await act(async () => root.render(React.createElement(AppWithIdentity, { identity: identity(['employee']) })));

  expect([...host.querySelectorAll('nav button')].some((button) => button.textContent?.includes('온톨로지 관리'))).toBe(false);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('관리자');
  expect(vi.mocked(api).mock.calls.some(([path]) => path === '/api/v1/ontology/packs')).toBe(false);
});

it('refreshes the available pack catalog when returning from management to search', async () => {
  mockOntologyApi();
  await act(async () => root.render(React.createElement(AppWithIdentity, { identity: identity(['platform-admin']) })));
  const before = vi.mocked(api).mock.calls.filter(([path]) => path === '/api/v1/ontology/packs?available=true').length;
  await act(async () => {
    window.history.replaceState({}, '', '/#/search');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
  expect(vi.mocked(api).mock.calls.filter(([path]) => path === '/api/v1/ontology/packs?available=true')).toHaveLength(before + 1);
});

it('keeps skip navigation on the current page and updates the browser title', async () => {
  mockOntologyApi();
  await act(async () => root.render(React.createElement(AppWithIdentity, { identity: identity(['platform-admin']) })));
  expect(document.title).toBe('온톨로지 관리 · PAIKP');
  await act(async () => {
    window.history.replaceState({}, '', '/#main-content');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
  expect(host.querySelector('h1')?.textContent).toBe('온톨로지 관리');
});

it.each(['operations', 'users', 'account'])('explains unavailable direct links to %s without a blank page or privileged request', async (view) => {
  mockOntologyApi();
  window.history.replaceState({}, '', `/#/${view}`);
  await act(async () => root.render(React.createElement(AppWithIdentity, { identity: { ...identity(['employee']), mode: 'oidc' } })));
  expect(host.querySelector('h1')?.textContent).toBe('접근 권한을 확인하세요');
  expect(vi.mocked(api).mock.calls.some(([path]) => path.startsWith('/api/v1/admin/users') || path.startsWith('/api/v1/backups'))).toBe(false);
});
