import React, { useEffect, useState } from 'react';
import type { PortalIdentity } from './Portal';
import { ManagementView } from './views/management';
import type { AccessProfile } from './api';
import { api, getProfile, setProfile } from './api';
import { Activity, BookOpen, Boxes, Plug, ClipboardCheck, Library, Workflow, ListTodo, PanelLeft, ChevronRight, X, Check, ChevronDown, FileArchive, Globe2, Home, KeyRound, Layers3, Network, Search, ShieldCheck, UserRound, UsersRound } from './components/icons';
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
  { id: 'research', label: '연구 공간', icon: Library },
  { id: 'documents', label: '문서 수집', icon: FileArchive },
  { id: 'graph', label: '연결 지식', icon: Network },
  { id: 'ontology-graph', label: '온톨로지 그래프', icon: Boxes },
  { id: 'knowledge', label: 'Wiki와 맥락', icon: BookOpen },
  { id: 'management', label: '지식 관리', icon: Layers3 },
  { id: 'ontology', label: '온톨로지 관리', icon: Boxes },
  { id: 'agent', label: 'MCP 연결', icon: Plug },
  { id: 'tasks', label: '작업', icon: ListTodo },
  { id: 'workflows', label: '업무 흐름', icon: Workflow },
  { id: 'review', label: '검토함', icon: ClipboardCheck },
  { id: 'approvals', label: '승인', icon: ShieldCheck },
  { id: 'operations', label: '운영과 감사', icon: Activity },
  { id: 'users', label: '사용자 관리', icon: UsersRound },
  { id: 'account', label: '계정 설정', icon: KeyRound },
];

const groups: { name: string; views: View[] }[] = [
  { name: '워크스페이스', views: ['home', 'search', 'research', 'documents', 'knowledge'] },
  { name: '지식 탐색', views: ['graph', 'ontology-graph', 'management', 'ontology'] },
  { name: '도구 및 자동화', views: ['agent', 'tasks', 'workflows', 'review', 'approvals'] },
  { name: '설정', views: ['operations', 'users', 'account'] },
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
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('paikp-sidebar') === 'compact');
  const [profileOpen, setProfileOpen] = useState(false);
  const sidebar = React.useRef<HTMLElement>(null);
  const menuButton = React.useRef<HTMLButtonElement>(null);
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
    setMobileNav(false);
    setProfileOpen(false);
    document.documentElement.scrollTop = 0;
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

  useEffect(() => {
    if (mobileNav) sidebar.current?.querySelector<HTMLButtonElement>('[aria-current="page"]')?.focus();
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setProfileOpen(false);
      if (mobileNav) { setMobileNav(false); menuButton.current?.focus(); }
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [mobileNav]);
  const compact = collapsed && !compactNav;
  const name = identity && identity.mode !== 'demo' ? identity.principal.displayName : profile === 'employee' ? '김민서' : '전략 검토자';
  return <div className={`app-shell ${compact ? 'compact-sidebar' : ''}`}>
    <a className="skip-link" href="#main-content">본문으로 건너뛰기</a>
    <aside ref={sidebar} className={`sidebar ${mobileNav ? 'sidebar-open' : ''}`} inert={compactNav && !mobileNav}>
      <div className="brand-row">
        <button className="brand" type="button" aria-label="오늘의 지식으로 이동" onClick={() => { navigate('home'); setMobileNav(false); }}>
          <img width="32" height="32" src="/favicon.svg" alt=""/><strong>PAIKP</strong>
        </button>
        {mobileNav && <button className="icon-button" aria-label="메뉴 닫기" onClick={() => setMobileNav(false)}><X size={19}/></button>}
      </div>
      <nav aria-label="주요 메뉴">
        {groups.map(({ name, views }) => {
          const items = views.flatMap(id => visibleNavItems.filter(item => item.id === id));
          return items.length > 0 && <div key={name} className="nav-section">
            <span className="nav-eyebrow">{name}</span>
            {items.map(({ id: itemId, label, icon: Icon }) => <button key={itemId} type="button" title={label} aria-label={label}
              aria-current={view === itemId ? 'page' : undefined} className={view === itemId ? 'active' : ''}
              onClick={() => { if (itemId === 'documents') setDocumentSeed({}); navigate(itemId); setMobileNav(false); }}>
              <Icon size={18} strokeWidth={1.8}/><span>{label}</span>
            </button>)}
          </div>;
        })}
      </nav>
      <div className="sidebar-foot"><div className="node-status" title={identity?.offline === false ? '허용된 모델 연결' : '외부 전송 차단'}>
        <span className="pulse-dot" aria-hidden="true"/><span>{identity?.offline === false ? '허용된 모델 연결' : '폐쇄망 모드'}</span><Globe2 size={15}/>
      </div></div>
    </aside>
    <div className="workspace" inert={compactNav && mobileNav}>
      <header className="topbar">
        <button ref={menuButton} className="nav-toggle" type="button" aria-label={compactNav ? '메뉴 열기' : compact ? '사이드바 펼치기' : '사이드바 접기'} aria-expanded={compactNav ? mobileNav : !compact}
          onClick={() => { if (compactNav) setMobileNav(true); else { setCollapsed(!collapsed); localStorage.setItem('paikp-sidebar', collapsed ? 'wide' : 'compact'); } }}>
          <PanelLeft size={19}/>
        </button>
        <div className="location-trail"><span>{groups.find(group => group.views.includes(view))?.name}</span><ChevronRight size={14}/><b>{navItems.find(item => item.id === view)?.label}</b></div>
        <div className="top-actions">
          <QuickLauncher items={visibleNavItems} navigate={navigate} onSearch={goSearch} /><NotificationCenter scopeKey={profile} view={view} />
          <div className="profile-select" onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setProfileOpen(false); }}>
            <button type="button" aria-label="내 계정" aria-expanded={profileOpen} onClick={() => setProfileOpen(!profileOpen)}>
              <span className="avatar">{name.slice(0,1)}</span><b>{name}</b><ChevronDown size={15}/>
            </button>
            {profileOpen && <div className="profile-menu">{identity && identity.mode !== 'demo' ? <>
              <p>{identity.principal.email || name}</p>
              {identity.mode === 'local' && <button onClick={() => { setProfileOpen(false); navigate('account'); }}>계정 설정</button>}
              <button type="button" disabled={loggingOut} onClick={async () => {
            setLoggingOut(true); setSessionError('');
            try { await api('/auth/logout', { method: 'POST' }); location.reload(); }
            catch (value) { setSessionError((value as Error).message); setLoggingOut(false); }
          }}>{loggingOut ? '로그아웃 중…' : '로그아웃'}</button></> : <>
              <button onClick={() => switchProfile('employee')} className={profile === 'employee' ? 'selected' : ''}><UserRound size={16} /><span><b>김민서</b><small>공개 · 사내 · 기밀</small></span>{profile === 'employee' && <Check size={15} />}</button>
              <button onClick={() => switchProfile('reviewer')} className={profile === 'reviewer' ? 'selected' : ''}><KeyRound size={16} /><span><b>전략 검토자</b><small>제한 자료 포함</small></span>{profile === 'reviewer' && <Check size={15} />}</button>
            </>}</div>}
          </div>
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
