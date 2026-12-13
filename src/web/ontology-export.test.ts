// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setProfile } from './api';
import { OntologyPacksView } from './views/ontology-packs';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const saved = { '@context': { owl: 'http://www.w3.org/2002/07/owl#' },
  '@graph': [{ '@id': 'urn:example:Staff', '@type': 'owl:Class' }] };
const packs = [
  { id: 'A', name: '구매', status: 'paused', version: '1' },
  { id: 'B & C', name: '인사', status: 'active', version: '2' },
];
let root: Root;
let host: HTMLDivElement;
const downloads: string[] = [];
const blobs: Blob[] = [];
const exportRequest = vi.fn(async (_path: string, _options: RequestInit) =>
  Response.json(saved, { headers: { 'content-type': 'application/ld+json' } }));

beforeEach(async () => {
  setProfile('reviewer');
  exportRequest.mockClear();
  vi.stubGlobal('fetch', async (path: string, options: RequestInit) => {
    if (path.startsWith('/api/v1/ontology/export')) return exportRequest(path, options);
    if (path === '/api/v1/ontology/packs') return Response.json({ packs });
    if (path.startsWith('/api/v1/ontology/extensions')) return Response.json({ extensions: [], versions: [], state: {} });
    if (path === '/api/v1/overview') return Response.json({ collections: [] });
    if (path === '/api/v1/ontology/relation-candidates') return Response.json({ items: [] });
    return Response.json({ classes: ['Person'] });
  });
  vi.stubGlobal('URL', Object.assign(class extends URL {}, {
    createObjectURL(blob: Blob) { blobs.push(blob); return 'blob:ontology'; }, revokeObjectURL: vi.fn(),
  }));
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    if (this.href === 'blob:ontology') downloads.push(this.download);
  });
  host = document.createElement('div');
  root = createRoot(host);
  await act(async () => root.render(React.createElement(OntologyPacksView)));
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  downloads.length = blobs.length = 0;
});

function click(label: string) {
  const button = [...host.querySelectorAll('button')].find(item => item.textContent?.includes(label));
  expect(button, label).toBeDefined();
  return act(async () => button!.click());
}

it('downloads the selected active pack’s saved JSON-LD with the current reviewer credentials', async () => {
  await click('인사');
  await click('선택한 팩 JSON-LD');
  expect(downloads).toHaveLength(1);
  expect(downloads[0]).toMatch(/\.jsonld$/);
  const [path, options] = exportRequest.mock.calls[0];
  expect(path).toBe('/api/v1/ontology/export?package_id=B%20%26%20C');
  expect(new Headers(options.headers).get('x-roles')).toContain('knowledge-curator');
  expect(blobs[0].type).toBe('application/ld+json');
  const reader = new FileReader();
  const text = new Promise<string>((resolve) => { reader.onload = () => resolve(String(reader.result)); });
  reader.readAsText(blobs[0]);
  expect(JSON.parse(await text)).toEqual(saved);
});

it('offers only tenant defaults when the selected pack is paused', async () => {
  expect(host.textContent).not.toContain('선택한 팩 JSON-LD');
  await click('테넌트 기본 정의 JSON-LD');
  expect(exportRequest.mock.lastCall?.[0]).toBe('/api/v1/ontology/export');
  expect(downloads).toEqual(['ontology-tenant.jsonld']);
});

it('explains access denial in Korean without downloading the error response', async () => {
  exportRequest.mockResolvedValueOnce(Response.json({ detail: 'Forbidden' }, { status: 403 }));
  await click('인사');
  await click('선택한 팩 JSON-LD');
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('권한');
  expect(downloads).toHaveLength(0);
});

it('discards a late download after the manager switches packs', async () => {
  let finish!: (response: Response) => void;
  exportRequest.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await click('인사');
  await click('선택한 팩 JSON-LD');
  await click('구매');
  await act(async () => finish(Response.json(saved)));
  expect(downloads).toHaveLength(0);
  expect(host.textContent).not.toContain('선택한 팩 JSON-LD');
});
