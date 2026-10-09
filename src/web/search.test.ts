// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from './api';
import { SearchView } from './views/search';
import type { SearchResponse } from '../shared/types';

vi.mock('./api', async (original) => ({ ...await original<typeof import('./api')>(), api: vi.fn() }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const featureApi = vi.fn<typeof api>();
let root: Root;
let host: HTMLDivElement;

function response(title: string, overrides: Partial<SearchResponse> = {}): SearchResponse {
  return {
    query: title, total: 1, results: [{ id: title, type: 'project', title, snippet: '설명', score: 0.03, matchedBy: ['entity'], securityLabel: 'internal', updatedAt: '2026-09-08' }],
    plan: { intent: 'lookup', locale: 'ko-KR', normalizedQuery: title, expandedTerms: [], entityIds: [], routes: [], filters: {} },
    stages: [], correlationId: title, truncated: false, cache: 'miss', ...overrides,
  };
}

function button(text: string): HTMLButtonElement {
  const element = [...host.querySelectorAll('button')].find((item) => item.textContent?.trim() === text);
  if (!element) throw new Error(`Missing button: ${text}`);
  return element;
}
async function click(text: string) { await act(async () => { button(text).click(); }); }
async function submit() { await act(async () => { host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); }); }

beforeEach(async () => {
  featureApi.mockReset();
  vi.mocked(api).mockReset();
  vi.mocked(api).mockImplementation((url, options) => url.startsWith('/api/v1/subscriptions') ? Promise.resolve({ subscriptions: [] }) : featureApi(url, options));
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
  HTMLElement.prototype.scrollIntoView = vi.fn();
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  await act(async () => { root.render(React.createElement(SearchView, { seed: '', onSeedConsumed: () => {} })); });
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

describe('search interactions', () => {
  it('explains a graph candidate limit even when result pagination has ended',async () => {
    const data=response('연결 근거');data.plan.retrievalWarnings=['GRAPH_RETRIEVAL_LIMIT'];
    featureApi.mockResolvedValue(data);
    await click('통합 검색');await submit();
    expect(host.textContent).toContain('그래프 검색 한도에 도달해 일부 근거가 생략');
    expect([...host.querySelectorAll('button')].some(item=>item.textContent==='결과 더 보기')).toBe(false);
  });
  it('starts a fresh search and drops the old cursor when the ontology scope changes', async () => {
    await act(async () => root.render(React.createElement(SearchView, { seed: '', onSeedConsumed: () => {}, ontologyPacks: [{ id: 'pack_2', name: '범위 2', version: '1' }] })));
    featureApi.mockResolvedValueOnce(response('기존 결과', { total: 2, truncated: true, cursor: 'old-cursor' }));
    await click('통합 검색'); await submit();
    featureApi.mockResolvedValueOnce(response('새 범위 결과'));
    const select = host.querySelector<HTMLSelectElement>('[aria-label="검색 지식 영역과 온톨로지 팩"]')!;
    await act(async () => { select.value = 'pack_2'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    const url = String(featureApi.mock.calls[1][0]);
    expect(url).toContain('ontology_package_id=pack_2'); expect(url).not.toContain('cursor=');
    expect(host.textContent).toContain('새 범위 결과'); expect(host.textContent).not.toContain('기존 결과');
  });
  it('runs the chosen filter immediately and shows an actionable empty state', async () => {
    featureApi.mockResolvedValue(response('Atlas', { total: 0, results: [] }));
    await click('통합 검색'); await click('사람');
    expect(String(featureApi.mock.calls[0][0])).toContain('type=person');
    expect(button('사람').getAttribute('aria-pressed')).toBe('true');
    expect(host.textContent).toContain('검색 결과가 없습니다');
    expect(host.textContent).toContain('유형 필터');
  });

  it('ignores an older response even when the transport does not honor cancellation', async () => {
    let resolveOld!: (value: SearchResponse) => void;
    let resolveNew!: (value: SearchResponse) => void;
    featureApi.mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }));
    featureApi.mockImplementationOnce(() => new Promise((resolve) => { resolveNew = resolve; }));
    await click('통합 검색'); await submit(); await click('프로젝트');
    expect(featureApi.mock.calls[0][1]?.signal?.aborted).toBe(true);
    await act(async () => resolveNew(response('최신 결과')));
    await act(async () => resolveOld(response('이전 결과')));
    expect(host.textContent).toContain('최신 결과');
    expect(host.textContent).not.toContain('이전 결과');
  });

  it('clears results and cancels pending work when the mode changes', async () => {
    let resolve!: (value: SearchResponse) => void;
    featureApi.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    await click('통합 검색'); await submit(); await click('AI 질문');
    await act(async () => resolve(response('검색 전용 결과')));
    expect(host.textContent).not.toContain('검색 전용 결과');
    expect(button('근거로 답변').disabled).toBe(false);
  });

  it('retains earlier results on page failure and retries the same cursor', async () => {
    featureApi.mockResolvedValueOnce(response('첫 결과', { total: 2, truncated: true, cursor: 'next-page' }));
    featureApi.mockRejectedValueOnce(new Error('연결 실패'));
    featureApi.mockResolvedValueOnce(response('두 번째 결과', { total: 2 }));
    await click('통합 검색'); await submit(); await click('결과 더 보기');
    expect(host.textContent).toContain('첫 결과'); expect(host.textContent).toContain('연결 실패');
    await click('다시 시도');
    expect(featureApi.mock.calls[2][0]).toBe(featureApi.mock.calls[1][0]);
    expect(host.querySelectorAll('.result-card')).toHaveLength(2);
    expect(host.textContent).toContain('두 번째 결과');
    expect(host.textContent).not.toContain('연결 실패');
    expect(host.textContent).not.toContain('결과 더 보기');
  });

  it('does not show the introductory empty state alongside a request error', async () => {
    featureApi.mockRejectedValueOnce(new Error('서버 연결 실패'));
    await submit();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('서버 연결 실패');
    expect(host.textContent).not.toContain('질문을 시작하세요');
  });

  it('opens the full document, highlights the matching fragment, and restores focus on close', async () => {
    const search = response('문서 결과');
    search.results[0] = { ...search.results[0], type: 'fragment', documentId: 'doc_1', evidence: { evidenceId: 'ev_1', documentId: 'doc_1', documentTitle: '문서 결과', fragmentId: 'frag_1', quote: '발췌', location: '1', resourceUri: 'pkp://document/doc_1', confidence: 1, securityLabel: 'internal' } };
    featureApi.mockResolvedValueOnce(search).mockResolvedValueOnce({ title: '문서 전체', fragments: [{ id: 'frag_1', heading: '원문 절', content: '생략하지 않은 전체 본문', location: '1' }] });
    await click('통합 검색'); await submit();
    const trigger = host.querySelector<HTMLButtonElement>('[aria-label="문서 결과 열기"]')!;
    trigger.focus(); await act(async () => trigger.click());
    expect(featureApi.mock.calls[1][0]).toBe('/api/v1/documents/doc_1');
    expect(host.querySelector('dialog')?.hasAttribute('open')).toBe(true);
    expect(host.querySelector('.resource-fragment-selected')?.textContent).toContain('생략하지 않은 전체 본문');
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="자료 상세 닫기"]')!.click());
    expect(host.querySelector('dialog')).toBeNull(); expect(document.activeElement).toBe(trigger);
  });

  it('shows a recoverable error when opening a resource fails', async () => {
    featureApi.mockResolvedValueOnce(response('프로젝트 결과')).mockRejectedValueOnce(new Error('자료를 열 수 없습니다.')).mockResolvedValueOnce({ name: '프로젝트 상세', summary: '재시도 성공' });
    await click('통합 검색'); await submit();
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="프로젝트 결과 열기"]')!.click());
    expect(host.querySelector('dialog [role="alert"]')?.textContent).toContain('자료를 열 수 없습니다.');
    await click('다시 시도'); expect(host.querySelector('dialog')?.textContent).toContain('재시도 성공');
  });
});
