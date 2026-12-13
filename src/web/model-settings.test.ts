// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from './api';
import { ModelSettings } from './components/model-settings';

vi.mock('./api', async original => ({ ...await original<typeof import('./api')>(), api: vi.fn() }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root, host: HTMLDivElement;
beforeEach(() => { vi.mocked(api).mockReset(); host = document.createElement('div'); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
const button = (text: string) => [...host.querySelectorAll('button')].find(node => node.textContent?.trim() === text)!;
const fixture = () => ({ can_manage: true, components: [
  { kind: 'llm', adapter: 'builtin', readiness: 'builtin', settings: { mode: 'server', model_id: null, revision: 2 }, effective_model_id: null },
  { kind: 'embedding', adapter: 'http', readiness: 'configured', settings: { mode: 'model', model_id: 'embed-1', revision: 3 }, effective_model_id: 'embed-1' },
], models: [{ id: 'answer-1', name: '대답 모델', kind: 'llm', status: 'active', health: 'healthy' }, { id: 'embed-1', name: '의미 검색 모델', kind: 'embedding', status: 'active', health: 'healthy' }] });
async function open() { await act(async () => root.render(React.createElement(ModelSettings))); await act(async () => button('모델 선택 설정').click()); }
async function field(label: string, value: string) {
  const node = host.querySelector<HTMLTextAreaElement | HTMLSelectElement>(`[aria-label="${label}"]`)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(node instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLTextAreaElement.prototype, 'value')!.set!.call(node, value);
    node.dispatchEvent(new Event(node instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
}
it('saves only the chosen component with revision and reason and preserves a conflicting edit', async () => {
  vi.mocked(api).mockImplementation(async (_url, options) => { if (options?.method === 'PATCH') throw new Error('다른 창에서 변경되었습니다.'); return fixture(); });
  await open();
  await field('답변 모델 선택 방식', 'model');
  expect(button('답변 모델 저장').disabled).toBe(true);
  await field('답변 모델', 'answer-1'); await field('답변 모델 변경 이유', '답변 생성 모델을 고정합니다.');
  await act(async () => button('답변 모델 저장').click());
  const calls = vi.mocked(api).mock.calls.filter(([, options]) => options?.method === 'PATCH');
  expect(calls).toHaveLength(1); expect(calls[0][0]).toBe('/api/v1/model-settings/llm');
  expect(JSON.parse(String(calls[0][1]?.body))).toEqual({ revision: 2, mode: 'model', model_id: 'answer-1', reason: '답변 생성 모델을 고정합니다.' });
  expect(host.textContent).toContain('다른 창에서 변경되었습니다.');
  expect((host.querySelector('[aria-label="답변 모델"]') as HTMLSelectElement).value).toBe('answer-1');
  expect(host.textContent).toContain('실제 연결 응답과 처리 품질은 아직 확인하지 않았습니다.');
});
it('shows unavailable selections without granting reader write or index controls', async () => {
  const data = fixture(); data.can_manage = false; data.models = [];
  data.components[1].readiness = 'unavailable';
  vi.mocked(api).mockResolvedValue(data); await open();
  expect(host.querySelector('form')).toBeNull(); expect(button('원문 색인 시작')).toBeUndefined();
  expect(host.textContent).toContain('설정 확인 필요');
});
it('probes the saved model revision and distinguishes connectivity from answer quality', async () => {
  vi.mocked(api).mockImplementation(async url => url.endsWith('/test') ? {connection_checked: true, elapsed_ms: 20, checked_at: '2026-10-16T00:00:00Z'} : fixture());
  await open(); await act(async () => button('임베딩 모델 연결 검사').click());
  const call = vi.mocked(api).mock.calls.find(([url]) => url.endsWith('/test'))!;
  expect(call[0]).toBe('/api/v1/model-settings/embedding/test');
  expect(JSON.parse(String(call[1]?.body))).toEqual({revision: 3});
  expect(host.textContent).toContain('응답 형식 확인 완료'); expect(host.textContent).toContain('답변 품질 검수는 별도');
});
it('indexes every page against the same model revision and resets the cursor for a new pass', async () => {
  let page = 0;
  vi.mocked(api).mockImplementation(async (url) => url === '/api/v1/model-settings' ? fixture() : { processed: 5, next_cursor: ++page % 2 ? 'next-fragment' : null });
  await open(); await act(async () => button('원문 색인 시작').click());
  let calls = vi.mocked(api).mock.calls.filter(([url]) => url.endsWith('/embeddings/index'));
  expect(calls).toHaveLength(2);
  expect(JSON.parse(String(calls[0][1]?.body))).toEqual({ limit: 128, model_id: 'embed-1', selection_revision: 3 });
  expect(JSON.parse(String(calls[1][1]?.body))).toMatchObject({ after: 'next-fragment', model_id: 'embed-1', selection_revision: 3 });
  expect(host.textContent).toContain('색인 페이지 확인 완료 · 확인한 원문 조각 10개');
  await act(async () => button('처음부터 다시 색인').click());
  calls = vi.mocked(api).mock.calls.filter(([url]) => url.endsWith('/embeddings/index'));
  expect(calls).toHaveLength(4);
  expect(JSON.parse(String(calls[2][1]?.body)).after).toBeUndefined();
});
it('stops after the current request and can resume from the acknowledged page', async () => {
  let finish: (value: unknown) => void = () => {};
  let page = 0;
  vi.mocked(api).mockImplementation(async url => {
    if (url === '/api/v1/model-settings') return fixture();
    if (++page === 1) return new Promise(resolve => { finish = resolve; });
    return { processed: 2, next_cursor: null };
  });
  await open(); await act(async () => button('원문 색인 시작').click());
  await act(async () => button('현재 요청 후 중단').click());
  await act(async () => finish({ processed: 3, next_cursor: 'next-page' }));
  expect(page).toBe(1); expect(host.textContent).toContain('색인 일시 중단');
  await act(async () => button('색인 계속').click());
  expect(page).toBe(2);
  expect(host.textContent).toContain('확인한 원문 조각 5개');
});
it('keeps a failed page available for retry and never claims index completion on error', async () => {
  vi.mocked(api).mockImplementation(async url => { if (url === '/api/v1/model-settings') return fixture(); throw new Error('모델 설정이 변경되었습니다. 처음부터 색인하세요.'); });
  await open(); await act(async () => button('원문 색인 시작').click());
  expect(host.textContent).toContain('모델 설정이 변경되었습니다.');
  expect(host.textContent).not.toContain('색인 페이지 확인 완료');
  expect(button('원문 색인 시작').disabled).toBe(false);
});
it('loads only the selected local provider and saves its exact model ID with the current revision', async () => {
  const origin = 'http://127.0.0.1:11434';
  vi.mocked(api).mockImplementation(async url => url.endsWith('/local-models') ? {models:['qwen3:4b']} : {...fixture(),local_origins:[origin]});
  await open();
  await field('답변 모델 선택 방식', 'local');
  expect(button('답변 모델 저장').disabled).toBe(true);
  await act(async () => button('모델 목록 불러오기').click());
  const lookup = vi.mocked(api).mock.calls.find(([url]) => url.endsWith('/local-models'))!;
  expect(JSON.parse(String(lookup[1]?.body))).toEqual({origin});
  await field('답변 모델 로컬 ID','qwen3:4b');
  await field('답변 모델 변경 이유','로컬 서버로 변경');
  await act(async () => button('답변 모델 저장').click());
  const call = vi.mocked(api).mock.calls.find(([,options]) => options?.method === 'PATCH')!;
  expect(JSON.parse(String(call[1]?.body))).toEqual({revision:2, mode:'local',local:{origin,model:'qwen3:4b'},reason:'로컬 서버로 변경'});
});
