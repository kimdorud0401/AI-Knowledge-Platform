import { useEffect, useState } from 'react';
import { api, formatDate } from '../api';
import { Check, LoaderCircle, RefreshCw, ShieldCheck, X } from '../components/icons';
import { Badge, Empty, ErrorNotice, Loading, PageHeading, RefreshButton, SuccessNotice } from '../components/ui';
import type { Approval } from '../types';

function approvalRequestLabel(value?: string): string {
  return value?.toLocaleLowerCase().includes('publish') ? '게시' : value === 'manual' ? '관리 변경' : '도구 실행';
}

function approvalPayload(value: unknown): string {
  if (value == null) return '제공된 내용 없음';
  if (typeof value === 'string') return value;
  return JSON.stringify(value, null, 2);
}

export function ApprovalsView() {
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [total, setTotal] = useState(0);
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [deciding, setDeciding] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const load = async () => {
    setLoading(true);
    setError('');
    try {
      const data = await api<{ total: number; approvals: Approval[] }>('/api/v1/approvals?status=pending');
      setApprovals(data.approvals || []);
      setTotal(data.total ?? data.approvals?.length ?? 0);
    } catch (value: any) {
      setError(value.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void load(); }, []);

  const decide = async (approvalId: string, decision: 'approved' | 'rejected') => {
    if (deciding) return;
    setNotice(''); setDeciding(`${approvalId}:${decision}`);
    setError('');
    try {
      await api<Approval>(`/api/v1/approvals/${encodeURIComponent(approvalId)}/decision`, {
        method: 'POST',
        body: JSON.stringify({ decision, reason: reasons[approvalId]?.trim() || '' }),
      });
      setReasons((current) => { const next = { ...current }; delete next[approvalId]; return next; });
      setNotice(decision === 'approved' ? '요청을 승인했습니다.' : '요청을 반려했습니다.');
      await load();
    } catch (value: any) {
      setError(value.message);
    } finally {
      setDeciding('');
    }
  };

  return <div className="page approvals-page">
    <PageHeading eyebrow="Approval center" title="승인" description="고위험 Tool 실행과 게시 요청의 변경 내용을 검토하고 결정합니다." actions={<RefreshButton onClick={load} loading={loading} disabled={Boolean(deciding)} />} />
    {notice && <SuccessNotice message={notice} />}{error && <ErrorNotice message={error} onRetry={load} />}
    <section className="approval-queue-head"><div><span className="eyebrow">Pending queue</span><h2>검토 대기</h2></div><Badge tone={total ? 'red' : 'green'}>{total}건</Badge></section>
    {loading ? <Loading label="승인 요청을 불러오고 있습니다" /> : error ? null : approvals.length === 0 ? <section className="panel"><Empty icon={ShieldCheck} title="대기 중인 승인이 없습니다" body="새 고위험 실행 또는 게시 요청이 접수되면 이곳에 표시됩니다." /></section> : <section className="approval-list" role="list">
      {approvals.map((approval) => <article className="panel approval-card" role="listitem" data-risk={approval.risk_level.toLocaleUpperCase()} key={approval.id}>
        <div className="approval-card-head"><div className="approval-title"><span className="approval-kind"><ShieldCheck size={17} /></span><div><div className="approval-badges"><Badge tone="violet">{approvalRequestLabel(approval.request_type)}</Badge><Badge tone="red">{approval.risk_level}</Badge></div><h3>{approval.summary}</h3></div></div><code>{approval.id}</code></div>
        <dl className="approval-meta"><div><dt>요청자</dt><dd>{approval.requested_by}</dd></div><div><dt>만료</dt><dd>{formatDate(approval.expires_at, true)}</dd></div><div><dt>요청 유형</dt><dd>{approvalRequestLabel(approval.request_type)}</dd></div></dl>
        <div className="approval-payloads">
          <section><span>변경 내용</span><pre>{approvalPayload(approval.diff)}</pre></section>
          <section><span>실행 미리보기</span><pre>{approvalPayload(approval.preview)}</pre></section>
        </div>
        {approval.can_decide===false?<p>현재 배정된 승인자만 결정할 수 있습니다.</p>:<div className="approval-decision"><label htmlFor={`approval-reason-${approval.id}`}>결정 사유<input disabled={Boolean(deciding)} id={`approval-reason-${approval.id}`} aria-label={`${approval.id} 결정 사유`} value={reasons[approval.id] || ''} onChange={(event) => setReasons((current) => ({ ...current, [approval.id]: event.target.value }))} placeholder="승인 또는 반려 사유를 입력하세요" /></label><div><button className="approval-reject" onClick={() => decide(approval.id, 'rejected')} disabled={Boolean(deciding)}>{deciding === `${approval.id}:rejected` ? <LoaderCircle className="spin" size={16} /> : <X size={16} />} 반려</button><button className="primary-button" onClick={() => decide(approval.id, 'approved')} disabled={Boolean(deciding)}>{deciding === `${approval.id}:approved` ? <LoaderCircle className="spin" size={16} /> : <Check size={16} />} 승인</button></div></div>}
      </article>)}
    </section>}
  </div>;
}
