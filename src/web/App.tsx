import React, { useEffect, useState } from 'react';
import type { PortalIdentity } from './Portal';
import { ManagementView } from './views/management';
import type { AccessProfile } from './api';
import { api, getProfile, setProfile } from './api';
import { Activity, BookOpen, Boxes, Braces, Check, ChevronDown, FileArchive, Globe2, Home, KeyRound, Layers3, Network, Search, ShieldCheck, UserRound, UsersRound } from './components/icons';
import { ErrorNotice, PageHeading } from './components/ui';
import type { View } from './types';
import { AgentView } from './views/agent';
import { TasksView } from './views/tasks';
import { WorkflowsView } from './views/workflows';
import { ResearchView } from './views/research';
import { ReviewQueueView } from './views/review-queue';
import { ApprovalsView } from './views/approvals';
import { DocumentsView } from './views/documents';
import { GraphView } from './views/graph';
import { OntologyGraphView } from './views/ontology-graph';
import { HomeView } from './views/home';
import { KnowledgeView } from './views/knowledge';
import { OperationsView } from './views/operations';
import { SearchView } from './views/search';
import { UsersView } from './views/users';
import { AccountView } from './views/account';
import { OntologyPacksView } from './views/ontology-packs';
import { NotificationCenter, QuickLauncher } from './components/workspace-tools';

const navItems: Array<{ id: View; label: string; icon: React.ElementType }> = [
  { id: 'home', label: '오늘의 지식', icon: Home },
  { id: 'search', label: '검색과 질문', icon: Search },
  { id: 'research', label: '연구 공간', icon: BookOpen },
  { id: 'documents', label: '문서 수집', icon: FileArchive },
  { id: 'graph', label: '연결 지식', icon: Network },
  { id: 'ontology-graph', label: '온톨로지 그래프', icon: Boxes },
  { id: 'knowledge', label: 'Wiki와 맥락', icon: BookOpen },
  { id: 'management', label: '지식 관리', icon: Layers3 },
  { id: 'ontology', label: '온톨로지 관리', icon: Boxes },
  { id: 'agent', label: 'Agent Gateway', icon: Braces },
  { id: 'tasks', label: '작업', icon: Activity },
  { id: 'workflows', label: '업무 흐름', icon: Network },
  { id: 'review', label: '검토함', icon: ShieldCheck },
  { id: 'approvals', label: '승인', icon: ShieldCheck },
  { id: 'operations', label: '운영과 감사', icon: Activity },
  { id: 'users', label: '사용자 관리', icon: UsersRound },
  { id: 'account', label: '계정 설정', icon: KeyRound },
];

function useHashView(): [View, (view: View) => void] {
  const read = () => {
    const value = location.hash.replace('#/', '') as View;
    return navItems.some((item) => item.id === value) ? value : 'home';
  };
  const [view, setViewState] = useState<View>(read);
  useEffect(() => {
    const onHash = () => { if (location.hash !== '#main-content') setViewState(read()); };
    addEventListener('hashchange', onHash);
    return () => removeEventListener('hashchange', onHash);
  }, []);
  return [view, (next) => { location.hash = `/${next}`; }];
}

function ManagementAccessNotice({ description = '온톨로지와 지식 관리 메뉴는 지식 검수자 또는 관리자에게 제공됩니다.' }: { description?: string }) {
  return <div className="page">
    <PageHeading eyebrow="Access" title="접근 권한을 확인하세요" description={description} />
    <section className="panel" role="alert"><p>관리자에게 지식 검수자 권한을 요청한 뒤 다시 접속하세요.</p></section>
  </div>;
}

export function App({ identity }: { identity?: PortalIdentity } = {}) {
  const [view, navigate] = useHashView();
  const [profile, setProfileState] = useState<AccessProfile>(getProfile());
  const [globalQuery, setGlobalQuery] = useState('');
  const [searchSeed, setSearchSeed] = useState('');
  const [managementSeed, setManagementSeed] = useState('');
  const [graphSeed, setGraphSeed] = useState('');
  const [documentSeed, setDocumentSeed] = useState<{collectionId?: string; documentId?: string}>({});
  const [ontologyPacks, setOntologyPacks] = useState<Array<{ id: string; name: string; version: string; collection_id?: string | null }>>([]);
  const [wikiCategories, setWikiCategories] = useState<Array<{ id: string; name: string; page_count: number }>>([]);
  const [mobileNav, setMobileNav] = useState(false);
  const [compactNav, setCompactNav] = useState(() => window.matchMedia?.('(max-width: 900px)').matches ?? false);
  useEffect(() => {
    const media = window.matchMedia?.('(max-width: 900px)');
    if (!media) return;
    const changed = () => { setCompactNav(media.matches); if (!media.matches) setMobileNav(false); };
    media.addEventListener('change', changed);
    return () => media.removeEventListener('change', changed);
  }, []);

  const [sessionError, setSessionError] = useState('');
  const [loggingOut, setLoggingOut] = useState(false);
  useEffect(() => {
    document.title = `${navItems.find((item) => item.id === view)?.label || '지식 플랫폼'} · PAIKP`;
    document.getElementById('main-content')?.focus({ preventScroll: true });
  }, [view]);

  useEffect(() => {
    let active = true;
    api<{ packs: Array<{ id: string; name: string; version: string; collection_id?: string | null }> }>('/api/v1/ontology/packs?available=true')
      .then((data) => { if (active) setOntologyPacks(data.packs || []); })
      .catch(() => { if (active) setOntologyPacks([]); });
    return () => { active = false; };
  }, [profile, view]);

  useEffect(() => {
    if (view !== 'search') return;
    let active = true;
    api<{ categories: Array<{ id: string; name: string; page_count: number }> }>('/api/v1/wiki-categories')
      .then((data) => { if (active) setWikiCategories(data.categories || []); })
      .catch(() => { if (active) setWikiCategories([]); });
    return () => { active = false; };
  }, [profile, view]);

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
  const canManageKnowledge = identity
    ? identity.principal.roles.some((role) => ['knowledge-curator', 'knowledge-admin', 'admin', 'platform-admin'].includes(role))
    : profile === 'reviewer';
  const canOperate = identity?.principal.roles.some((role) => ['knowledge-admin', 'admin', 'platform-admin'].includes(role)) === true;
  const canManageUsers = identity?.mode === 'local' && identity.principal.roles.includes('admin');
  const personalScope = identity?.principal.principalId || identity?.principal.email || profile;

  const visibleNavItems = navItems.filter((item) => ['management', 'ontology'].includes(item.id)
          ? canManageKnowledge
          : item.id === 'operations' ? canOperate
            : item.id === 'users' ? canManageUsers
            : item.id === 'account' ? identity?.mode === 'local' : true);

  return <div className="app-shell">
    <a className="skip-link" href="#main-content">본문으로 건너뛰기</a>
    <aside className={`sidebar ${mobileNav ? 'sidebar-open' : ''}`} inert={compactNav && !mobileNav}>
      <button className="brand" type="button" aria-label="오늘의 지식으로 이동" onClick={() => navigate('home')}>
        <div className="brand-mark" aria-hidden="true"><span /><span /><span /></div>
        <div><strong>PAIKP</strong><small>Evidence knowledge</small></div>
      </button>
      <nav aria-label="주요 메뉴">
        <span className="nav-eyebrow">Find · understand · govern</span>
        {visibleNavItems.map(({ id: itemId, label, icon: Icon }) => <button key={itemId} type="button" aria-current={view === itemId ? 'page' : undefined} className={view === itemId ? 'active' : ''} onClick={() => { if (itemId === 'documents') setDocumentSeed({}); navigate(itemId); setMobileNav(false); }}>
          <Icon size={18} strokeWidth={1.8} /><span>{label}</span>{view === itemId && <i aria-hidden="true" />}
        </button>)}
      </nav>
      <div className="sidebar-foot">
        <div className="node-status"><span className="pulse-dot" aria-hidden="true" /><div><strong>Portable node</strong><small>{identity?.offline === false ? '모델 연결 허용 모드' : '폐쇄망 모드'}</small></div></div>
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
          <span className="offline-pill"><Globe2 size={14} /> {identity?.offline === false ? '허용된 모델 연결' : '외부 전송 차단'}</span>
          <QuickLauncher items={visibleNavItems} navigate={navigate} onSearch={goSearch} /><NotificationCenter scopeKey={profile} view={view} />
          <div className="profile-select">{identity && identity.mode !== 'demo' ? <><span>{identity.principal.email || identity.principal.displayName}</span><button type="button" disabled={loggingOut} onClick={async () => {
            setLoggingOut(true); setSessionError('');
            try { await api('/auth/logout', { method: 'POST' }); location.reload(); }
            catch (value) { setSessionError((value as Error).message); setLoggingOut(false); }
          }}>{loggingOut ? '로그아웃 중…' : '로그아웃'}</button></> : <>
            <button><span className="avatar">{profile === 'employee' ? '민' : '전'}</span><span className="profile-copy"><b>{profile === 'employee' ? '김민서' : '전략 검토자'}</b><small>{profile === 'employee' ? '표준 직원 권한' : '제한 자료 권한'}</small></span><ChevronDown size={14} /></button>
            <div className="profile-menu">
              <button onClick={() => switchProfile('employee')} className={profile === 'employee' ? 'selected' : ''}><UserRound size={16} /><span><b>김민서</b><small>공개 · 사내 · 기밀</small></span>{profile === 'employee' && <Check size={15} />}</button>
              <button onClick={() => switchProfile('reviewer')} className={profile === 'reviewer' ? 'selected' : ''}><KeyRound size={16} /><span><b>전략 검토자</b><small>제한 자료 포함</small></span>{profile === 'reviewer' && <Check size={15} />}</button>
            </div>
          </>}</div>
        </div>
      </header>
      <main id="main-content" tabIndex={-1}>
        {sessionError && <ErrorNotice message={sessionError} />}
        {view === 'home' && <HomeView navigate={navigate} onSearch={goSearch} profile={profile} onOpenDocuments={target => {setDocumentSeed(target); navigate('documents');}} />}
        {view === 'search' && <SearchView seed={searchSeed} ontologyPacks={ontologyPacks} wikiCategories={wikiCategories} onSeedConsumed={() => setSearchSeed('')} />}
        {view === 'documents' && <DocumentsView key={personalScope} initialCollectionId={documentSeed.collectionId} initialDocumentId={documentSeed.documentId} />}
        {view === 'graph' && <GraphView key={personalScope} initialRootId={graphSeed} />}
        {view === 'ontology-graph' && <OntologyGraphView key={personalScope} />}
        {view === 'research' && <ResearchView key={personalScope} scopeKey={personalScope} packs={ontologyPacks} onGraph={(id) => { setGraphSeed(id); navigate('graph'); }} />}
        {view === 'knowledge' && <KnowledgeView />}
        {view === 'management' && (canManageKnowledge ? <ManagementView initialPageId={managementSeed} onInitialPageConsumed={() => setManagementSeed('')} /> : <ManagementAccessNotice />)}
        {view === 'ontology' && (canManageKnowledge ? <OntologyPacksView /> : <ManagementAccessNotice />)}
        {view === 'agent' && <AgentView ontologyPacks={ontologyPacks} />}
        {view === 'tasks' && <TasksView ontologyPacks={ontologyPacks} />}
        {view === 'workflows' && <WorkflowsView key={personalScope} onApprovals={() => navigate('approvals')} />}
        {view === 'review' && <ReviewQueueView onResearch={goSearch} onManage={(pageId) => { setManagementSeed(pageId); navigate('management'); }} />}
        {view === 'approvals' && <ApprovalsView />}
        {view === 'operations' && (canOperate ? <OperationsView /> : <ManagementAccessNotice description="운영·감사·백업은 관리자 권한이 필요합니다." />)}
        {view === 'users' && (canManageUsers ? <UsersView /> : <ManagementAccessNotice description="사용자 관리는 이메일 로그인 서비스의 관리자에게 제공됩니다." />)}
        {view === 'account' && (identity?.mode === 'local' ? <AccountView email={identity.account?.email} /> : <ManagementAccessNotice description="비밀번호 변경은 이메일 로그인 계정에서 사용할 수 있습니다." />)}
      </main>
    </div>
    {mobileNav && <button className="backdrop" type="button" aria-label="메뉴 닫기" onClick={() => setMobileNav(false)} />}
  </div>;
}
