// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from './api';
import { DeleteDocumentDialog } from './components/delete-document-dialog';
import { DocumentsView } from './views/documents';
import { DocumentVersionTools } from './components/document-version-tools';
import { GraphView } from './views/graph';

vi.mock('./api', async (original) => ({ ...await original<typeof import('./api')>(), api: vi.fn() }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.mocked(api).mockReset();
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); });
async function render(element: React.ReactElement) { await act(async () => root.render(element)); }
function button(text: string) {
  const result = [...host.querySelectorAll('button')].find((element) => element.textContent?.trim() === text);
  if (!result) throw new Error(`Button not found: ${text}`);
  return result;
}
async function click(text: string) { await act(async () => button(text).click()); }

describe('document lifecycle screens', () => {
  it('uploads files sequentially, reports progress and retries only unfinished files', async () => {
    let fail = true, finish!: (value: unknown) => void;
    const posted: string[] = [];
    vi.mocked(api).mockImplementation(async (path, options) => {
      if (options?.method === 'POST') {
        const name = ((options.body as FormData).get('file') as File).name; posted.push(name);
        if (name === 'one.md') return new Promise(resolve => {finish = resolve;});
        if (fail) throw new Error('임시 처리 오류');
        return {status: 'indexed'};
      }
      return path === '/api/v1/overview' ? {collections: [{id: 'col_1', name: '업무'}], recent_jobs: []} : {documents: [], total: 0};
    });
    await render(React.createElement(DocumentsView)); await click('문서 업로드');
    const input = host.querySelector<HTMLInputElement>('input[type=file]')!;
    Object.defineProperty(input, 'files', {value: [new File(['one'], 'one.md'), new File(['two'], 'two.md')]});
    await act(async () => input.dispatchEvent(new Event('change', {bubbles: true})));
    expect(posted).toEqual(['one.md']); expect(host.textContent).toContain('0/2개 처리');
    await act(async () => finish({status: 'indexed'}));
    expect(posted).toEqual(['one.md', 'two.md']); expect(host.textContent).toContain('미완료 1개');
    fail = false; await click('미완료 1개 다시 업로드');
    expect(posted).toEqual(['one.md', 'two.md', 'two.md']); expect(host.querySelector('[role="alert"]')).toBeNull();
  });
  it('loads a targeted document and filters the requested collection', async () => {
    vi.mocked(api).mockImplementation(async path => {
      if (path === '/api/v1/overview') return {collections: [{id: 'col_target', name: '선택한 문서 모음'}], recent_jobs: []};
      if (path.startsWith('/api/v1/documents?')) return {documents: [], total: 0};
      return {id: 'doc_target', title: '직접 연 문서', current_version: 1, content_hash: 'hash', versions: [], fragments: []};
    });
    await render(React.createElement(DocumentsView, {initialCollectionId: 'col_target', initialDocumentId: 'doc_target'}));
    expect(vi.mocked(api).mock.calls.some(([path]) => path === '/api/v1/documents?collection=col_target')).toBe(true);
    expect(host.querySelector('.detail-drawer h2')?.textContent).toBe('직접 연 문서');
  });
  it('uploads dropped files and prevents the browser from navigating to the file', async () => {
    vi.mocked(api).mockImplementation(async (path, options) => options?.method === 'POST' ? {status: 'indexed'}
      : path === '/api/v1/overview' ? {collections: [{id: 'col_1', name: '업무'}], recent_jobs: []} : {documents: [], total: 0});
    await render(React.createElement(DocumentsView)); await click('문서 업로드');
    const drop = new Event('drop', {bubbles: true, cancelable: true});
    Object.defineProperty(drop, 'dataTransfer', {value: {files: [new File(['source'], 'dropped.md')]}});
    await act(async () => host.querySelector('.drop-zone')!.dispatchEvent(drop));
    expect(drop.defaultPrevented).toBe(true);
    const submitted = vi.mocked(api).mock.calls.find(([, options]) => options?.method === 'POST')!;
    expect(((submitted[1]!.body as FormData).get('file') as File).name).toBe('dropped.md');
    expect(host.textContent).toContain('1개 처리 완료');
  });
  it('submits an explicit base version once and displays changes between the selected source versions', async () => {
    const onUpdated = vi.fn();
    const record = { id: 'doc_version', current_version: 2, can_update: true, versions: [{ id: 'v2', version: 2, created_at: '2026-10-08' }, { id: 'v1', version: 1, created_at: '2026-10-07' }] };
    vi.mocked(api).mockResolvedValueOnce({ left: { version: 1 }, right: { version: 2 }, identical: false, diff: { removed: ['7일'], added: ['14일'] } });
    await render(React.createElement(DocumentVersionTools, { document: record, onUpdated }));
    await click('변경 내용 비교');
    const requestBody = JSON.parse(String(vi.mocked(api).mock.calls[0][1]?.body));
    expect(requestBody).toEqual({ left: { document_id: record.id, version: 1 }, right: { document_id: record.id, version: 2 } });
    expect(host.querySelector('.version-removed')?.textContent).toContain('7일');
    expect(host.querySelector('.version-added')?.textContent).toContain('14일');
    const input = host.querySelector<HTMLInputElement>('input[type=file]')!;
    Object.defineProperty(input, 'files', { value: [new File(['new'], 'updated.md')] });
    await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })));
    let finish!: (value: unknown) => void;
    vi.mocked(api).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await act(async () => { button('v3으로 갱신').click(); button('v3으로 갱신').click(); });
    expect(api).toHaveBeenCalledTimes(2);
    const submitted = vi.mocked(api).mock.calls[1];
    expect(submitted[0]).toBe('/api/v1/documents/doc_version/versions');
    expect((submitted[1]?.body as FormData).get('base_version')).toBe('2');
    await act(async () => finish({ version: 3, status: 'indexed' }));
    expect(onUpdated).toHaveBeenCalledOnce();
  });
  it('cancel never deletes, and confirmation submits only once while pending', async () => {
    const onClose = vi.fn(), onDeleted = vi.fn();
    let finish!: () => void;
    vi.mocked(api).mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    await render(React.createElement(DeleteDocumentDialog, { document: { id: 'doc_1', title: '문서' }, onClose, onDeleted }));
    await click('취소'); expect(onClose).toHaveBeenCalledOnce(); expect(api).not.toHaveBeenCalled();
    await act(async () => { button('삭제 확인').click(); button('삭제 확인').click(); });
    expect(api).toHaveBeenCalledExactlyOnceWith('/api/v1/documents/doc_1', { method: 'DELETE' });
    expect(button('취소').disabled).toBe(true);
    await act(async () => finish()); expect(onDeleted).toHaveBeenCalledOnce();
  });

  it('keeps the confirmation open for legal holds and permits retry after a failure', async () => {
    const onDeleted = vi.fn();
    vi.mocked(api).mockRejectedValueOnce(new ApiError('hold', 409, 'LEGAL_HOLD_ACTIVE')).mockResolvedValueOnce({ status: 'deleted' });
    await render(React.createElement(DeleteDocumentDialog, { document: { id: 'doc_1', title: '문서' }, onClose: vi.fn(), onDeleted }));
    await click('삭제 확인');
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('보존 명령');
    expect(onDeleted).not.toHaveBeenCalled();
    expect(button('삭제 확인').disabled).toBe(false);
    await click('삭제 확인'); expect(onDeleted).toHaveBeenCalledOnce();
  });

  it.each([false, true])('honors server delete capability %s and refreshes after deletion', async (canDelete) => {
    let deleted = false;
    const document = { id: 'doc_1', title: '테스트 문서', author: '작성자', current_version: 1, collection_id: 'col_1', status: 'published', security_label: 'internal', updated_at: '2026-09-22', content_hash: '123456789', versions: [], fragments: [], can_delete: canDelete };
    vi.mocked(api).mockImplementation(async (path, options) => {
      if (options?.method === 'DELETE') { deleted = true; return {}; }
      if (path === '/api/v1/overview') return { collections: [], recent_jobs: [] };
      if (path === '/api/v1/documents') return { total: deleted ? 0 : 1, documents: deleted ? [] : [document] };
      return document;
    });
    await render(React.createElement(DocumentsView));
    await act(async () => host.querySelector<HTMLButtonElement>('.document-table button')!.click());
    expect([...host.querySelectorAll('button')].some((item) => item.textContent === '문서 삭제')).toBe(canDelete);
    if (canDelete) {
      await click('문서 삭제'); await click('삭제 확인');
      expect(host.querySelector('dialog')).toBeNull();
      expect(host.querySelector('.document-table button')).toBeNull();
      expect(host.querySelector('[role="status"]')?.textContent).toContain('삭제');
    }
  });

  it('refreshes an open graph periodically and ignores a superseded response', async () => {
    vi.useFakeTimers();
    let finishOld!: (value: unknown) => void;
    let graphCalls = 0;
    vi.mocked(api).mockImplementation(async (path) => {
      if (path === '/api/v1/entities') return { entities: [] };
      graphCalls++;
      if (graphCalls === 1) return new Promise((resolve) => { finishOld = resolve; });
      return { nodes: [], edges: [] };
    });
    await render(React.createElement(GraphView));
    await click('새로고침');
    await act(async () => finishOld({ nodes: [{ id: 'old', type: 'Document', label: '삭제된 문서', summary: '', securityLabel: 'internal' }], edges: [] }));
    expect(host.textContent).not.toContain('삭제된 문서');
    await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
    expect(graphCalls).toBe(3);
  });
});
