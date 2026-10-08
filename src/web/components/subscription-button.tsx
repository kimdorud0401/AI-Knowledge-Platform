import { useCallback, useRef, useState } from 'react';
import { api } from '../api';
import { useResource } from '../use-resource';
import { ErrorNotice } from './ui';

export function SubscriptionButton({ type, targetId, keyword }: { type: 'document' | 'entity' | 'topic'; targetId?: string; keyword?: string }) {
  const query = type === 'topic' ? `keyword=${encodeURIComponent(keyword || '')}` : `target_id=${encodeURIComponent(targetId || '')}`;
  const load = useCallback((signal: AbortSignal) => api<{ subscriptions: { id: string }[] }>(`/api/v1/subscriptions?target_type=${type}&${query}`, { signal }), [type, query]);
  const { data, error, loading, reload } = useResource(load);
  const [busy, setBusy] = useState(false), [failure, setFailure] = useState(''), [notice, setNotice] = useState('');
  const pending = useRef(false);
  const current = data?.subscriptions?.[0];
  const toggle = async () => {
    if (pending.current) return; pending.current = true; setBusy(true); setFailure(''); setNotice('');
    try {
      await api(current ? `/api/v1/subscriptions/${current.id}` : '/api/v1/subscriptions', current ? { method: 'DELETE' }
        : { method: 'POST', body: JSON.stringify({ target_type: type, ...(type === 'topic' ? { keyword } : { target_id: targetId }) }) });
      setNotice(current ? '구독을 해지했습니다.' : '변경 사항을 알림함에서 확인할 수 있습니다.'); await reload();
    } catch (value) { setFailure(value instanceof Error ? value.message : '구독을 변경하지 못했습니다.'); }
    finally { pending.current = false; setBusy(false); }
  };
  return <div className="subscription-control">
    <button type="button" className="outline-button" disabled={loading || busy || !!error || (!targetId && !keyword?.trim())} onClick={toggle}>{busy ? '처리 중…' : current ? '구독 해지' : type === 'topic' ? '이 검색어 구독' : '자료 변경 구독'}</button>
    {(error || failure) && <ErrorNotice message={error || failure} onRetry={() => { setFailure(''); void reload(); }} />}
    {notice && <small role="status">{notice}</small>}
  </div>;
}
