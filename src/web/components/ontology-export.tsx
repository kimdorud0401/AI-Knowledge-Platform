import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import { ErrorNotice } from './ui';

export function OntologyExport({ pack, disabled }: { pack?: { id: string; name: string }; disabled: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  async function download(packId?: string, portable = false) {
    let query = packId ? `?package_id=${encodeURIComponent(packId)}` : '';
    if (portable) query += `${query ? '&' : '?'}profile=portable`;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    try {
      const data = await api<unknown>(`/api/v1/ontology/export${query}`, {
        signal: controller.signal, headers: { Accept: 'application/ld+json' },
      });
      if (controller.signal.aborted) return;
      const link = document.createElement('a');
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, portable ? 0 : 2)], { type: 'application/ld+json' }));
      link.href = url;
      const filename = packId ? `ontology-pack-${packId}` : 'ontology-tenant';
      link.download = `${filename}${portable ? '-portable' : ''}.jsonld`;
      try { link.click(); }
      finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
    } catch (value) {
      if (controller.signal.aborted) return;
      setError(value instanceof ApiError && value.status === 403
        ? '내려받기 권한이 없습니다. 지식 검수자 또는 관리자 권한과 컬렉션 접근 권한을 확인하세요.'
        : '정의를 내려받지 못했습니다. 새로고침한 뒤 다시 시도하세요.');
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return <section className="panel ontology-export" aria-label="온톨로지 정의 내보내기">
    <h3>저장된 온톨로지 정의 내보내기</h3>
    <p>다른 RDF 도구에서 읽을 수 있는 JSON-LD 파일입니다. 서버에 저장된 정의와 제약만 포함하며 편집 중인 변경, 개별 사실과 근거 문서는 제외합니다. 일부 규칙의 변환 한계는 파일에서 확인하세요.</p>
    <div className="management-actions">
      {pack && <button type="button" className="outline-button" disabled={disabled || busy} onClick={() => void download(pack.id)}>선택한 팩 JSON-LD 내려받기 · {pack.name}</button>}
      <button type="button" className="outline-button" disabled={disabled || busy} onClick={() => void download()}>테넌트 기본 정의 JSON-LD 내려받기</button>
    </div>
    <p>복원용 JSON-LD에는 표준 그래프에 담기 어려운 사용자 지정 JSON Schema와 제약을 원래 형태로 보존하는 확장 정보가 포함됩니다.</p>
    <div className="management-actions">
      {pack && <button type="button" className="outline-button" disabled={disabled || busy} onClick={() => void download(pack.id, true)}>선택한 팩 복원용 내려받기 · {pack.name}</button>}
      <button type="button" className="outline-button" disabled={disabled || busy} onClick={() => void download(undefined, true)}>테넌트 기본 정의 복원용 내려받기</button>
    </div>
    {!pack && <p>팩 정의는 사용 중인 팩을 선택하면 내려받을 수 있습니다.</p>}
    {busy && <p role="status">저장된 정의를 내려받는 중입니다.</p>}
    {error && <ErrorNotice message={error} />}
  </section>;
}
