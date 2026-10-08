import { useEffect, useRef, useState } from 'react';
import { api, formatDate } from '../api';
import { ErrorNotice } from './ui';
import type { Json } from '../types';
import './document-version-tools.css';

export function DocumentVersionTools({ document, onUpdated }: { document: Json; onUpdated: (notice: string) => Promise<void> }) {
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [fromVersion, setFromVersion] = useState(String(document.versions[1]?.version || document.current_version));
  const [toVersion, setToVersion] = useState(String(document.current_version));
  const [comparison, setComparison] = useState<Json | null>(null);
  const [comparing, setComparing] = useState(false);
  const pending = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const compareRequest = useRef<AbortController | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; compareRequest.current?.abort(); }; }, []);
  useEffect(() => {
    compareRequest.current?.abort(); setComparison(null); setComparing(false);
    setFromVersion(String(document.versions[1]?.version || document.current_version)); setToVersion(String(document.current_version));
  }, [document.current_version]);
  const update = async () => {
    if (!file || pending.current) return;
    pending.current = true; setBusy(true); setError('');
    const form = new FormData(); form.append('file', file); form.append('base_version', String(document.current_version));
    try {
      const result = await api<Json>(`/api/v1/documents/${document.id}/versions`, { method: 'POST', body: form });
      if (alive.current) {
        setFile(null);
        if (fileInput.current) fileInput.current.value = '';
        await onUpdated(result.status === 'duplicate' ? '이미 반영된 문서 버전입니다.' : `v${result.version}으로 갱신했습니다. 변경된 근거를 사용하는 지식은 재검증 대상으로 표시했습니다.`);
      }
    } catch (value) { if (alive.current) setError(value instanceof Error ? value.message : '문서 갱신에 실패했습니다. 다시 시도하세요.'); }
    finally { pending.current = false; if (alive.current) setBusy(false); }
  };
  const compare = async () => {
    compareRequest.current?.abort(); const controller = new AbortController(); compareRequest.current = controller;
    setComparing(true); setError(''); setComparison(null);
    try {
      const result = await api<Json>('/api/v1/documents/compare', { method: 'POST', signal: controller.signal,
        body: JSON.stringify({ left: { document_id: document.id, version: Number(fromVersion) }, right: { document_id: document.id, version: Number(toVersion) } }) });
      if (!controller.signal.aborted) setComparison(result);
    } catch (value) { if (!controller.signal.aborted) setError(value instanceof Error ? value.message : '버전 비교에 실패했습니다.'); }
    finally { if (!controller.signal.aborted) setComparing(false); }
  };
  return <section className="document-version-tools" aria-label="문서 버전 관리">
    <div className="version-heading"><h3>문서 버전</h3><span>현재 v{document.current_version}</span></div>
    {error && <ErrorNotice message={error} />}
    {document.can_update && <div className="version-update">
      <label>새 버전 파일<input ref={fileInput} aria-label="새 버전 파일" type="file" disabled={busy} onChange={(event) => setFile(event.target.files?.[0] || null)} /></label>
      <p>이 문서의 ID와 이전 버전을 보존합니다. 현재 v{document.current_version}을 기준으로 갱신합니다.</p>
      {file && <button type="button" className="primary-button" disabled={busy} onClick={update}>{busy ? '갱신 중…' : `v${document.current_version + 1}으로 갱신`}</button>}
    </div>}
    {document.versions.length > 1 && <>
      <div className="version-selectors">
        <label>이전 버전<select value={fromVersion} disabled={comparing} onChange={(event) => { setFromVersion(event.target.value); setComparison(null); }}>
          {document.versions.map((version: Json) => <option key={version.id} value={version.version}>v{version.version} · {formatDate(version.created_at)}</option>)}
        </select></label>
        <span aria-hidden="true">→</span>
        <label>비교 버전<select value={toVersion} disabled={comparing} onChange={(event) => { setToVersion(event.target.value); setComparison(null); }}>
          {document.versions.map((version: Json) => <option key={version.id} value={version.version}>v{version.version} · {formatDate(version.created_at)}</option>)}
        </select></label>
      </div>
      <button type="button" className="outline-button" disabled={comparing || fromVersion === toVersion} onClick={compare}>{comparing ? '비교 중…' : '변경 내용 비교'}</button>
    </>}
    {comparison && (comparison.identical ? <p role="status">두 버전의 원문 내용이 같습니다.</p> : <div className="version-diff" aria-label="원문 변경 내용">
      <div className="version-removed"><h4>이전 v{comparison.left.version}</h4><pre>{comparison.diff.removed.join('\n') || '(추가만 있음)'}</pre></div>
      <div className="version-added"><h4>변경 v{comparison.right.version}</h4><pre>{comparison.diff.added.join('\n') || '(삭제만 있음)'}</pre></div>
    </div>)}
    {document.affected_pages?.length > 0 && <div className="version-affected"><h4>이 문서를 근거로 사용하는 지식</h4><ul>
      {document.affected_pages.map((page: Json) => <li key={page.id}>{page.title}<span>{page.stale ? '재검증 필요' : '현재 근거 연결됨'}</span></li>)}
    </ul></div>}
  </section>;
}
