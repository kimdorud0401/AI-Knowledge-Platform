import { useCallback, useEffect, useRef, useState } from 'react';

/** A page request has one owner; stale responses and unmounted views cannot update it. */
export function useResource<T>(loader: (signal: AbortSignal) => Promise<T>) {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const controller = useRef<AbortController | null>(null);
  const reload = useCallback(async () => {
    controller.current?.abort();
    const request = new AbortController(); controller.current = request;
    setLoading(true); setError('');
    try {
      const result = await loader(request.signal);
      if (!request.signal.aborted) { setData(result); return result; }
    } catch (value) {
      if (!request.signal.aborted) setError(value instanceof Error ? value.message : '정보를 불러오지 못했습니다. 다시 시도하세요.');
    } finally { if (!request.signal.aborted) setLoading(false); }
    return undefined;
  }, [loader]);
  useEffect(() => { void reload(); return () => controller.current?.abort(); }, [reload]);
  return { data, loading, error, reload };
}
