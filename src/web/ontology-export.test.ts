// @vitest-environment jsdom
import { File } from 'node:buffer';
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
const reasonRequest = vi.fn(async (_options: RequestInit) => Response.json({
  ontology_version: '2.3', inferred: [], warnings: [], truncated: false,
}));
let root: Root;
let host: HTMLDivElement;
const downloads: string[] = [];
const blobs: Blob[] = [];
const exportRequest = vi.fn(async (_path: string, _options: RequestInit) =>
  Response.json(saved, { headers: { 'content-type': 'application/ld+json' } }));

const preview = {
  package_id: 'B & C', version: '2', preview_id: 'preview-1', source_iri: 'urn:example:HR', source_version: '1.4',
  definitions: { classes: [{ name: 'Staff', description: '직원' }], properties: [], relation_types: [], constraints: [] },
  conflicts: [], unchanged: 1, warnings: ['일부 공리를 제외했습니다.'],
};
const importRequest = vi.fn(async (path: string, _options: RequestInit) =>
  Response.json(path.endsWith('/preview') ? preview : { extension: { status: 'pending_review' } }));

beforeEach(async () => {
  setProfile('reviewer');
  exportRequest.mockClear();
  reasonRequest.mockReset();
  importRequest.mockReset();
  vi.stubGlobal('fetch', async (path: string, options: RequestInit) => {
    if (path === '/api/v1/ontology/reason') return reasonRequest(options);
    if (path.startsWith('/api/v1/ontology/import')) return importRequest(path, options);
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

it('offers separate portable downloads for tenant defaults and the selected active pack', async () => {
  expect(host.textContent).toContain('JSON Schema');
  expect(host.textContent).not.toContain('선택한 팩 복원용');
  await click('테넌트 기본 정의 복원용');
  expect(exportRequest.mock.lastCall?.[0]).toBe('/api/v1/ontology/export?profile=portable');
  await click('인사');
  await click('선택한 팩 복원용');
  expect(exportRequest.mock.lastCall?.[0]).toBe('/api/v1/ontology/export?package_id=B%20%26%20C&profile=portable');
  expect(downloads).toEqual(['ontology-tenant-portable.jsonld', 'ontology-pack-B & C-portable.jsonld']);
});

async function selectFile(text = JSON.stringify(saved)) {
  const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  expect(input).toBeTruthy();
  Object.defineProperty(input, 'files', { configurable: true, value: [new File([text], 'terms.jsonld')] });
  await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
}

it('lets a reviewer inspect the source and proposed additions before submitting the same preview for approval', async () => {
  expect(host.querySelector('input[type="file"]')).toBeNull();
  await click('인사');
  await selectFile();
  await click('가져오기 미리보기');
  const [path, request] = importRequest.mock.calls[0];
  expect(path).toBe('/api/v1/ontology/import/preview');
  expect(request.method).toBe('POST');
  expect(JSON.parse(String(request.body))).toEqual({ package_id: 'B & C', document: saved });
  expect(importRequest).toHaveBeenCalledTimes(1);
  for (const label of ['urn:example:HR', '1.4', '클래스 1', 'Staff', '동일 1', preview.warnings[0]]) {
    expect(host.textContent).toContain(label);
  }
  expect(host.querySelector('details pre')?.textContent).toContain('직원');
  await click('새 정의 반영');
  const [applyPath, apply] = importRequest.mock.calls[1];
  expect(applyPath).toBe('/api/v1/ontology/import');
  expect(apply.method).toBe('POST');
  expect(JSON.parse(String(apply.body))).toEqual({ package_id: 'B & C', document: saved, preview_id: 'preview-1' });
  expect(host.textContent).toContain('승인 대기');
  expect(host.textContent).not.toContain('새 정의 반영');
});

it('blocks submission when names conflict or there is nothing to add', async () => {
  await click('인사');
  await selectFile();
  importRequest.mockResolvedValueOnce(Response.json({ ...preview, conflicts: ['기존 클래스 Person'] }));
  await click('가져오기 미리보기');
  expect(host.textContent).toContain('기존 클래스 Person');
  await click('새 정의 반영');
  importRequest.mockResolvedValueOnce(Response.json({ ...preview, definitions: { ...preview.definitions, classes: [] } }));
  await click('가져오기 미리보기');
  expect(host.textContent).toContain('추가할 정의가 없습니다');
  await click('새 정의 반영');
  expect(importRequest.mock.calls.map(([path]) => path)).toEqual(Array(2).fill('/api/v1/ontology/import/preview'));
});

it('discards late previews when the file or target changes and rejects oversized files locally', async () => {
  await click('인사');
  await selectFile();
  let finish!: (response: Response) => void;
  importRequest.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await click('가져오기 미리보기');
  await selectFile(' '.repeat(2 * 1024 * 1024 + 1));
  await act(async () => finish(Response.json(preview)));
  expect(host.textContent).not.toContain('새 정의 반영');
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('2 MiB');
  await click('가져오기 미리보기');
  expect(importRequest).toHaveBeenCalledTimes(1);
  await selectFile();
  importRequest.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await click('가져오기 미리보기');
  await click('구매');
  await act(async () => finish(Response.json(preview)));
  expect(host.textContent).not.toContain('새 정의 반영');
});

it('requires a fresh preview after a competing change and locks pack selection while applying', async () => {
  await click('인사');
  await selectFile();
  await click('가져오기 미리보기');
  importRequest.mockResolvedValueOnce(Response.json({
    code: 'ONTOLOGY_IMPORT_CONFLICT', detail: '변경 사항과 충돌을 다시 검토하세요.',
  }, { status: 409 }));
  await click('새 정의 반영');
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('다시 미리보기');
  expect(host.textContent).not.toContain('새 정의 반영');
  await click('가져오기 미리보기');
  let finish!: (response: Response) => void;
  importRequest.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await click('새 정의 반영');
  await click('구매');
  expect(host.querySelector<HTMLInputElement>('input[type="file"]')?.disabled).toBe(true);
  await act(async () => finish(Response.json({ extension: { status: 'applied' } })));
  expect(host.textContent).toContain('가져온 정의를 팩에 적용');
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it('analyzes only saved tenant definitions on request when the selected pack is paused', async () => {
  const analysis = host.querySelector('details[aria-label="OWL 2 RL 분석"]');
  expect(analysis?.hasAttribute('open')).toBe(false);
  await act(async () => analysis!.querySelector('summary')!.click());
  expect(analysis!.textContent).not.toContain('선택한 팩 분석');
  expect(reasonRequest).not.toHaveBeenCalled();
  await click('테넌트 기본 정의 분석');
  expect(reasonRequest.mock.calls[0][0]).toMatchObject({ method: 'POST', body: '{}' });
  expect(analysis!.textContent).toContain('새로 추론한 스키마 관계가 없습니다');
  expect(analysis!.textContent).toContain('저장본 v2.3');
});

it('shows new schema implications, warnings and limits separately from verified facts for the active pack', async () => {
  reasonRequest.mockResolvedValueOnce(Response.json({
    ontology_version: '2', inferred: [{ source: 'Graduate', predicate: 'rdfs:subClassOf', target: 'Person' }],
    warnings: ['지원하지 않는 공리가 있습니다.'], truncated: true,
  }));
  await click('인사');
  await click('선택한 팩 분석 · 인사');
  const [request] = reasonRequest.mock.calls[0];
  expect(request.method).toBe('POST');
  expect(JSON.parse(String(request.body))).toEqual({ package_id: 'B & C' });
  const analysis = host.querySelector('details[aria-label="OWL 2 RL 분석"]')!;
  expect(analysis.querySelector('li')?.textContent).toContain('Graduate → 상위 클래스 (rdfs:subClassOf) → Person');
  for (const phrase of ['검증된 사실', '지원하지 않는 공리가 있습니다.', '일부만 표시', '인사 · 저장본 v2']) {
    expect(analysis.textContent).toContain(phrase);
  }
});

it('prevents duplicate analysis and discards the pending analysis when switching packs', async () => {
  let finish!: (response: Response) => void;
  reasonRequest.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await click('인사');
  await click('선택한 팩 분석');
  await click('테넌트 기본 정의 분석');
  expect(reasonRequest).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain('분석 중');
  await click('구매');
  expect(reasonRequest.mock.calls[0][0].signal?.aborted).toBe(true);
  await act(async () => finish(Response.json({ ontology_version: '1', inferred: [], warnings: ['이전 경고'], truncated: false })));
  expect(host.textContent).not.toContain('이전 경고');
});

it.each([[503, 'npm run owl:install'], [403, '권한'], [409, '새로고침'], [422, '10,000'], [500, '다시 시도']] as const)(
  'explains analysis failure %i and clears the error on retry', async (status, guidance) => {
    reasonRequest.mockResolvedValueOnce(Response.json({ detail: 'Internal exception' }, { status }));
    await click('테넌트 기본 정의 분석');
    const alert = host.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain(guidance);
    expect(alert?.textContent).not.toContain('Internal exception');
    await click('테넌트 기본 정의 분석');
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.textContent).toContain('저장본 v2.3');
  },
);
