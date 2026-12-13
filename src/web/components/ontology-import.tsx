import { useEffect, useRef, useState } from 'react';
import { definitionName } from '../../shared/ontology-graph';
import type { ImportPreview } from '../../shared/ontology-import';
import { api, ApiError } from '../api';
import { ErrorNotice } from './ui';

type Props = {
  pack: { id: string; name: string };
  disabled: boolean;
  onApply: (document: unknown, previewId: string) => Promise<void>;
};

const groups = [
  ['classes', '클래스'], ['properties', '속성'], ['relation_types', '관계 유형'], ['constraints', '제약'],
] as const;

export function OntologyImport({ pack, disabled, onApply }: Props) {
  const [file, setFile] = useState<File>();
  const [review, setReview] = useState<{ document: unknown; preview: ImportPreview }>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const preview = review?.preview;
  const count = preview ? groups.reduce((sum, [key]) => sum + preview.definitions[key].length, 0) : 0;

  function selectFile(next?: File) {
    request.current?.abort();
    setLoading(false);
    setReview(undefined);
    const tooLarge = next && next.size > 2 * 1024 * 1024;
    setFile(tooLarge ? undefined : next);
    setError(tooLarge ? '2 MiB 이하의 파일을 선택하세요.' : '');
  }

  async function inspect() {
    if (!file || loading || disabled) return;
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setLoading(true);
    setError('');
    setReview(undefined);
    try {
      const document: unknown = JSON.parse(await file.text());
      if (signal.aborted) return;
      const result = await api<ImportPreview>('/api/v1/ontology/import/preview', {
        signal, method: 'POST', body: JSON.stringify({ package_id: pack.id, document }),
      });
      if (signal.aborted) return;
      if (result.package_id !== pack.id || !result.preview_id) {
        setError('대상 팩을 확인할 수 없습니다. 새로고침 후 다시 시도하세요.');
        return;
      }
      setReview({ document, preview: result });
    } catch (value) {
      if (signal.aborted) return;
      setError(value instanceof ApiError
        ? value.status === 403 ? '가져오기 권한과 컬렉션 접근 권한을 확인하세요.' : value.message
        : '파일을 읽지 못했습니다. JSON 형식과 연결 상태를 확인하세요.');
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }

  return <section className="panel ontology-import" aria-label="온톨로지 정의 가져오기">
    <h3>정의 가져오기 · {pack.name}</h3>
    <p>저장 전에 새 정의와 변환 경고를 확인하세요. 기존 정의와 도구 별칭은 변경하지 않습니다.</p>
    <div className="management-actions">
      <label>JSON-LD 파일 (최대 2 MiB)
        <input type="file" accept=".jsonld,.json,application/ld+json,application/json" disabled={disabled}
          onChange={event => selectFile(event.target.files?.[0])} />
      </label>
      <button type="button" className="outline-button" disabled={!file || disabled || loading}
        onClick={() => void inspect()}>가져오기 미리보기</button>
    </div>
    {loading && <p role="status">정의를 비교하는 중입니다.</p>}
    {error && <ErrorNotice message={error} />}
    {review && preview && <>
      <p>원본 IRI {preview.source_iri || '미상'} · 원본 버전 {preview.source_version || '미상'}</p>
      <p role="status"><strong>{pack.name} v{preview.version}</strong> · 추가 {count}건 · 동일 {preview.unchanged}건 · 충돌 {preview.conflicts.length}건 · 경고 {preview.warnings.length}건</p>
      {groups.map(([key, label]) => {
        const items = preview.definitions[key];
        return items.length > 0 && <p key={key}><strong>{label} {items.length}건</strong> · {items.slice(0, 5).map(definitionName).join(', ')}{items.length > 5 && ' …'}</p>;
      })}
      {count > 0 && <details><summary>추가할 정의 전체 보기</summary>
        <pre tabIndex={0}>{JSON.stringify(preview.definitions, null, 2)}</pre>
      </details>}
      {preview.warnings.length > 0 && <ul aria-label="변환 경고">{preview.warnings.map((message, index) => <li key={index}>{message}</li>)}</ul>}
      {preview.conflicts.length > 0 ? <>
        <p>이름 충돌을 해결한 뒤 파일을 다시 선택하세요.</p>
        <ul aria-label="이름 충돌">{preview.conflicts.map((message, index) => <li key={index}>{message}</li>)}</ul>
      </> : count === 0 && <p>추가할 정의가 없습니다.</p>}
      <button type="button" className="primary-button" disabled={disabled || count === 0 || preview.conflicts.length > 0}
        onClick={() => { setReview(undefined); void onApply(review.document, preview.preview_id); }}>새 정의 반영</button>
    </>}
  </section>;
}
