import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';

export function DeleteDocumentDialog({ document, onClose, onDeleted }: {
  document: { id: string; title: string };
  onClose: () => void;
  onDeleted: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const previous = window.document.activeElement as HTMLElement | null;
    dialog.current?.showModal();
    return () => { previous?.focus(); };
  }, []);
  async function remove() {
    if (pending.current) return;
    pending.current = true; setBusy(true); setError('');
    try {
      await api(`/api/v1/documents/${encodeURIComponent(document.id)}`, { method: 'DELETE' });
      onDeleted();
    } catch (value) {
      setError(value instanceof ApiError && value.code === 'LEGAL_HOLD_ACTIVE'
        ? '보존 명령이 적용된 문서라 삭제할 수 없습니다.'
        : value instanceof Error ? value.message : '삭제하지 못했습니다. 다시 시도해 주세요.');
    } finally { pending.current = false; setBusy(false); }
  }
  return <dialog ref={dialog} className="document-delete-dialog" aria-labelledby="delete-document-title"
    onCancel={(event) => { event.preventDefault(); if (!pending.current) onClose(); }}>
    <h2 id="delete-document-title">문서를 삭제할까요?</h2>
    <p><strong>{document.title}</strong></p>
    <p>검색 결과와 근거 링크에서 제외하고 관련 지식과 그래프를 갱신합니다. 감사용 원본과 버전 기록은 보관됩니다.</p>
    {error && <p role="alert">{error}</p>}
    <div className="document-delete-actions">
      <button type="button" autoFocus disabled={busy} onClick={onClose}>취소</button>
      <button type="button" className="primary-button" disabled={busy} onClick={() => void remove()}>{busy ? '삭제 중…' : '삭제 확인'}</button>
    </div>
  </dialog>;
}
