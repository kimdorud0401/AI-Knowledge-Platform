import { useState } from 'react';
import { api } from '../api';
import { ErrorNotice, SuccessNotice } from '../components/ui';
import type { Json } from '../types';

export function WikiCategoriesView({ categories, onChanged }: { categories: Json[]; onChanged: () => Promise<void> }) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [editingId, setEditingId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const edit = (category: Json) => {
    setEditingId(String(category.id)); setName(String(category.name)); setDescription(String(category.description || ''));
    setError(''); setNotice('');
  };
  const clear = () => { setEditingId(''); setName(''); setDescription(''); };
  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true); setError(''); setNotice('');
    try {
      await api(`/api/v1/wiki-categories${editingId ? `/${encodeURIComponent(editingId)}` : ''}`, {
        method: editingId ? 'PATCH' : 'POST', body: JSON.stringify({ name, description }),
      });
      await onChanged(); clear(); setNotice(editingId ? '카테고리를 수정했습니다.' : '카테고리를 만들었습니다.');
    } catch (value) { setError(value instanceof Error ? value.message : '카테고리를 저장하지 못했습니다.'); }
    finally { setBusy(false); }
  };
  const remove = async (category: Json) => {
    if (busy || Number(category.page_count || 0) > 0) return;
    setBusy(true); setError(''); setNotice('');
    try {
      await api(`/api/v1/wiki-categories/${encodeURIComponent(String(category.id))}`, { method: 'DELETE' });
      if (editingId === category.id) clear();
      await onChanged(); setNotice('카테고리를 삭제했습니다.');
    } catch (value) { setError(value instanceof Error ? value.message : '카테고리를 삭제하지 못했습니다.'); }
    finally { setBusy(false); }
  };
  return <section className="wiki-category-manager" aria-label="Wiki 카테고리 관리">
    <div className="panel wiki-category-form-panel"><h2>{editingId ? '카테고리 편집' : '카테고리 추가'}</h2>
      <p>예: 제품 안내, 운영 절차, 정책, 프로젝트 기록처럼 Wiki의 목적에 맞게 분류하세요.</p>
      <form onSubmit={(event) => void save(event)}>
        <label>카테고리 이름<input aria-label="카테고리 이름" value={name} maxLength={80} onChange={(event) => setName(event.target.value)} required /></label>
        <label>설명<textarea aria-label="카테고리 설명" value={description} maxLength={2000} rows={3} onChange={(event) => setDescription(event.target.value)} /></label>
        <div className="management-actions"><button className="primary-button" disabled={busy || !name.trim()}>{busy ? '저장 중…' : editingId ? '변경 저장' : '카테고리 만들기'}</button>{editingId && <button type="button" className="outline-button" disabled={busy} onClick={clear}>편집 취소</button>}</div>
      </form>
      {error && <ErrorNotice message={error} />}{notice && <SuccessNotice message={notice} />}
    </div>
    <div className="panel wiki-category-list-panel"><h2>등록된 카테고리 <span>{categories.length}</span></h2>
      {categories.length ? <div className="wiki-category-list" role="list">{categories.map((category) => <article role="listitem" key={String(category.id)}>
        <div><h3>{String(category.name)}</h3><p>{String(category.description || '설명이 없습니다.')}</p><small>Wiki {Number(category.page_count || 0)}개</small></div>
        <div className="management-actions"><button type="button" className="outline-button" disabled={busy} onClick={() => edit(category)}>편집</button><button type="button" className="outline-button danger-button" disabled={busy || Number(category.page_count || 0) > 0} title={Number(category.page_count || 0) ? '먼저 연결된 Wiki의 카테고리를 변경하세요.' : undefined} onClick={() => void remove(category)}>삭제</button></div>
      </article>)}</div> : <p>아직 카테고리가 없습니다. 위에서 새 카테고리를 만들어 업로드와 Wiki 관리에 사용하세요.</p>}
    </div>
  </section>;
}
