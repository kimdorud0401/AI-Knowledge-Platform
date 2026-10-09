// @vitest-environment jsdom
import React, {act} from 'react';
import {createRoot, type Root} from 'react-dom/client';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {api} from './api';
import {PackageTransfer} from './components/package-transfer';

vi.mock('./api', () => ({api: vi.fn(), formatDate: (value: string) => value, formatBytes: (value: number) => `${value} B`}));
let host: HTMLDivElement, root: Root;
beforeEach(() => {vi.clearAllMocks(); (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true; host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);});
afterEach(async () => {await act(async () => root.unmount()); host.remove();});
const button = (text: string) => [...host.querySelectorAll('button')].find(node => node.textContent === text)!;
async function choose(label: string, value: string) {
  const element = host.querySelector<HTMLSelectElement>(`[aria-label="${label}"]`)!;
  await act(async () => {Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(element, value); element.dispatchEvent(new Event('change', {bubbles: true}));});
}
async function open() {await act(async () => root.render(React.createElement(PackageTransfer))); await act(async () => button('이관 설정 열기').click());}
async function file() {
  const input = host.querySelector<HTMLInputElement>('input[type=file]')!;
  Object.defineProperty(input, 'files', {configurable: true, value: [{name: 'knowledge.json', size: 10, text: async () => JSON.stringify({manifest: {package_id: 'pkg1'}, sections: {}})}]});
  await act(async () => input.dispatchEvent(new Event('change', {bubbles: true})));
}
const preview = {package_id: 'pkg1', size_bytes: 100, restricted_documents: 1, conflicts: [], approval_required: false, retained_access_documents: [],
  required_identities: [{source_principal_id: 'source-owner'}, {source_principal_id: 'source-member'}], auth_mode: 'local', destination_accounts: [{id: 'target', display_name: '이관 사용자'}]};
function base(path: string): any {
  if (path === '/api/v1/me') return {principal: {roles: ['admin']}};
  if (path === '/api/v1/packages/access') return {documents: [], auth_mode: 'local', destination_accounts: preview.destination_accounts};
  if (path === '/api/v1/collections') return {collections: [{id: 'collection', name: '연구 자료'}]};
  if (path.endsWith('/preview')) return preview;
  throw new Error(path);
}

it('requires explicit account mapping or denial and safely retries the same import after a lost response', async () => {
  const writes: RequestInit[] = [];
  vi.mocked(api).mockImplementation(async (path, options) => {
    if (path === '/api/v1/packages/import') {writes.push(options!); if (writes.length === 1) throw new Error('응답 연결이 끊겼습니다'); return {status: 'imported'};}
    return base(path);
  });
  await open(); await file();
  expect(button('지식 패키지 가져오기').disabled).toBe(true);
  await choose('source-owner 접근 처리', 'map'); expect(button('지식 패키지 가져오기').disabled).toBe(true);
  await choose('source-owner 대상 계정', 'target'); expect(button('지식 패키지 가져오기').disabled).toBe(true);
  await choose('source-member 접근 처리', 'deny'); expect(button('지식 패키지 가져오기').disabled).toBe(false);
  await act(async () => button('지식 패키지 가져오기').click()); expect(host.textContent).toContain('응답 연결이 끊겼습니다');
  await act(async () => button('지식 패키지 가져오기').click()); expect(writes).toHaveLength(2); expect(writes[1]).toEqual(writes[0]);
  expect(JSON.parse(String(writes[0].body)).identity_mappings).toEqual([{source_principal_id: 'source-owner', destination_principal_id: 'target'}, {source_principal_id: 'source-member', destination_principal_id: null}]);
  expect(host.textContent).toContain('지식 패키지를 가져왔습니다'); expect(button('가져오기 요청 완료').disabled).toBe(true);
});

it('shows approval as pending and does not claim that an overwrite is already imported', async () => {
  vi.mocked(api).mockImplementation(async (path, options) => {
    if (path.endsWith('/preview')) return {...preview, required_identities: [], approval_required: JSON.parse(String(options?.body)).merge_strategy === 'overwrite'};
    if (path === '/api/v1/packages/import') return {status: 'approval_required', approval_id: 'approval1'};
    return base(path);
  });
  await open(); await file(); await choose('기존 항목 처리', 'overwrite');
  expect(button('가져오기 승인 요청')).toBeDefined(); await act(async () => button('가져오기 승인 요청').click());
  expect(host.textContent).toContain('승인 요청 approval1'); expect(host.textContent).not.toContain('지식 패키지를 가져왔습니다');
});

it('revokes an imported identity with its current revision and retains the same request on retry', async () => {
  const writes: RequestInit[] = [];
  const entry = {document_id: 'document1', revision: 3, package_id: 'pkg1', updated_at: '2026-10-09', destination_principals: ['target'],
    source_access: {principals: ['source-owner']}, identity_mappings: [{source_principal_id: 'source-owner', destination_principal_id: 'target'}], identity_realm_matches: true};
  vi.mocked(api).mockImplementation(async (path, options) => {
    if (path === '/api/v1/packages/access') return {...base(path), documents: [entry]};
    if (path === '/api/v1/packages/access/document1') {writes.push(options!); if (writes.length === 1) throw new Error('연결 끊김'); return {revision: 4};}
    return base(path);
  });
  await open(); await choose('source-owner 접근 처리', 'deny');
  const form = host.querySelector<HTMLFormElement>('form')!;
  await act(async () => form.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true})));
  expect(host.textContent).toContain('연결 끊김');
  await act(async () => form.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true})));
  expect(writes[1]).toEqual(writes[0]); expect(JSON.parse(String(writes[0].body))).toEqual({revision: 3, identity_mappings: [{source_principal_id: 'source-owner', destination_principal_id: null}]});
  expect(host.textContent).toContain('이관 문서의 접근 계정을 변경했습니다');
});

it('keeps administrative transfer controls out of non-administrator sessions', async () => {
  vi.mocked(api).mockResolvedValue({principal: {roles: ['employee']}});
  await open(); expect(host.textContent).toContain('관리자 계정에서 사용할 수 있습니다');
  expect(host.querySelector('input[type=file]')).toBeNull(); expect(api).toHaveBeenCalledTimes(1);
});
