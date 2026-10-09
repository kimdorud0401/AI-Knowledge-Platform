import { useCallback, useState } from 'react';
import { api, formatDate } from '../api';
import { useResource } from '../use-resource';
import { Badge, ErrorNotice, Loading, SuccessNotice } from './ui';
import type { Json } from '../types';
import './knowledge-changes.css';

const trustNames: Record<string, string> = { unreviewed: '미검토', verified: '출처 검토 완료', disputed: '신뢰 이의 있음' };
const actorNames: Record<string, string> = { human: '사용자', agent: '원격 Agent', connector: '연결기', system: '시스템' };
const originNames: Record<string, string> = { unknown: '미확인', human: '사람이 작성한 원문', ai_generated: 'AI 생성·파생 자료' };
const classNames: Record<string, string> = { unknown: '미분류', primary: '1차 자료', secondary: '2차 자료', personal_note: '개인 메모' };
const dateValue = (value: unknown) => typeof value === 'string' ? value.slice(0, 10) : '';

function ReviewForm({ source, documentId, onSaved }: { source: Json; documentId: string; onSaved: () => Promise<unknown> }) {
  const [form, setForm] = useState({ trust_level: source.trust_level, source_class: source.source_class, content_origin: source.content_origin,
    origin_group: source.origin_group, original_url: source.original_url || '', published_at: dateValue(source.published_at), valid_from: dateValue(source.valid_from), valid_to: dateValue(source.valid_to), reason: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const field = (name: string, value: string) => setForm((current) => ({ ...current, [name]: value }));
  const save = async (event: React.FormEvent) => {
    event.preventDefault(); if (busy) return;
    setBusy(true); setError('');
    try {
      await api(`/api/v1/documents/${documentId}/source-provenance`, { method: 'PATCH', body: JSON.stringify({ ...form, revision: source.revision,
        original_url: form.original_url || null, published_at: form.published_at || null, valid_from: form.valid_from || null, valid_to: form.valid_to || null }) });
      await onSaved();
    } catch (value) { setError(value instanceof Error ? value.message : '출처 검토를 저장하지 못했습니다.'); }
    finally { setBusy(false); }
  };
  return <form className="source-review-form" onSubmit={save}>
    {error && <ErrorNotice message={error} />}
    <p>원문과 발행 주체를 확인한 뒤 기록하세요. 검토된 1차 자료 또는 서로 독립적인 2차 자료 두 곳을 근거로 자동 반영을 판단합니다. 새 문서 버전은 별도로 검토합니다.</p>
    <div className="source-review-grid">
      <label>신뢰 상태<select aria-label="출처 신뢰 상태" value={form.trust_level} disabled={busy} onChange={(event) => field('trust_level', event.target.value)}>{Object.entries(trustNames).map(([key, name]) => <option key={key} value={key}>{name}</option>)}</select></label>
      <label>자료 구분<select aria-label="출처 자료 구분" value={form.source_class} disabled={busy} onChange={(event) => field('source_class', event.target.value)}>{Object.entries(classNames).map(([key, name]) => <option key={key} value={key}>{name}</option>)}</select></label>
      <label>작성 주체<select aria-label="원문 작성 주체" value={form.content_origin} disabled={busy || source.content_origin === 'ai_generated' || source.derived_from?.length > 0} onChange={(event) => field('content_origin', event.target.value)}>{Object.entries(originNames).map(([key, name]) => <option key={key} value={key}>{name}</option>)}</select></label>
      <label>독립 출처 식별자<input aria-label="독립 출처 식별자" value={form.origin_group} required maxLength={300} disabled={busy} onChange={(event) => field('origin_group', event.target.value)} /></label>
    </div>
    <small>같은 발행기관의 복사·재인용 자료에는 동일한 식별자를 사용하세요.</small>
    <label>원문 주소<input aria-label="원문 주소" type="url" value={form.original_url} disabled={busy} placeholder="https://" onChange={(event) => field('original_url', event.target.value)} /></label>
    <div className="source-review-dates">
      <label>발행일<input aria-label="출처 발행일" type="date" value={form.published_at} disabled={busy} onChange={(event) => field('published_at', event.target.value)} /></label>
      <label>유효 시작일<input aria-label="출처 유효 시작일" type="date" value={form.valid_from} disabled={busy} onChange={(event) => field('valid_from', event.target.value)} /></label>
      <label>유효 종료일<input aria-label="출처 유효 종료일" type="date" value={form.valid_to} disabled={busy} onChange={(event) => field('valid_to', event.target.value)} /></label>
    </div>
    <small>유효 종료일 당일부터 자동 반영 근거로 사용하지 않습니다. 알 수 없는 날짜는 비워 두세요.</small>
    <label>판단 근거<textarea aria-label="출처 검토 판단 근거" rows={3} minLength={5} maxLength={2000} required disabled={busy} value={form.reason} onChange={(event) => field('reason', event.target.value)} placeholder="원문·발행 주체를 어떻게 확인했는지 기록하세요." /></label>
    <button type="submit" className="primary-button" disabled={busy || form.reason.trim().length < 5}>{busy ? '저장 중…' : '출처 검토 저장'}</button>
  </form>;
}

export function SourceProvenance({ document }: { document: Json }) {
  const loader = useCallback((signal: AbortSignal) => api<Json>(`/api/v1/documents/${document.id}/source-provenance`, { signal }), [document.id, document.current_version]);
  const { data, loading, error, reload } = useResource(loader);
  const [notice, setNotice] = useState('');
  const source = data?.source;
  return <section className="source-provenance" aria-label="원문 출처와 검토">
    <h3>원문 출처와 검토</h3>
    {loading && <Loading label="원문 출처를 불러오고 있습니다" />}
    {error && <ErrorNotice message={error} onRetry={reload} />}
    {notice && <SuccessNotice message={notice} />}
    {!loading && !error && !source && <p>이 자료에는 출처 기록이 없습니다. 새 버전을 수집하면 출처를 기록할 수 있습니다.</p>}
    {source && <>
      <div className="source-status"><Badge tone={source.trust_level === 'verified' ? 'green' : source.trust_level === 'disputed' ? 'red' : 'amber'}>{trustNames[source.trust_level]}</Badge><span>{classNames[source.source_class]} · {originNames[source.content_origin]}</span></div>
      <dl><dt>수집</dt><dd>{actorNames[source.actor_kind] || source.actor_kind} · {formatDate(source.captured_at, true)}</dd>
        <dt>마지막 검토</dt><dd>{source.reviewed_at ? formatDate(source.reviewed_at, true) : '아직 검토하지 않았습니다'}</dd>
        {source.original_url && <><dt>원문</dt><dd><a href={source.original_url} target="_blank" rel="noreferrer">원문 주소 열기</a></dd></>}
        <dt>원문 해시</dt><dd className="source-hash">{source.original_hash}</dd></dl>
      {source.reviews?.length > 0 && <details className="source-review-history"><summary>최근 출처 검토 이력</summary><ol>{source.reviews.map((review: Json) => <li key={review.id}><p>{review.reason}</p><small>{formatDate(review.created_at, true)} · {review.reviewer_id}</small></li>)}</ol></details>}
      {source.imports?.length > 0 && <details className="source-review-history"><summary>패키지에서 가져온 출처 이력</summary>
        <p>이전 환경의 검토 기록입니다. 현재 환경의 출처 신뢰 상태는 별도로 검토합니다.</p>
        <ol>{source.imports.map((entry: Json) => <li key={`${entry.source_tenant_id}:${entry.package_sha256}`}>
          <p>{trustNames[entry.snapshot?.provenance?.trust_level] || '미검토'} · {entry.source_tenant_id}</p>
          <small>{formatDate(entry.imported_at, true)} · {entry.package_id}</small>
          {entry.snapshot?.reviews?.map((review: Json) => <p key={review.id}>{review.reason} · {review.reviewer_id}</p>)}
        </li>)}</ol>
      </details>}
      {document.can_update && <details><summary>출처 검토·수정</summary><ReviewForm key={source.revision} source={source} documentId={document.id} onSaved={async () => {
        setNotice('출처 검토를 저장했습니다. 기존 자동 반영 지식은 변경된 출처를 다시 검증해야 합니다.'); await reload();
      }} /></details>}
    </>}
  </section>;
}
