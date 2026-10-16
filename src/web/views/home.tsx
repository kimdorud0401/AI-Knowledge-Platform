import React, { useCallback, useState } from 'react';
import type { AccessProfile } from '../api';
import { api, formatDate } from '../api';
import { ArrowRight, ChevronRight, Clock3, FileText, Fingerprint, ShieldCheck, Sparkles } from '../components/icons';
import { Badge, Empty, ErrorNotice, Loading, PageHeading, RefreshButton } from '../components/ui';
import { statusLabels } from '../labels';
import type { Json, View } from '../types';

import { useResource } from '../use-resource';
import { GettingStarted } from '../components/workspace-tools';

export function HomeView({ navigate, onSearch, profile, onOpenDocuments }: { navigate: (view: View) => void; onSearch: (query: string) => void; profile: AccessProfile; onOpenDocuments?: (target: {collectionId?: string; documentId?: string}) => void }) {
  const openDocuments = (target: {collectionId?: string; documentId?: string} = {}) => onOpenDocuments ? onOpenDocuments(target) : navigate('documents');
  const loadHome = useCallback((signal: AbortSignal) => api<Json>('/api/v1/overview', { signal }), [profile]);
  const { data, loading, error, reload } = useResource(loadHome);
  const [query, setQuery] = useState('개인정보 보존 기간과 파기 절차는 어떻게 되나요?');
  const prompts = ['Atlas의 주요 위험은?', '장애 대응 절차를 알려줘', 'Context Pack은 어떻게 권한을 지키나요?'];
  return <div className="page home-page">
    <PageHeading eyebrow="Knowledge" title="오늘의 지식" description="접근 가능한 문서와 최근 지식을 확인하고 질문을 시작합니다." actions={<RefreshButton onClick={reload} loading={loading} />} />
    <GettingStarted navigate={navigate} />
    <section className="home-hero">
      <div className="hero-copy">
        <span className="eyebrow"><span className="live-dot" aria-hidden="true" /> Knowledge snapshot · 현재 접근 범위</span>
        <h2>답보다 먼저,<br /><em>근거를 엽니다.</em></h2>
        <p>질문에서 원문, 결정, 사람과 업무 흐름까지. 지금 접근 가능한 기업 지식을 하나의 맥락으로 확인하세요.</p>
      </div>
      <form className="hero-search" onSubmit={(event) => { event.preventDefault(); onSearch(query); }}>
        <div className="hero-search-label"><Sparkles size={16} /> 근거 기반으로 질문하기 <Badge tone="blue">AI 질문</Badge></div>
        <textarea value={query} onChange={(event) => setQuery(event.target.value)} rows={2} aria-label="질문" />
        <div className="hero-search-foot"><div><ShieldCheck size={14} /> 결과와 개수 모두 현재 권한으로 필터링됩니다</div><button type="submit" disabled={!query.trim()}>근거 찾기 <ArrowRight size={17} /></button></div>
      </form>
      <div className="prompt-row">{prompts.map((prompt) => <button key={prompt} onClick={() => onSearch(prompt)}>{prompt}<ArrowRight size={13} /></button>)}</div>
    </section>

    {error && <ErrorNotice message={error} onRetry={reload} />}
    {!data ? loading && <Loading label="지식 현황을 불러오고 있습니다" /> : <>
      <section className="signal-strip" aria-label="지식 현황">
        <div><span>문서</span><strong>{data.counts.documents}</strong><small>접근 가능</small></div>
        <div><span>근거 조각</span><strong>{data.counts.fragments}</strong><small>역추적 가능</small></div>
        <div><span>연결 Entity</span><strong>{data.counts.entities}</strong><small>현재 Scope</small></div>
        <div className="signal-accent"><span>조회 범위</span><strong>내 권한</strong><small>접근 가능한 지식만 표시</small></div>
      </section>
      <section className="home-grid">
        <div className="panel collection-panel">
          <div className="panel-head"><div><span className="eyebrow">Collections</span><h2>지식이 모이는 곳</h2></div><button className="text-button" onClick={() => openDocuments()}>전체 문서 <ArrowRight size={15} /></button></div>
          <div className="collection-grid">{data.collections.length === 0 && <Empty title="접근 가능한 컬렉션이 없습니다" body="관리자에게 문서 열람 권한을 요청하세요." />}{data.collections.map((collection: Json) => <button key={collection.id} className="collection-card" onClick={() => openDocuments({collectionId: collection.id})} style={{ '--collection': collection.color } as React.CSSProperties}>
            <span className="collection-glyph" aria-hidden="true"><FileText size={20} /></span><div><strong>{collection.name}</strong><p>{collection.description}</p><small>{collection.document_count}개 문서</small></div><ChevronRight size={18} />
          </button>)}</div>
        </div>
        <div className="panel activity-panel">
          <div className="panel-head"><div><span className="eyebrow">Fresh evidence</span><h2>최근 들어온 근거</h2></div><Clock3 size={18} /></div>
          <div className="recent-list">{data.recent_documents.length === 0 && <Empty title="최근 문서가 없습니다" body="문서를 업로드하면 이곳에서 확인할 수 있습니다." />}{data.recent_documents.map((doc: Json) => <button key={doc.id} onClick={() => openDocuments({documentId: doc.id})}>
            <span className={`doc-icon ${doc.source_type}`} aria-hidden="true"><FileText size={17} /></span><span><b>{doc.title}</b><small>{doc.author} · {formatDate(doc.updated_at)}</small></span><Badge tone={doc.security_label === 'public' ? 'green' : 'neutral'}>{statusLabels[doc.security_label]}</Badge>
          </button>)}</div>
        </div>
      </section>
      <section className="trust-rail">
        <div className="trust-title"><Fingerprint size={22} /><div><span className="eyebrow">Trust contract</span><h2>모든 답변은 이 경로를 통과합니다</h2></div></div>
        <div className="trust-steps">
          {['Scope 결정', '병렬 검색', 'ACL 재검증', 'Evidence 구성', '문장별 인용'].map((step, index) => <React.Fragment key={step}><div><span>{index + 1}</span><b>{step}</b></div>{index < 4 && <ChevronRight size={16} />}</React.Fragment>)}
        </div>
      </section>
    </>}
  </div>;
}
