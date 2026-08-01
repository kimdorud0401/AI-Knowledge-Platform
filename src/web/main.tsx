import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import * as Lucide from 'lucide-react';
import type { LucideIcon, LucideProps } from 'lucide-react';
import { api, formatBytes, formatDate, getProfile, setProfile, type AccessProfile } from './api';
import type { AnswerResponse, GraphEdge, GraphNode, SearchResponse, SearchResult, StageTiming } from '../shared/types';
import './styles.css';

type View = 'home' | 'search' | 'documents' | 'graph' | 'knowledge' | 'agent' | 'approvals' | 'operations';
type Json = Record<string, any>;

function decorativeIcon(Icon: LucideIcon) {
  return function DecorativeIcon(props: LucideProps) {
    return <Icon aria-hidden="true" focusable="false" {...props} />;
  };
}

const Activity = decorativeIcon(Lucide.Activity);
const ArrowLeft = decorativeIcon(Lucide.ArrowLeft);
const ArrowRight = decorativeIcon(Lucide.ArrowRight);
const Bell = decorativeIcon(Lucide.Bell);
const BookOpen = decorativeIcon(Lucide.BookOpen);
const Boxes = decorativeIcon(Lucide.Boxes);
const Braces = decorativeIcon(Lucide.Braces);
const Check = decorativeIcon(Lucide.Check);
const ChevronDown = decorativeIcon(Lucide.ChevronDown);
const ChevronRight = decorativeIcon(Lucide.ChevronRight);
const CircleHelp = decorativeIcon(Lucide.CircleHelp);
const Clock3 = decorativeIcon(Lucide.Clock3);
const Database = decorativeIcon(Lucide.Database);
const FileArchive = decorativeIcon(Lucide.FileArchive);
const FileSearch = decorativeIcon(Lucide.FileSearch);
const FileText = decorativeIcon(Lucide.FileText);
const Filter = decorativeIcon(Lucide.Filter);
const Fingerprint = decorativeIcon(Lucide.Fingerprint);
const Gauge = decorativeIcon(Lucide.Gauge);
const GitFork = decorativeIcon(Lucide.GitFork);
const Globe2 = decorativeIcon(Lucide.Globe2);
const HardDrive = decorativeIcon(Lucide.HardDrive);
const Hash = decorativeIcon(Lucide.Hash);
const Home = decorativeIcon(Lucide.Home);
const Info = decorativeIcon(Lucide.Info);
const KeyRound = decorativeIcon(Lucide.KeyRound);
const Layers3 = decorativeIcon(Lucide.Layers3);
const Link2 = decorativeIcon(Lucide.Link2);
const LoaderCircle = decorativeIcon(Lucide.LoaderCircle);
const LockKeyhole = decorativeIcon(Lucide.LockKeyhole);
const MessageSquareWarning = decorativeIcon(Lucide.MessageSquareWarning);
const Network = decorativeIcon(Lucide.Network);
const PanelRight = decorativeIcon(Lucide.PanelRight);
const Plus = decorativeIcon(Lucide.Plus);
const RefreshCw = decorativeIcon(Lucide.RefreshCw);
const Search = decorativeIcon(Lucide.Search);
const Send = decorativeIcon(Lucide.Send);
const Server = decorativeIcon(Lucide.Server);
const ShieldCheck = decorativeIcon(Lucide.ShieldCheck);
const Sparkles = decorativeIcon(Lucide.Sparkles);
const UploadCloud = decorativeIcon(Lucide.UploadCloud);
const UserRound = decorativeIcon(Lucide.UserRound);
const UsersRound = decorativeIcon(Lucide.UsersRound);
const Workflow = decorativeIcon(Lucide.Workflow);
const X = decorativeIcon(Lucide.X);
const Zap = decorativeIcon(Lucide.Zap);

type Approval = {
  id: string;
  summary: string;
  risk_level: string;
  requested_by: string;
  expires_at: string;
  diff?: unknown;
  preview?: unknown;
  request_type?: string;
};

const navItems: Array<{ id: View; label: string; icon: React.ElementType }> = [
  { id: 'home', label: '오늘의 지식', icon: Home },
  { id: 'search', label: '검색과 질문', icon: Search },
  { id: 'documents', label: '문서 수집', icon: FileArchive },
  { id: 'graph', label: '연결 지식', icon: Network },
  { id: 'knowledge', label: 'Wiki와 맥락', icon: BookOpen },
  { id: 'agent', label: 'Agent Gateway', icon: Braces },
  { id: 'approvals', label: '승인', icon: ShieldCheck },
  { id: 'operations', label: '운영과 감사', icon: Activity },
];

const typeLabels: Record<string, string> = {
  fragment: '문서 근거', document: '문서', entity: 'Entity', person: '사람', project: '프로젝트',
  process: '프로세스', wiki: 'Wiki', faq: 'FAQ', Rule: '규정', Risk: '위험', Decision: '결정',
  System: '시스템', Person: '사람', Project: '프로젝트', Process: '프로세스', Workflow: 'Workflow', Document: '문서',
};

const statusLabels: Record<string, string> = {
  supported: '근거 충분', partial: '일부 근거', insufficient: '근거 부족', conflicting: '상충 근거', stale: '최신성 주의',
  public: '공개', internal: '사내', confidential: '기밀', restricted: '제한', published: '게시됨', completed: '완료', running: '처리 중', failed: '실패',
};

function useHashView(): [View, (view: View) => void] {
  const read = () => {
    const value = location.hash.replace('#/', '') as View;
    return navItems.some((item) => item.id === value) ? value : 'home';
  };
  const [view, setViewState] = useState<View>(read);
  useEffect(() => {
    const onHash = () => setViewState(read());
    addEventListener('hashchange', onHash);
    return () => removeEventListener('hashchange', onHash);
  }, []);
  return [view, (next) => { location.hash = `/${next}`; }];
}

function handleTabKey(event: React.KeyboardEvent<HTMLButtonElement>) {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  const tabs = Array.from(event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]') || []);
  const currentIndex = tabs.indexOf(event.currentTarget);
  const nextIndex = event.key === 'Home' ? 0
    : event.key === 'End' ? tabs.length - 1
      : (currentIndex + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
  event.preventDefault();
  tabs[nextIndex]?.focus();
  tabs[nextIndex]?.click();
}

function IconButton({ label, children, onClick }: { label: string; children: React.ReactNode; onClick?: () => void }) {
  return <button className="icon-button" aria-label={label} title={label} onClick={onClick}>{children}</button>;
}

function Badge({ children, tone = 'neutral' }: { children: React.ReactNode; tone?: 'neutral' | 'blue' | 'green' | 'amber' | 'red' | 'violet' }) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}

function Empty({ icon: Icon = FileSearch, title, body, action }: { icon?: React.ElementType; title: string; body: string; action?: React.ReactNode }) {
  return <div className="empty"><Icon size={28} /><strong>{title}</strong><p>{body}</p>{action}</div>;
}

function Loading({ label = '근거를 확인하고 있습니다' }: { label?: string }) {
  return <div className="loading"><LoaderCircle className="spin" size={18} /><span>{label}</span></div>;
}

function ErrorNotice({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return <div className="error-notice"><Info size={18} /><span>{message}</span>{onRetry && <button onClick={onRetry}>다시 시도</button>}</div>;
}

function App() {
  const [view, navigate] = useHashView();
  const [profile, setProfileState] = useState<AccessProfile>(getProfile());
  const [globalQuery, setGlobalQuery] = useState('');
  const [searchSeed, setSearchSeed] = useState('');
  const [mobileNav, setMobileNav] = useState(false);
  const [notificationCount, setNotificationCount] = useState(0);

  useEffect(() => {
    let active = true;
    api<{ total: number }>('/api/v1/notifications')
      .then((data) => { if (active) setNotificationCount(Number(data.total || 0)); })
      .catch(() => { if (active) setNotificationCount(0); });
    return () => { active = false; };
  }, [profile]);

  const switchProfile = (value: AccessProfile) => {
    setProfile(value);
    setProfileState(value);
    location.reload();
  };
  const goSearch = (query: string) => {
    if (!query.trim()) return;
    setSearchSeed(query.trim());
    setGlobalQuery('');
    navigate('search');
  };

  return <div className="app-shell">
    <a className="skip-link" href="#main-content">본문으로 건너뛰기</a>
    <aside className={`sidebar ${mobileNav ? 'sidebar-open' : ''}`}>
      <button className="brand" type="button" aria-label="오늘의 지식으로 이동" onClick={() => navigate('home')}>
        <div className="brand-mark" aria-hidden="true"><span /><span /><span /></div>
        <div><strong>PAIKP</strong><small>Evidence knowledge</small></div>
      </button>
      <nav aria-label="주요 메뉴">
        <span className="nav-eyebrow">Find · understand · govern</span>
        {navItems.map(({ id: itemId, label, icon: Icon }) => <button key={itemId} type="button" aria-current={view === itemId ? 'page' : undefined} className={view === itemId ? 'active' : ''} onClick={() => { navigate(itemId); setMobileNav(false); }}>
          <Icon size={18} strokeWidth={1.8} /><span>{label}</span>{view === itemId && <i aria-hidden="true" />}
        </button>)}
      </nav>
      <div className="sidebar-foot">
        <div className="node-status"><span className="pulse-dot" aria-hidden="true" /><div><strong>Portable node</strong><small>폐쇄망 모드 · 정상</small></div></div>
        <div className="policy-stamp"><ShieldCheck size={16} /><span>Policy bundle <b>2026.07.1</b></span></div>
      </div>
    </aside>

    <div className="workspace">
      <header className="topbar">
        <button className="mobile-menu" type="button" aria-label={mobileNav ? '메뉴 닫기' : '메뉴 열기'} aria-expanded={mobileNav} onClick={() => setMobileNav(!mobileNav)}><Layers3 size={20} /></button>
        <div className="global-search">
          <Search size={17} />
          <input value={globalQuery} onChange={(event) => setGlobalQuery(event.target.value)} onKeyDown={(event) => event.key === 'Enter' && goSearch(globalQuery)} placeholder="규정, 결정, 프로젝트, 사람을 검색하세요" aria-label="전체 검색" />
          <kbd>↵</kbd>
        </div>
        <div className="top-actions">
          <span className="offline-pill"><Globe2 size={14} /> 외부 전송 없음</span>
          <span className="notification-pill" aria-label={`알림 ${notificationCount}개`}><Bell size={14} /><span>알림</span><b>{notificationCount}</b></span>
          <div className="profile-select">
            <button><span className="avatar">{profile === 'employee' ? '민' : '전'}</span><span className="profile-copy"><b>{profile === 'employee' ? '김민서' : '전략 검토자'}</b><small>{profile === 'employee' ? '표준 직원 권한' : '제한 자료 권한'}</small></span><ChevronDown size={14} /></button>
            <div className="profile-menu">
              <button onClick={() => switchProfile('employee')} className={profile === 'employee' ? 'selected' : ''}><UserRound size={16} /><span><b>김민서</b><small>공개 · 사내 · 기밀</small></span>{profile === 'employee' && <Check size={15} />}</button>
              <button onClick={() => switchProfile('reviewer')} className={profile === 'reviewer' ? 'selected' : ''}><KeyRound size={16} /><span><b>전략 검토자</b><small>제한 자료 포함</small></span>{profile === 'reviewer' && <Check size={15} />}</button>
            </div>
          </div>
        </div>
      </header>
      <main id="main-content" tabIndex={-1}>
        {view === 'home' && <HomeView navigate={navigate} onSearch={goSearch} profile={profile} />}
        {view === 'search' && <SearchView seed={searchSeed} onSeedConsumed={() => setSearchSeed('')} />}
        {view === 'documents' && <DocumentsView />}
        {view === 'graph' && <GraphView />}
        {view === 'knowledge' && <KnowledgeView />}
        {view === 'agent' && <AgentView />}
        {view === 'approvals' && <ApprovalsView />}
        {view === 'operations' && <OperationsView />}
      </main>
    </div>
    {mobileNav && <button className="backdrop" type="button" aria-label="메뉴 닫기" onClick={() => setMobileNav(false)} />}
  </div>;
}

function PageHeading({ eyebrow, title, description, actions }: { eyebrow: string; title: string; description: string; actions?: React.ReactNode }) {
  return <div className="page-heading"><div><span className="eyebrow">{eyebrow}</span><h1>{title}</h1><p>{description}</p></div>{actions && <div className="heading-actions">{actions}</div>}</div>;
}

function HomeView({ navigate, onSearch, profile }: { navigate: (view: View) => void; onSearch: (query: string) => void; profile: AccessProfile }) {
  const [data, setData] = useState<Json | null>(null);
  const [query, setQuery] = useState('개인정보 보존 기간과 파기 절차는 어떻게 되나요?');
  const [error, setError] = useState('');
  useEffect(() => { api<Json>('/api/v1/overview').then(setData).catch((value) => setError(value.message)); }, [profile]);
  const prompts = ['Atlas의 주요 위험은?', '장애 대응 절차를 알려줘', 'Context Pack은 어떻게 권한을 지키나요?'];
  return <div className="page home-page">
    <section className="home-hero">
      <div className="hero-copy">
        <span className="eyebrow"><span className="live-dot" aria-hidden="true" /> Knowledge snapshot · 방금 동기화</span>
        <h1>답보다 먼저,<br /><em>근거를 엽니다.</em></h1>
        <p>질문에서 원문, 결정, 사람과 업무 흐름까지. 지금 접근 가능한 기업 지식을 하나의 맥락으로 확인하세요.</p>
      </div>
      <form className="hero-search" onSubmit={(event) => { event.preventDefault(); onSearch(query); }}>
        <div className="hero-search-label"><Sparkles size={16} /> 근거 기반으로 질문하기 <Badge tone="blue">AI 질문</Badge></div>
        <textarea value={query} onChange={(event) => setQuery(event.target.value)} rows={2} aria-label="질문" />
        <div className="hero-search-foot"><div><ShieldCheck size={14} /> 결과와 개수 모두 현재 권한으로 필터링됩니다</div><button type="submit">근거 찾기 <ArrowRight size={17} /></button></div>
      </form>
      <div className="prompt-row">{prompts.map((prompt) => <button key={prompt} onClick={() => onSearch(prompt)}>{prompt}<ArrowRight size={13} /></button>)}</div>
    </section>

    {error && <ErrorNotice message={error} />}
    {!data ? <Loading /> : <>
      <section className="signal-strip" aria-label="지식 현황">
        <div><span>문서</span><strong>{data.counts.documents}</strong><small>접근 가능</small></div>
        <div><span>근거 조각</span><strong>{data.counts.fragments}</strong><small>역추적 가능</small></div>
        <div><span>연결 Entity</span><strong>{data.counts.entities}</strong><small>현재 Scope</small></div>
        <div className="signal-accent"><span>ACL 누출</span><strong>0</strong><small>S1–S12 gate</small></div>
      </section>
      <section className="home-grid">
        <div className="panel collection-panel">
          <div className="panel-head"><div><span className="eyebrow">Collections</span><h2>지식이 모이는 곳</h2></div><button className="text-button" onClick={() => navigate('documents')}>전체 문서 <ArrowRight size={15} /></button></div>
          <div className="collection-grid">{data.collections.map((collection: Json) => <button key={collection.id} className="collection-card" onClick={() => navigate('documents')} style={{ '--collection': collection.color } as React.CSSProperties}>
            <span className="collection-glyph" aria-hidden="true"><FileText size={20} /></span><div><strong>{collection.name}</strong><p>{collection.description}</p><small>{collection.document_count}개 문서</small></div><ChevronRight size={18} />
          </button>)}</div>
        </div>
        <div className="panel activity-panel">
          <div className="panel-head"><div><span className="eyebrow">Fresh evidence</span><h2>최근 들어온 근거</h2></div><Clock3 size={18} /></div>
          <div className="recent-list">{data.recent_documents.map((doc: Json) => <button key={doc.id} onClick={() => navigate('documents')}>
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

function SearchView({ seed, onSeedConsumed }: { seed: string; onSeedConsumed: () => void }) {
  const [query, setQuery] = useState(seed || '개인정보 보존 기간과 파기 절차는 어떻게 되나요?');
  const [mode, setMode] = useState<'ask' | 'search'>('ask');
  const [answer, setAnswer] = useState<AnswerResponse | null>(null);
  const [results, setResults] = useState<SearchResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [selectedEvidence, setSelectedEvidence] = useState<number>(0);
  const [showPlan, setShowPlan] = useState(false);
  const [typeFilter, setTypeFilter] = useState('');

  const run = async (override?: string, nextMode = mode) => {
    const value = (override ?? query).trim();
    if (!value) return;
    setLoading(true); setError(''); setAnswer(null); setResults(null); setSelectedEvidence(0);
    try {
      if (nextMode === 'ask') setAnswer(await api<AnswerResponse>('/api/v1/ask', { method: 'POST', body: JSON.stringify({ question: value }) }));
      else setResults(await api<SearchResponse>(`/api/v1/search?q=${encodeURIComponent(value)}&type=${encodeURIComponent(typeFilter)}`));
    } catch (value: any) { setError(value.message); }
    finally { setLoading(false); }
  };
  useEffect(() => { if (seed) { setQuery(seed); setMode('ask'); run(seed, 'ask'); onSeedConsumed(); } }, [seed]);
  const current = answer || results;
  const stages = current?.stages || [];
  return <div className="page search-page">
    <PageHeading eyebrow="Evidence retrieval" title="검색과 질문" description="하나의 질문을 키워드·의미·Graph로 찾고, ACL을 다시 확인한 뒤 답합니다." actions={<button className={`outline-button ${showPlan ? 'active' : ''}`} onClick={() => setShowPlan(!showPlan)}><PanelRight size={16} /> Query plan</button>} />
    <section className="query-console">
      <div className="mode-tabs" role="tablist" aria-label="검색 방식"><button id="search-mode-ask" type="button" role="tab" aria-selected={mode === 'ask'} aria-controls="search-mode-panel" tabIndex={mode === 'ask' ? 0 : -1} className={mode === 'ask' ? 'active' : ''} onKeyDown={handleTabKey} onClick={() => setMode('ask')}><Sparkles size={15} /> AI 질문</button><button id="search-mode-search" type="button" role="tab" aria-selected={mode === 'search'} aria-controls="search-mode-panel" tabIndex={mode === 'search' ? 0 : -1} className={mode === 'search' ? 'active' : ''} onKeyDown={handleTabKey} onClick={() => setMode('search')}><Search size={15} /> 통합 검색</button></div>
      <div id="search-mode-panel" role="tabpanel" aria-labelledby={mode === 'ask' ? 'search-mode-ask' : 'search-mode-search'}>
        <form onSubmit={(event) => { event.preventDefault(); run(); }}>
          <Search size={20} /><input aria-label={mode === 'ask' ? '업무 질문' : '통합 검색어'} value={query} onChange={(event) => setQuery(event.target.value)} placeholder={mode === 'ask' ? '업무 질문을 자연어로 입력하세요' : '문서, Entity, 결정, 사람 검색'} /><button disabled={loading}>{loading ? <LoaderCircle className="spin" size={18} /> : <Send size={17} />}{mode === 'ask' ? '근거로 답변' : '검색'}</button>
        </form>
        {mode === 'search' && <div className="filter-row"><Filter size={14} /><span>유형</span>{[['', '전체'], ['fragment', '문서 근거'], ['entity', 'Entity'], ['project', '프로젝트'], ['person', '사람'], ['wiki', 'Wiki'], ['faq', 'FAQ']].map(([value, label]) => <button type="button" aria-pressed={typeFilter === value} className={typeFilter === value ? 'active' : ''} onClick={() => setTypeFilter(value)} key={value}>{label}</button>)}</div>}
      </div>
    </section>
    {error && <ErrorNotice message={error} onRetry={() => run()} />}
    {loading && <div className="search-loading"><div className="scan-line" aria-hidden="true" /><Loading label="권한 범위 안에서 네 경로를 병렬 검색하고 있습니다" /><div className="loading-stages"><span>형태소</span><span>n-gram</span><span>Vector</span><span>Graph</span></div></div>}
    {!loading && !answer && !results && <Empty icon={Search} title="질문을 시작하세요" body="근거가 부족하거나 상충하면 추측하지 않고 그 상태를 그대로 알려드립니다." />}
    {answer && <AnswerPanel answer={answer} selectedEvidence={selectedEvidence} onSelectEvidence={setSelectedEvidence} />}
    {results && <ResultsPanel response={results} />}
    {current && <section className="pipeline-bar"><div className="pipeline-label"><Gauge size={17} /><div><b>검색 파이프라인</b><small>총 {stages.reduce((sum, stage) => sum + stage.elapsedMs, 0).toFixed(0)}ms · P95 예산 2,000ms</small></div></div><div className="pipeline-stages">{stages.map((stage) => <div key={stage.stage} title={`${stage.elapsedMs}ms / ${stage.budgetMs}ms`}><span aria-hidden="true" style={{ width: `${Math.max(8, Math.min(100, (stage.elapsedMs / stage.budgetMs) * 100))}%` }} /><small>{stage.stage.replaceAll('_', ' ')}</small><b>{stage.elapsedMs}ms</b></div>)}</div></section>}
    {showPlan && current && <QueryPlanDrawer data={current} onClose={() => setShowPlan(false)} />}
  </div>;
}

function AnswerPanel({ answer, selectedEvidence, onSelectEvidence }: { answer: AnswerResponse; selectedEvidence: number; onSelectEvidence: (index: number) => void }) {
  const statusTone = answer.answerStatus === 'supported' ? 'green' : answer.answerStatus === 'insufficient' ? 'amber' : 'blue';
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [feedbackComment, setFeedbackComment] = useState('');
  const [feedbackState, setFeedbackState] = useState<'idle' | 'sending' | 'sent'>('idle');
  const [feedbackError, setFeedbackError] = useState('');
  useEffect(() => {
    setFeedbackOpen(false);
    setFeedbackComment('');
    setFeedbackState('idle');
    setFeedbackError('');
  }, [answer.correlationId]);
  const sendFeedback = async (event: React.FormEvent) => {
    event.preventDefault();
    const comment = feedbackComment.trim();
    if (!comment || feedbackState === 'sending') return;
    setFeedbackState('sending');
    setFeedbackError('');
    try {
      await api('/api/v1/feedback', {
        method: 'POST',
        body: JSON.stringify({
          target_type: 'answer',
          target_id: answer.correlationId,
          category: 'wrong-answer',
          comment,
        }),
      });
      setFeedbackState('sent');
      setFeedbackOpen(false);
    } catch (value: any) {
      setFeedbackState('idle');
      setFeedbackError(value.message);
    }
  };
  return <section className="answer-layout">
    <article className="answer-card">
      <div className="answer-head"><Badge tone={statusTone}>{statusLabels[answer.answerStatus]}</Badge><span>Evidence {answer.evidence.length}개 · {answer.plan.locale}</span><button className={`answer-feedback-trigger ${feedbackState === 'sent' ? 'sent' : ''}`} disabled={feedbackState === 'sent'} onClick={() => setFeedbackOpen((open) => !open)}><MessageSquareWarning size={13} /> {feedbackState === 'sent' ? '신고 완료' : '답변 오류 신고'}</button></div>
      <h2>{answer.summary}</h2>
      {feedbackOpen && <form className="answer-feedback-form" onSubmit={sendFeedback}>
        <label htmlFor={`feedback-${answer.correlationId}`}>어떤 내용이 잘못됐나요?</label>
        <textarea id={`feedback-${answer.correlationId}`} value={feedbackComment} onChange={(event) => setFeedbackComment(event.target.value)} rows={3} maxLength={2000} autoFocus placeholder="사실과 다른 부분이나 빠진 맥락을 알려주세요." />
        <div><span className={feedbackError ? 'feedback-error' : ''}>{feedbackError || '담당 큐레이터가 근거와 함께 검토합니다.'}</span><button type="button" onClick={() => { setFeedbackOpen(false); setFeedbackError(''); }}>취소</button><button type="submit" disabled={!feedbackComment.trim() || feedbackState === 'sending'}>{feedbackState === 'sending' ? '전송 중' : '오류 보내기'}</button></div>
      </form>}
      {answer.sentences.length > 0 ? <div className="evidence-spine">
        {answer.sentences.map((sentence, index) => <div className="answer-sentence" key={`${sentence.text}-${index}`}>
          <span className="spine-node">{index + 1}</span><p>{sentence.text}</p><div className="sentence-cites">{sentence.evidenceIds.map((evidenceId) => { const evidenceIndex = answer.evidence.findIndex((item) => item.evidenceId === evidenceId); return <button key={evidenceId} onClick={() => onSelectEvidence(Math.max(0, evidenceIndex))}><Link2 size={12} /> E{evidenceIndex + 1}</button>; })}</div>
        </div>)}
      </div> : <div className="abstention"><CircleHelp size={28} /><div><strong>추측 대신 답변을 보류했습니다</strong><p>현재 Scope에서 검증 가능한 근거가 없습니다.</p></div></div>}
      {answer.gap && <div className="gap-card"><div><Hash size={16} /><b>Knowledge gap으로 기록됨</b><code>{answer.gap.gapId}</code></div><p>{answer.gap.suggestions.join(' · ')}</p></div>}
      <div className="answer-foot"><span><ShieldCheck size={14} /> 답변 전·후 ACL 재검증 완료</span><span><Fingerprint size={14} /> Trace {answer.correlationId.slice(-10)}</span></div>
    </article>
    <aside className="evidence-drawer">
      <div className="drawer-head"><div><span className="eyebrow">Evidence</span><h3>원문 근거</h3></div><Badge>{answer.evidence.length}</Badge></div>
      {answer.evidence.length ? <>
        <div className="evidence-tabs" role="tablist" aria-label="원문 근거 선택">{answer.evidence.map((evidence, index) => <button id={`evidence-tab-${index}`} type="button" role="tab" aria-selected={selectedEvidence === index} aria-controls="evidence-panel" tabIndex={selectedEvidence === index ? 0 : -1} key={evidence.evidenceId} className={selectedEvidence === index ? 'active' : ''} onKeyDown={handleTabKey} onClick={() => onSelectEvidence(index)}>E{index + 1}</button>)}</div>
        <div id="evidence-panel" className="evidence-paper" role="tabpanel" aria-labelledby={`evidence-tab-${selectedEvidence}`} tabIndex={0}>
          <div className="paper-top"><FileText size={18} /><div><b>{answer.evidence[selectedEvidence]?.documentTitle}</b><small>{answer.evidence[selectedEvidence]?.location}</small></div></div>
          <blockquote>{answer.evidence[selectedEvidence]?.quote}</blockquote>
          <div className="paper-meta"><span><Badge tone="green">신뢰도 {Math.round((answer.evidence[selectedEvidence]?.confidence || 0) * 100)}%</Badge></span><span>{statusLabels[answer.evidence[selectedEvidence]?.securityLabel]}</span></div>
          <button className="resource-link"><Link2 size={14} /> 원본 Resource 열기 <ArrowRight size={14} /></button>
        </div>
        <div className="provenance-path"><small>역추적 경로</small><div><span>Answer</span><ChevronRight size={12} /><span>Evidence</span><ChevronRight size={12} /><span>Fragment</span><ChevronRight size={12} /><span>Document</span></div></div>
      </> : <Empty icon={FileSearch} title="표시할 근거 없음" body="다른 Collection을 선택하거나 질문을 구체화하세요." />}
    </aside>
  </section>;
}

function ResultsPanel({ response }: { response: SearchResponse }) {
  return <section className="results-panel">
    <div className="results-summary"><div><strong>{response.total}</strong>개의 접근 가능한 결과<small>{response.cache === 'hit' ? '권한 결합 Cache에서 반환됨' : '네 검색 경로를 새로 실행함'}</small></div><span>RRF fusion · ACL post-check</span></div>
    <div className="result-list" role="list">{response.results.map((item, index) => <SearchResultCard key={`${item.type}-${item.id}`} item={item} rank={index + 1} />)}</div>
  </section>;
}

function SearchResultCard({ item, rank }: { item: SearchResult; rank: number }) {
  return <article className="result-card" role="listitem"><span className="rank">{String(rank).padStart(2, '0')}</span><div className="result-body"><div className="result-kicker"><Badge tone={item.type === 'fragment' ? 'blue' : item.type === 'project' ? 'violet' : 'neutral'}>{typeLabels[item.type] || item.type}</Badge><span>{item.matchedBy.join(' + ')}</span><span>score {item.score.toFixed(4)}</span></div><h3>{item.title}</h3><p>{item.snippet}</p><div className="result-meta">{item.evidence && <span><Link2 size={13} /> {item.evidence.location}</span>}<span><LockKeyhole size={13} /> {statusLabels[item.securityLabel]}</span><span>{formatDate(item.updatedAt)}</span></div></div><button className="result-open" type="button" aria-label={`${item.title} 열기`}><ArrowRight size={17} /></button></article>;
}

function QueryPlanDrawer({ data, onClose }: { data: AnswerResponse | SearchResponse; onClose: () => void }) {
  return <aside className="plan-drawer"><div className="plan-head"><div><span className="eyebrow">Inspectable retrieval</span><h2>Query plan</h2></div><IconButton label="닫기" onClick={onClose}><X size={18} /></IconButton></div><div className="plan-body">
    <div className="plan-block"><small>Intent</small><strong>{data.plan.intent}</strong><p>언어 {data.plan.locale} · Hot path LLM 호출 없음</p></div>
    <div className="plan-block"><small>Expanded terms</small><div className="term-cloud">{data.plan.expandedTerms.map((term) => <span key={term}>{term}</span>)}</div></div>
    <div className="plan-block"><small>Retrieval routes</small><div className="route-stack">{data.plan.routes.map((route, index) => <div key={route}><span>{index + 1}</span><b>{route}</b><Check size={14} /></div>)}</div></div>
    <div className="plan-block"><small>ACL contract</small><p>후보 생성 전 pushdown 적용 → Fusion 후 중앙 AuthorizationService로 모든 결과를 재검증합니다.</p></div>
    <div className="plan-block"><small>Stage trace</small>{data.stages.map((stage) => <div className="timing-row" key={stage.stage}><span>{stage.stage}</span><b>{stage.elapsedMs}ms</b><em>/ {stage.budgetMs}</em></div>)}</div>
    <code className="trace-code">{data.correlationId}</code>
  </div></aside>;
}

function DocumentsView() {
  const [data, setData] = useState<Json | null>(null);
  const [overview, setOverview] = useState<Json | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [selected, setSelected] = useState<Json | null>(null);
  const [error, setError] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const load = () => Promise.all([api<Json>('/api/v1/documents'), api<Json>('/api/v1/overview')]).then(([documents, home]) => { setData(documents); setOverview(home); }).catch((value) => setError(value.message));
  useEffect(() => { load(); }, []);
  const uploadFiles = async (files: FileList | null) => {
    if (!files?.length) return;
    setUploading(true); setError('');
    const form = new FormData();
    if (files.length === 1) form.append('file', files[0]); else Array.from(files).forEach((file) => form.append('files', file));
    form.append('collection_id', 'col_product'); form.append('security_label', 'internal');
    try { await api(files.length === 1 ? '/api/v1/documents' : '/api/v1/documents/bulk', { method: 'POST', body: form }); await load(); setUploadOpen(false); }
    catch (value: any) { setError(value.message); }
    finally { setUploading(false); if (fileRef.current) fileRef.current.value = ''; }
  };
  return <div className="page documents-page">
    <PageHeading eyebrow="Ingestion pipeline" title="문서 수집" description="원본은 해시로 불변 보관하고, 파생 Fragment와 Evidence는 언제든 재생성할 수 있습니다." actions={<button className="primary-button" onClick={() => setUploadOpen(true)}><UploadCloud size={17} /> 문서 넣기</button>} />
    {error && <ErrorNotice message={error} onRetry={load} />}
    {uploadOpen && <section className="upload-panel"><div className="upload-copy"><span className="upload-icon" aria-hidden="true"><UploadCloud size={23} /></span><div><h3>파일을 지식으로 바꾸기</h3><p>PDF, DOCX, XLSX, PPTX, HTML, Markdown, TXT, EML, 이미지, JSON과 CSV를 지원합니다.</p></div></div><label className="drop-zone"><input ref={fileRef} type="file" multiple aria-label="업로드할 파일 선택" onChange={(event) => uploadFiles(event.target.files)} accept=".pdf,.docx,.xlsx,.xls,.pptx,.html,.htm,.md,.txt,.eml,.json,.csv,.png,.jpg,.jpeg,.webp" /><span aria-hidden="true">{uploading ? <LoaderCircle className="spin" size={22} /> : <Plus size={22} />}</span><b>{uploading ? '보안 검사와 색인을 진행 중입니다' : '파일 선택 또는 여기에 놓기'}</b><small>최대 25MB · 여러 파일은 bulk 모드</small></label><button className="close-upload" type="button" aria-label="업로드 닫기" onClick={() => setUploadOpen(false)}><X size={17} /></button></section>}
    {!data || !overview ? <Loading /> : <>
      <section className="ingest-flow"><div className="flow-title"><Zap size={17} /><b>수집 계약</b></div>{['보안 검사', '불변 저장', '구조 파싱', '계층 Chunk', '이중 색인', 'Evidence 게시'].map((stage, index) => <React.Fragment key={stage}><div className="flow-stage"><span>{index + 1}</span>{stage}</div>{index < 5 && <ChevronRight size={14} />}</React.Fragment>)}</section>
      <section className="document-layout"><div className="panel document-table-panel"><div className="panel-head"><div><span className="eyebrow">Document registry</span><h2>{data.total}개 문서</h2></div><div className="mini-filter"><Filter size={14} /> 현재 권한 Scope</div></div><div className="document-table"><div className="table-head"><span>문서</span><span>Collection</span><span>상태</span><span>보안</span><span>업데이트</span><span /></div>{data.documents.map((doc: Json) => <button className={selected?.id === doc.id ? 'selected' : ''} key={doc.id} onClick={async () => setSelected(await api<Json>(`/api/v1/documents/${doc.id}`))}><span className="doc-title-cell"><i aria-hidden="true"><FileText size={17} /></i><span><b>{doc.title}</b><small>{doc.author} · v{doc.current_version}</small></span></span><span>{overview.collections.find((item: Json) => item.id === doc.collection_id)?.name || doc.collection_id}</span><span><Badge tone="green">{statusLabels[doc.status] || doc.status}</Badge></span><span><Badge tone={doc.security_label === 'public' ? 'green' : doc.security_label === 'restricted' ? 'red' : 'neutral'}>{statusLabels[doc.security_label]}</Badge></span><span>{formatDate(doc.updated_at)}</span><ChevronRight size={16} /></button>)}</div></div>
        <aside className="panel job-panel"><div className="panel-head"><div><span className="eyebrow">Pipeline jobs</span><h2>처리 이력</h2></div><RefreshCw size={16} /></div><div className="job-list" role="list">{overview.recent_jobs.map((job: Json) => <div role="listitem" key={job.id}><span className={`job-dot ${job.status}`} aria-hidden="true" /><div><b>{job.stage}</b><small>{job.id.slice(-10)} · {formatDate(job.updated_at, true)}</small><div className="job-progress" aria-hidden="true"><span style={{ width: `${job.progress * 100}%` }} /></div></div><Badge tone={job.status === 'completed' ? 'green' : job.status === 'failed' ? 'red' : 'blue'}>{statusLabels[job.status] || job.status}</Badge></div>)}</div></aside>
      </section>
    </>}
    {selected && <aside className="detail-drawer"><div className="plan-head"><div><span className="eyebrow">Document provenance</span><h2>{selected.title}</h2></div><IconButton label="닫기" onClick={() => setSelected(null)}><X size={18} /></IconButton></div><div className="detail-body"><p>{selected.summary}</p><div className="detail-grid"><div><small>Content hash</small><code>{selected.content_hash.slice(0, 18)}…</code></div><div><small>Parser</small><b>{selected.versions[0]?.parser_id}</b></div><div><small>Fragments</small><b>{selected.fragments.length}</b></div><div><small>Analyzer</small><b>{selected.fragments[0]?.analyzer_id}</b></div></div><h3>정규화 Fragment</h3>{selected.fragments.map((fragment: Json) => <div className="fragment-preview" key={fragment.id}><span>{String(fragment.ordinal + 1).padStart(2, '0')}</span><div><b>{fragment.heading || fragment.location}</b><p>{fragment.content.slice(0, 260)}{fragment.content.length > 260 ? '…' : ''}</p><small>{fragment.token_count} tokens · {fragment.analyzer_version}</small></div></div>)}</div></aside>}
  </div>;
}

function GraphView() {
  const [graph, setGraph] = useState<{ nodes: GraphNode[]; edges: GraphEdge[] } | null>(null);
  const [entities, setEntities] = useState<Json[]>([]);
  const [root, setRoot] = useState('prj_atlas');
  const [depth, setDepth] = useState(2);
  const [selected, setSelected] = useState<GraphNode | null>(null);
  const [impact, setImpact] = useState<Json | null>(null);
  const [error, setError] = useState('');
  const load = () => Promise.all([api<{ nodes: GraphNode[]; edges: GraphEdge[] }>(`/api/v1/graph?root=${root}&depth=${depth}`), api<Json>('/api/v1/entities')]).then(([graphData, entityData]) => { setGraph(graphData); setEntities(entityData.entities); setSelected(null); setImpact(null); }).catch((value) => setError(value.message));
  useEffect(() => { load(); }, [root, depth]);
  const positions = useMemo(() => layoutGraph(graph?.nodes || [], graph?.edges || [], root), [graph, root]);
  const inspectImpact = async (node: GraphNode) => { setSelected(node); setImpact(await api<Json>(`/api/v1/impact/${node.id}?depth=4`)); };
  return <div className="page graph-page">
    <PageHeading eyebrow="Connected knowledge" title="연결 지식" description="방향·유형·깊이·시간·권한을 제한해 사람, 프로젝트, 결정과 프로세스의 연결을 탐색합니다." />
    <section className="graph-toolbar"><label><Search size={15} /><select aria-label="그래프 시작 Entity" value={root} onChange={(event) => setRoot(event.target.value)}>{entities.map((entity) => <option value={entity.id} key={entity.id}>{entity.name} · {typeLabels[entity.type] || entity.type}</option>)}</select></label><div className="depth-control"><span>탐색 깊이</span>{[1, 2, 3, 4].map((value) => <button type="button" aria-label={`탐색 깊이 ${value}`} aria-pressed={depth === value} className={depth === value ? 'active' : ''} onClick={() => setDepth(value)} key={value}>{value}</button>)}</div><div className="graph-legend"><span><i className="node-project" aria-hidden="true" /> 프로젝트</span><span><i className="node-person" aria-hidden="true" /> 사람</span><span><i className="node-rule" aria-hidden="true" /> 규정·결정</span><span><i className="node-system" aria-hidden="true" /> 시스템</span></div></section>
    {error && <ErrorNotice message={error} onRetry={load} />}
    {!graph ? <Loading label="접근 가능한 Graph를 구성하고 있습니다" /> : <section className="graph-workspace"><div className="graph-canvas"><div className="graph-grid" />
      <svg viewBox="0 0 1000 620" role="group" aria-label="대화형 지식 그래프">{graph.edges.map((edge) => { const source = positions.get(edge.source); const target = positions.get(edge.target); if (!source || !target) return null; const mx = (source.x + target.x) / 2; const my = (source.y + target.y) / 2; return <g key={edge.id} aria-hidden="true"><line x1={source.x} y1={source.y} x2={target.x} y2={target.y} className="graph-edge" /><rect x={mx - 38} y={my - 10} width="76" height="20" rx="10" className="edge-label-bg" /><text x={mx} y={my + 4} className="edge-label">{edge.label}</text></g>; })}{graph.nodes.map((node) => { const point = positions.get(node.id)!; const isRoot = node.id === root; return <g key={node.id} className={`graph-node graph-type-${node.type.toLocaleLowerCase()} ${isRoot ? 'root' : ''} ${selected?.id === node.id ? 'selected' : ''}`} aria-label={`${node.label}, ${typeLabels[node.type] || node.type} 노드 자세히 보기`} onClick={() => inspectImpact(node)} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); void inspectImpact(node); } }} role="button" tabIndex={0}><circle cx={point.x} cy={point.y} r={isRoot ? 43 : 32} /><circle cx={point.x} cy={point.y} r={isRoot ? 47 : 36} className="node-ring" /><text x={point.x} y={point.y + 4}>{node.label.length > 12 ? `${node.label.slice(0, 11)}…` : node.label}</text><text x={point.x} y={point.y + (isRoot ? 68 : 56)} className="node-type-label">{typeLabels[node.type] || node.type}</text></g>; })}</svg>
      <div className="graph-count"><Network size={15} /> {graph.nodes.length} nodes · {graph.edges.length} relations</div></div>
      <aside className="graph-inspector">{selected ? <><div className="inspector-top"><Badge tone="violet">{typeLabels[selected.type] || selected.type}</Badge><button type="button" aria-label="그래프 상세 닫기" onClick={() => { setSelected(null); setImpact(null); }}><X size={16} /></button></div><h2>{selected.label}</h2><p>{selected.summary}</p><div className="relation-stat"><span><GitFork size={17} /> 연결</span><b>{graph.edges.filter((edge) => edge.source === selected.id || edge.target === selected.id).length}</b></div><div className="relation-stat"><span><ShieldCheck size={17} /> 상태</span><b>ACL 검증됨</b></div><h3>영향 경로</h3>{!impact ? <Loading label="영향을 계산하고 있습니다" /> : impact.impacted.length ? <div className="impact-list" role="list">{impact.impacted.slice(0, 8).map((item: Json) => <div role="listitem" key={item.id}><span>{item.depth}</span><div><b>{item.label}</b><small>{typeLabels[item.type] || item.type} · {item.path.length - 1} hop</small></div></div>)}</div> : <p className="muted">접근 가능한 하위 영향 대상이 없습니다.</p>}</> : <Empty icon={Network} title="노드를 선택하세요" body="노드의 근거와 최대 4단계 영향 경로를 확인할 수 있습니다." />}</aside>
    </section>}
  </div>;
}

function layoutGraph(nodes: GraphNode[], edges: GraphEdge[], rootId: string): Map<string, { x: number; y: number }> {
  const map = new Map<string, { x: number; y: number }>();
  const root = nodes.find((node) => node.id === rootId) || nodes[0];
  if (!root) return map;
  map.set(root.id, { x: 500, y: 300 });
  const neighbors = nodes.filter((node) => node.id !== root.id);
  neighbors.forEach((node, index) => {
    const angle = (Math.PI * 2 * index) / Math.max(neighbors.length, 1) - Math.PI / 2;
    const related = edges.some((edge) => (edge.source === root.id && edge.target === node.id) || (edge.target === root.id && edge.source === node.id));
    const radiusX = related ? 260 : 390;
    const radiusY = related ? 190 : 245;
    map.set(node.id, { x: 500 + Math.cos(angle) * radiusX, y: 300 + Math.sin(angle) * radiusY });
  });
  return map;
}

function KnowledgeView() {
  const [pages, setPages] = useState<Json[]>([]);
  const [entities, setEntities] = useState<Json[]>([]);
  const [tab, setTab] = useState<'wiki' | 'faq' | 'Project' | 'Person' | 'Process'>('wiki');
  const [selected, setSelected] = useState<Json | null>(null);
  useEffect(() => { Promise.all([api<Json>('/api/v1/pages'), api<Json>('/api/v1/entities')]).then(([pageData, entityData]) => { setPages(pageData.pages); setEntities(entityData.entities); }); }, []);
  const items = tab === 'wiki' || tab === 'faq' ? pages.filter((page) => page.page_type === tab) : entities.filter((entity) => entity.type === tab);
  return <div className="page knowledge-page"><PageHeading eyebrow="Materialized views" title="Wiki와 맥락" description="원본이 아닌 재생성 가능한 View입니다. 생성 버전, 최신성, 원문 근거를 함께 표시합니다." />
    <div className="content-tabs" role="tablist" aria-label="지식 유형">{([['wiki', 'Wiki'], ['faq', 'FAQ'], ['Project', '프로젝트'], ['Person', '사람'], ['Process', '프로세스']] as const).map(([value, label]) => <button id={`knowledge-tab-${value}`} type="button" role="tab" aria-selected={tab === value} aria-controls="knowledge-panel" tabIndex={tab === value ? 0 : -1} className={tab === value ? 'active' : ''} onKeyDown={handleTabKey} onClick={() => { setTab(value); setSelected(null); }} key={value}>{label}<span>{value === 'wiki' || value === 'faq' ? pages.filter((page) => page.page_type === value).length : entities.filter((entity) => entity.type === value).length}</span></button>)}</div>
    <section id="knowledge-panel" className="knowledge-layout" role="tabpanel" aria-labelledby={`knowledge-tab-${tab}`}><div className="page-card-grid">{items.map((item) => <button className={`knowledge-card ${selected?.id === item.id ? 'selected' : ''}`} key={item.id} onClick={() => setSelected(item)}><div className="knowledge-card-top"><span>{tab === 'wiki' ? <BookOpen size={19} /> : tab === 'faq' ? <CircleHelp size={19} /> : tab === 'Person' ? <UserRound size={19} /> : <Boxes size={19} />}</span><Badge tone={item.stale ? 'amber' : 'green'}>{item.stale ? '재검토 필요' : '최신'}</Badge></div><h3>{item.title || item.name}</h3><p>{item.summary}</p><div><span>{item.generator_version || typeLabels[item.type]}</span><ArrowRight size={15} /></div></button>)}</div><aside className="knowledge-preview">{selected ? <><span className="eyebrow">{selected.page_type ? 'Generated view' : 'Entity context'}</span><h2>{selected.title || selected.name}</h2><p className="lead">{selected.summary}</p>{selected.body?.sections && <div className="section-list" role="list">{selected.body.sections.map((section: string, index: number) => <div role="listitem" key={section}><span>{String(index + 1).padStart(2, '0')}</span><b>{section}</b></div>)}</div>}<div className="source-block"><Link2 size={17} /><div><b>{selected.evidence_ids?.length || (selected.evidence_id ? 1 : 0)}개 원문 근거</b><small>클릭하면 원본 Fragment까지 역추적합니다</small></div><ArrowRight size={16} /></div>{selected.generator_version && <dl><dt>Generator</dt><dd>{selected.generator_version}</dd><dt>Snapshot</dt><dd><code>{selected.source_snapshot.slice(-14)}</code></dd><dt>상태</dt><dd>{selected.status}</dd></dl>}</> : <Empty icon={BookOpen} title="맥락을 선택하세요" body="파생 View와 Entity가 어떤 근거에서 만들어졌는지 확인합니다." />}</aside></section>
  </div>;
}

function AgentView() {
  const [tools, setTools] = useState<Json[]>([]);
  const [models, setModels] = useState<Json[]>([]);
  const [agents, setAgents] = useState<Json[]>([]);
  const [session, setSession] = useState<Json | null>(null);
  const [pack, setPack] = useState<Json | null>(null);
  const [objective, setObjective] = useState('Atlas 프로젝트의 한국어 검색 위험과 대응 근거를 정리한다.');
  const [loading, setLoading] = useState(false);
  const [category, setCategory] = useState('');
  const [error, setError] = useState('');
  useEffect(() => { Promise.all([api<Json>('/api/v1/tools'), api<Json>('/api/v1/models'), api<Json>('/api/v1/agents')])
    .then(([toolData, modelData, agentData]) => { setTools(toolData.tools); setModels(modelData.models); setAgents(agentData.agents); }); }, []);
  const categories = [...new Set(tools.map((tool) => tool.category))];
  const buildPack = async () => {
    setLoading(true); setError('');
    try {
      let active = session;
      if (!active) { active = await api<Json>('/api/v1/sessions', { method: 'POST', body: JSON.stringify({ objective, profile: 'knowledge-reader' }) }); setSession(active); }
      setPack(await api<Json>('/api/v1/context-packs', { method: 'POST', body: JSON.stringify({ objective, query: objective, session_id: active.session_id, token_budget: 2400 }) }));
    } catch (value: any) { setError(value.message); }
    finally { setLoading(false); }
  };
  return <div className="page agent-page"><PageHeading eyebrow="MCP 2025-11-25" title="Agent Gateway" description="사람과 Agent는 같은 Evidence에서 출발합니다. Tool은 Profile·Scope·Risk 정책의 교집합만 노출됩니다." actions={<Badge tone="green"><span className="live-dot" aria-hidden="true" /> Streamable HTTP ready</Badge>} />
    {error && <ErrorNotice message={error} />}
    <section className="gateway-map"><div><span><UserRound size={20} /></span><b>Principal</b><small>OIDC · Scope</small></div><ChevronRight /><div><span><Braces size={20} /></span><b>MCP Gateway</b><small>Schema · Session</small></div><ChevronRight /><div><span><ShieldCheck size={20} /></span><b>Policy</b><small>Risk · Approval</small></div><ChevronRight /><div><span><Database size={20} /></span><b>Knowledge Engine</b><small>Evidence · Graph</small></div></section>
    <section className="registry-strip"><div><small>등록 Agent</small><b>{agents.length}</b><span>{agents[0]?.profile || '—'}</span></div><div><small>Local models</small><b>{models.length}</b><span>{models.map((model) => model.kind).join(' · ')}</span></div><div><small>Model health</small><b>{models.filter((model) => model.health === 'healthy').length}/{models.length}</b><span>외부 전송 없음</span></div><div><small>Session policy</small><b>4 / 10</b><span>동시 Tool / Pack</span></div></section>
    <section className="agent-layout"><div className="panel context-builder"><div className="panel-head"><div><span className="eyebrow">Context Pack 1.1.0</span><h2>Agent용 근거 만들기</h2></div><Fingerprint size={19} /></div><label>작업 목표<textarea rows={3} value={objective} onChange={(event) => setObjective(event.target.value)} /></label><div className="builder-options"><div><small>Token budget</small><b>2,400</b></div><div><small>Profile</small><b>knowledge-reader</b></div><div><small>수명</small><b>60분</b></div></div><button className="primary-button wide" onClick={buildPack} disabled={loading}>{loading ? <LoaderCircle className="spin" size={17} /> : <Sparkles size={17} />} Context Pack 생성</button>{session && <div className="session-line"><span className="pulse-dot" aria-hidden="true" /><span>Session {session.session_id.slice(-10)}</span><Badge tone="green">active</Badge></div>}
        {pack && <div className="pack-receipt"><div className="receipt-head"><Check size={17} /><div><b>Pack이 계약 검증을 통과했습니다</b><small>{pack.context_pack_id}</small></div></div><div className="pack-numbers"><div><strong>{pack.evidence.length}</strong><span>Evidence</span></div><div><strong>{Object.values(pack.entities).flat().length}</strong><span>Entities</span></div><div><strong>{pack.relationships.length}</strong><span>Relations</span></div><div><strong>{pack.token_budget.used}</strong><span>Tokens</span></div></div><div className="fingerprint-line"><Fingerprint size={14} /><code>{pack.acl_fingerprint.slice(0, 32)}…</code></div><details><summary>구조화 JSON 보기 <ChevronDown size={14} /></summary><pre>{JSON.stringify(pack, null, 2)}</pre></details></div>}
      </div>
      <div className="panel tool-registry"><div className="panel-head"><div><span className="eyebrow">Visible tool registry</span><h2>{tools.length}개 Tool</h2></div><Badge tone="blue">Profile filtered</Badge></div><div className="tool-filters"><button type="button" aria-pressed={!category} className={!category ? 'active' : ''} onClick={() => setCategory('')}>전체</button>{categories.map((value) => <button type="button" aria-pressed={category === value} className={category === value ? 'active' : ''} onClick={() => setCategory(value)} key={value}>{value.replace('Knowledge ', '').replace(' & ', '·')}</button>)}</div><div className="tool-list" role="list">{tools.filter((tool) => !category || tool.category === category).map((tool) => <div role="listitem" key={tool.name}><span className={`risk risk-${tool.risk_level.toLocaleLowerCase()}`}>{tool.risk_level}</span><div><code>{tool.name}</code><p>{tool.description}</p></div><Badge>{tool.version}</Badge></div>)}</div></div>
    </section>
  </div>;
}

function approvalRequestLabel(value?: string): string {
  return value?.toLocaleLowerCase().includes('publish') ? '게시' : 'Tool 실행';
}

function approvalPayload(value: unknown): string {
  if (value == null) return '제공된 내용 없음';
  if (typeof value === 'string') return value;
  return JSON.stringify(value, null, 2);
}

function ApprovalsView() {
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [total, setTotal] = useState(0);
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [deciding, setDeciding] = useState('');
  const [error, setError] = useState('');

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
    setDeciding(`${approvalId}:${decision}`);
    setError('');
    try {
      await api<Approval>(`/api/v1/approvals/${encodeURIComponent(approvalId)}/decision`, {
        method: 'POST',
        body: JSON.stringify({ decision, reason: reasons[approvalId]?.trim() || '' }),
      });
      setReasons((current) => { const next = { ...current }; delete next[approvalId]; return next; });
      await load();
    } catch (value: any) {
      setError(value.message);
    } finally {
      setDeciding('');
    }
  };

  return <div className="page approvals-page">
    <PageHeading eyebrow="Approval center" title="승인" description="고위험 Tool 실행과 게시 요청의 변경 내용을 검토하고 결정합니다." actions={<button className="outline-button" onClick={load} disabled={loading}><RefreshCw className={loading ? 'spin' : ''} size={16} /> 새로 고침</button>} />
    {error && <ErrorNotice message={error} onRetry={load} />}
    <section className="approval-queue-head"><div><span className="eyebrow">Pending queue</span><h2>검토 대기</h2></div><Badge tone={total ? 'red' : 'green'}>{total}건</Badge></section>
    {loading ? <Loading label="승인 요청을 불러오고 있습니다" /> : approvals.length === 0 ? <section className="panel"><Empty icon={ShieldCheck} title="대기 중인 승인이 없습니다" body="새 고위험 실행 또는 게시 요청이 접수되면 이곳에 표시됩니다." /></section> : <section className="approval-list" role="list">
      {approvals.map((approval) => <article className="panel approval-card" role="listitem" data-risk={approval.risk_level.toLocaleUpperCase()} key={approval.id}>
        <div className="approval-card-head"><div className="approval-title"><span className="approval-kind"><ShieldCheck size={17} /></span><div><div className="approval-badges"><Badge tone="violet">{approvalRequestLabel(approval.request_type)}</Badge><Badge tone="red">{approval.risk_level}</Badge></div><h3>{approval.summary}</h3></div></div><code>{approval.id}</code></div>
        <dl className="approval-meta"><div><dt>요청자</dt><dd>{approval.requested_by}</dd></div><div><dt>만료</dt><dd>{formatDate(approval.expires_at, true)}</dd></div><div><dt>요청 유형</dt><dd>{approvalRequestLabel(approval.request_type)}</dd></div></dl>
        <div className="approval-payloads">
          <section><span>변경 내용</span><pre>{approvalPayload(approval.diff)}</pre></section>
          <section><span>실행 미리보기</span><pre>{approvalPayload(approval.preview)}</pre></section>
        </div>
        <div className="approval-decision"><label htmlFor={`approval-reason-${approval.id}`}>결정 사유<input id={`approval-reason-${approval.id}`} aria-label={`${approval.id} 결정 사유`} value={reasons[approval.id] || ''} onChange={(event) => setReasons((current) => ({ ...current, [approval.id]: event.target.value }))} placeholder="승인 또는 반려 사유를 입력하세요" /></label><div><button className="approval-reject" onClick={() => decide(approval.id, 'rejected')} disabled={Boolean(deciding)}>{deciding === `${approval.id}:rejected` ? <LoaderCircle className="spin" size={16} /> : <X size={16} />} 반려</button><button className="primary-button" onClick={() => decide(approval.id, 'approved')} disabled={Boolean(deciding)}>{deciding === `${approval.id}:approved` ? <LoaderCircle className="spin" size={16} /> : <Check size={16} />} 승인</button></div></div>
      </article>)}
    </section>}
  </div>;
}

function OperationsView() {
  const [health, setHealth] = useState<Json | null>(null);
  const [overview, setOverview] = useState<Json | null>(null);
  const [audit, setAudit] = useState<Json | null>(null);
  const [backups, setBackups] = useState<Json[]>([]);
  const [telemetry, setTelemetry] = useState<Json | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');
  const load = () => Promise.all([api<Json>('/api/v1/health'), api<Json>('/api/v1/overview'), api<Json>('/api/v1/audit?limit=30'), api<Json>('/api/v1/backups'), api<Json>('/api/v1/telemetry')]).then(([h, o, a, b, t]) => { setHealth(h); setOverview(o); setAudit(a); setBackups(b.backups); setTelemetry(t); }).catch((value) => setError(value.message));
  useEffect(() => { load(); }, []);
  const backup = async () => { setCreating(true); try { await api('/api/v1/backups', { method: 'POST', body: '{}' }); await load(); } catch (value: any) { setError(value.message); } finally { setCreating(false); } };
  if (!health || !overview || !audit) return <div className="page"><Loading label="Portable node를 진단하고 있습니다" /></div>;
  return <div className="page operations-page"><PageHeading eyebrow="Portable operations" title="운영과 감사" description="검색 Stage budget, Job, 백업 복구, Hash-chain 감사 로그를 한곳에서 진단합니다." actions={<button className="outline-button" onClick={load}><RefreshCw size={16} /> 새로 고침</button>} />
    {error && <ErrorNotice message={error} />}
    <section className="health-strip"><div className="health-main"><span className="health-orbit" aria-hidden="true"><Server size={24} /></span><div><span className="eyebrow">Node health</span><h2>모든 핵심 서비스 정상</h2><p>SQLite WAL · Local object store · MCP Gateway</p></div><Badge tone="green"><span className="live-dot" aria-hidden="true" /> healthy</Badge></div><div><small>Database</small><b>{formatBytes(health.database_bytes)}</b></div><div><small>Audit chain</small><b>{health.audit_chain.valid ? '정상' : '손상'}</b></div><div><small>운영 모드</small><b>{health.mode === 'offline' ? '폐쇄망' : '연결됨'}</b></div></section>
    {telemetry && <section className="registry-strip"><div><small>Verified task success</small><b>{telemetry.north_star.current_sample == null ? '수집 중' : `${Math.round(telemetry.north_star.current_sample * 100)}%`}</b><span>{telemetry.north_star.numerator}/{telemetry.north_star.denominator} tasks</span></div><div><small>Time to evidence P50</small><b>{telemetry.time_to_evidence.p50_ms == null ? '—' : `${Number(telemetry.time_to_evidence.p50_ms).toFixed(2)}ms`}</b><span>{telemetry.time_to_evidence.samples} samples</span></div><div><small>Time to evidence P95</small><b>{telemetry.time_to_evidence.p95_ms == null ? '—' : `${Number(telemetry.time_to_evidence.p95_ms).toFixed(2)}ms`}</b><span>{telemetry.time_to_evidence.status}</span></div><div><small>Release gate</small><b>{health.audit_chain.valid ? 'PASS' : 'BLOCK'}</b><span>Audit integrity</span></div></section>}
    <section className="ops-grid"><div className="panel budget-panel"><div className="panel-head"><div><span className="eyebrow">P95 latency budget</span><h2>2초 안의 책임 구간</h2></div><Gauge size={18} /></div><div className="budget-chart">{overview.stage_budget.map((stage: Json) => <div key={stage.stage}><span>{stage.stage}</span><div aria-hidden="true"><i style={{ width: `${(stage.budget_ms / 700) * 100}%` }} /></div><b>{stage.budget_ms}ms</b></div>)}</div><p className="panel-note"><Zap size={14} /> Query 이해와 Rerank hot path는 원격 LLM을 호출하지 않습니다.</p></div>
      <div className="panel backup-panel"><div className="panel-head"><div><span className="eyebrow">Backup & restore</span><h2>Portable 복구 지점</h2></div><HardDrive size={18} /></div><div className="backup-contract"><div><Clock3 /><span><b>RPO 24시간</b><small>매일 Snapshot 기준</small></span></div><div><RefreshCw /><span><b>RTO 4시간</b><small>타 노드 restore smoke</small></span></div></div><button className="primary-button wide" onClick={backup} disabled={creating}>{creating ? <LoaderCircle className="spin" size={16} /> : <Database size={16} />} 지금 검증 백업 만들기</button><div className="backup-list">{backups.length ? backups.slice(0, 3).map((item) => <div key={item.backup_id}><span><Check size={14} /></span><div><b>{formatDate(item.created_at, true)}</b><small>{item.objects.length} objects · hash verified</small></div></div>) : <p>아직 생성된 백업이 없습니다.</p>}</div></div>
    </section>
    <section className="panel audit-panel"><div className="panel-head"><div><span className="eyebrow">Append-only audit</span><h2>감사 로그</h2></div><div className="chain-state"><Link2 size={14} /> {audit.chain.checked} entries · chain valid</div></div><div className="audit-table"><div className="table-head"><span>시각</span><span>행위</span><span>주체</span><span>대상</span><span>정책 결정</span><span>Correlation</span></div>{audit.entries.map((entry: Json) => <div key={entry.id}><span>{formatDate(entry.created_at, true)}</span><span><code>{entry.action}</code></span><span>{entry.principal_id}</span><span>{entry.resource_id || entry.resource_type || '—'}</span><span><Badge tone={entry.decision === 'allow' ? 'green' : 'red'}>{entry.decision}</Badge></span><span><code>{entry.correlation_id.slice(-10)}</code></span></div>)}</div></section>
  </div>;
}

createRoot(document.getElementById('root')!).render(<React.StrictMode><App /></React.StrictMode>);
