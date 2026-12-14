import React, { useCallback, useState } from 'react';
import type { AccessProfile } from '../api';
import { api, formatDate } from '../api';
import { ArrowRight, ArrowUp, ChevronRight, FileText, Folder, Layers3, Network, Sparkles, Library, RefreshCw, CalendarDays } from '../components/icons';
import { Empty, ErrorNotice, Loading } from '../components/ui';
import { statusLabels } from '../labels';
import type { Json, View } from '../types';

import { useResource } from '../use-resource';
import { GettingStarted } from '../components/workspace-tools';

export function HomeView({ navigate, onSearch, profile, onOpenDocuments }: { navigate: (view: View) => void; onSearch: (query: string) => void; profile: AccessProfile; onOpenDocuments?: (target: {collectionId?: string; documentId?: string}) => void }) {
  const openDocuments = (target: {collectionId?: string; documentId?: string} = {}) => onOpenDocuments ? onOpenDocuments(target) : navigate('documents');
  const loadHome = useCallback((signal: AbortSignal) => api<Json>('/api/v1/overview', { signal }), [profile]);
  const { data, loading, error, reload } = useResource(loadHome);
  const [query, setQuery] = useState('');
  const prompts = ['Atlas의 주요 위험은?', '장애 대응 절차 알려줘', '개인정보 보존 기간은?'];
  const [expanded, setExpanded] = useState(false);
  const counts = data?.counts;
  const collections: Json[] = data?.collections ?? [];
  const recent: Json[] = data?.recent_documents ?? [];
  const metrics = [
    { label: '전체 문서', count: counts?.documents, icon: FileText, action: () => openDocuments() },
    { label: '근거 조각', count: counts?.fragments, icon: Layers3, action: () => navigate('search') },
    { label: '연결 개체', count: counts?.entities, icon: Network, action: () => navigate('graph') },
    { label: '컬렉션', count: collections.length, icon: Library, action: () => openDocuments() },
  ];
  return <div className="page home-page">
    <section className="knowledge-banner">
      <div className="banner-date"><CalendarDays size={15}/>{new Intl.DateTimeFormat('ko-KR', { dateStyle: 'full' }).format(new Date())}</div>
      <h1>오늘의 지식</h1>
      <form onSubmit={event => { event.preventDefault(); if (query.trim()) onSearch(query.trim()); }}>
        <Sparkles size={21}/>
        <input aria-label="질문" placeholder="지식 베이스에 무엇이든 물어보세요" value={query} onChange={event => setQuery(event.target.value)}/>
        <button type="submit" aria-label="근거 찾기" disabled={!query.trim()}><ArrowUp size={21}/></button>
      </form>
      <div className="suggestions">{prompts.map(prompt => <button key={prompt} onClick={() => onSearch(prompt)}>{prompt}</button>)}</div>
    </section>
    {error && <ErrorNotice message={error} onRetry={reload} />}
    {!data ? loading && <Loading label="지식 현황을 불러오고 있습니다" /> : <>
      <section className="overview-counts" aria-label="내 권한으로 볼 수 있는 지식 현황">
        {metrics.map(({ label, count, icon: Icon, action }) => <button key={label} onClick={action}>
          <span><Icon size={21}/></span><div>{label}<strong>{count?.toLocaleString('ko-KR') ?? '—'}</strong></div>
        </button>)}
      </section>
      <div className="overview-grid">
        <section>
          <div className="overview-title"><h2>지식 컬렉션</h2>
            <button onClick={() => openDocuments()}>전체 문서 <ArrowRight size={15}/></button>
          </div>
          <div className="folder-grid">
            {!collections.length && <Empty title="접근 가능한 컬렉션이 없습니다" body="관리자에게 문서 열람 권한을 요청하세요." />}
            {(expanded ? collections : collections.slice(0, 6)).map(collection =>
              <button key={collection.id} className="collection-card" title={collection.description} onClick={() => openDocuments({collectionId: collection.id})}>
                <Folder size={32} strokeWidth={1.2}/><ChevronRight size={16}/>
                <strong>{collection.name}</strong><span>문서 {collection.document_count?.toLocaleString() ?? 0}개</span>
              </button>)}
          </div>
          {collections.length > 6 && <button type="button" className="outline-button wide" onClick={() => setExpanded(!expanded)}>{expanded ? '접기' : `컬렉션 ${collections.length}개 모두 보기`}</button>}
        </section>
        <section>
          <div className="overview-title"><h2>최근 문서</h2>
            <button aria-label="지식 현황 새로 고침" onClick={reload} disabled={loading}><RefreshCw size={16} className={loading ? 'spin' : ''}/></button>
          </div>
          <div className="fresh-docs">
            {!recent.length && <Empty title="최근 문서가 없습니다" body="문서를 업로드하면 이곳에서 확인할 수 있습니다." />}
            {recent.slice(0, 5).map(doc => <button key={doc.id} onClick={() => openDocuments({documentId: doc.id})}>
              <span><FileText size={18}/></span><div><strong>{doc.title}</strong><small>{doc.author} · {formatDate(doc.updated_at)}</small></div>
              <em>{statusLabels[doc.security_label] || doc.security_label}</em>
            </button>)}
          </div>
        </section>
      </div>
    </>}
    <GettingStarted navigate={navigate}/>
  </div>;
}
