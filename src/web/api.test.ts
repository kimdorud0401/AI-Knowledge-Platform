// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from './api';

afterEach(() => vi.unstubAllGlobals());

describe('API transport', () => {
  it.each([
    new Headers({ 'Idempotency-Key': 'same-operation', 'X-Custom': 'value' }),
    [['Idempotency-Key', 'same-operation'], ['X-Custom', 'value']] as [string, string][],
  ])('preserves custom headers and retry keys for every HeadersInit representation', async (headers) => {
    const fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ saved: true }) });
    vi.stubGlobal('fetch', fetch);
    await api('/save', { method: 'POST', headers });
    const sent = fetch.mock.calls[0][1].headers as Headers;
    expect(sent.get('idempotency-key')).toBe('same-operation');
    expect(sent.get('x-custom')).toBe('value');
    expect(sent.get('x-principal-id')).toBe('user_minseo');
  });

  it('lets the browser supply the multipart boundary', async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: true, status: 201, json: async () => ({}) });
    vi.stubGlobal('fetch', fetch);
    await api('/upload', { method: 'POST', body: new FormData() });
    expect(fetch.mock.calls[0][1].headers.has('content-type')).toBe(false);
  });

  it('reports malformed successful responses instead of returning an empty object', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => { throw new SyntaxError('HTML'); } }));
    await expect(api('/search')).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });

  it('preserves server problem details and handles empty success responses', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 403, json: async () => ({ detail: '권한이 없습니다.', code: 'DENIED' }) })
      .mockResolvedValueOnce({ ok: true, status: 204 }));
    await expect(api('/private')).rejects.toEqual(new ApiError('권한이 없습니다.', 403, 'DENIED'));
    await expect(api('/empty')).resolves.toBeUndefined();
  });
});
