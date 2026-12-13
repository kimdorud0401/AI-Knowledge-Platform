import { useCallback, useEffect, useRef, useState } from 'react';
import type React from 'react';
import { api, formatDate } from '../api';
import type { View } from '../types';
import { useResource } from '../use-resource';
import { Bell, Search, X } from './icons';
import { Empty, ErrorNotice, Loading, RefreshButton } from './ui';
import { ResourceDrawer, type ResourceTarget } from '../resource-drawer';

function WorkspaceDialog({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const trigger = document.activeElement as HTMLElement | null;
    const dialog = ref.current!;
    dialog.showModal();
    (dialog.querySelector<HTMLInputElement>('input') || dialog.querySelector<HTMLButtonElement>('button'))?.focus();
    return () => { dialog.close(); if (trigger?.isConnected) trigger.focus(); };
  }, []);
  return <dialog ref={ref} className="workspace-dialog" aria-label={title} onCancel={(event) => { event.preventDefault(); onClose(); }} onClick={(event) => { if (event.target === event.currentTarget) { const rect = event.currentTarget.getBoundingClientRect(); if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) onClose(); } }}>
    <div className="workspace-dialog-heading"><h2>{title}</h2><button type="button" className="icon-button" aria-label={`${title} 닫기`} onClick={onClose}><X size={18} /></button></div>
    {children}
  </dialog>;
}

export function QuickLauncher({ items, navigate, onSearch }: { items: Array<{ id: View; label: string }>; navigate: (view: View) => void; onSearch: (query: string) => void }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k' && !event.isComposing) {
        // Do not open a second modal over an editor or confirmation dialog.
        if (document.querySelector('dialog[open]')) return;
        event.preventDefault(); setQuery(''); setSelected(0); setOpen(true);
      }
    };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, []);
  const filtered = items.filter((item) => item.label.toLowerCase().includes(query.trim().toLowerCase()));
  const actions = [
    ...(query.trim() ? [{ id: 'query', label: `“${query.trim()}” 근거로 질문하기`, run: () => onSearch(query.trim()) }] : []),
    ...filtered.map((item) => ({ ...item, run: () => navigate(item.id) })),
  ];
  const execute = (index: number) => { const action = actions[index]; if (action) { setOpen(false); action.run(); } };
  return <>
    <button type="button" className="quick-launch-button" aria-label="빠른 실행 열기" aria-keyshortcuts="Control+k Meta+k" onClick={() => { setQuery(''); setSelected(0); setOpen(true); }}><Search size={16} /><span>검색 및 빠른 실행</span><kbd>{/Mac/.test(navigator.platform) ? "⌘" : "Ctrl"} K</kbd></button>
    {open && <WorkspaceDialog title="빠른 실행" onClose={() => setOpen(false)}>
      <input className="launcher-input" role="combobox" aria-label="메뉴 또는 질문 찾기" aria-expanded="true" aria-controls="launcher-results" aria-autocomplete="list" aria-activedescendant={actions[selected] ? `launcher-${actions[selected].id}` : undefined} value={query} placeholder="메뉴 이름을 찾거나 업무 질문을 입력하세요" onChange={(event) => { setQuery(event.target.value); setSelected(0); }} onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); setSelected((index) => (index + (event.key === 'ArrowDown' ? 1 : -1) + actions.length) % Math.max(1, actions.length)); }
        if (event.key === 'Enter') { event.preventDefault(); execute(selected); }
      }} />
      <div id="launcher-results" role="listbox" aria-label="빠른 실행 결과" className="launcher-results">{actions.map((action, index) => <button type="button" role="option" aria-selected={selected === index} tabIndex={-1} id={`launcher-${action.id}`} key={action.id} ref={(element) => { if (selected === index) element?.scrollIntoView?.({ block: 'nearest' }); }} onMouseMove={() => setSelected(index)} onClick={() => execute(index)}><span>{action.label}</span><small>{action.id === 'query' ? '질문' : '이동'} ↵</small></button>)}</div>
      <p className="workspace-dialog-foot">↑ ↓ 선택 · Enter 실행 · Esc 닫기</p>
    </WorkspaceDialog>}
  </>;
}

type Notification = { id: string; change_type: string; target_type: string; target_id: string; target_title?: string; read_at?: string | null; created_at: string };
const changes: Record<string, string> = { 'document.version.created': '문서 새 버전', 'document.deleted': '문서 삭제', 'statement.superseded': '지식 변경', 'statement.created': '새로운 연결 지식' };

export function NotificationCenter({ scopeKey, view }: { scopeKey: string; view: View }) {
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<ResourceTarget | null>(null);
  const [subscriptions, setSubscriptions] = useState<Array<{ id: string; title: string; available: boolean }> | null>(null);
  const [more, setMore] = useState<{ notifications: Notification[]; cursor?: string | null } | null>(null);
  const [busy, setBusy] = useState(''), [failure, setFailure] = useState('');
  const pageRequest = useRef<AbortController | null>(null);
  const loader = useCallback((signal: AbortSignal) => api<{ total: number; unread?: number; cursor?: string | null; notifications?: Notification[] }>('/api/v1/notifications', { signal }), [scopeKey, view]);
  const { data, loading, error, reload } = useResource(loader);
  useEffect(() => { setMore(null); setSubscriptions(null); pageRequest.current?.abort(); setBusy(''); }, [scopeKey, view]);
  useEffect(() => { setMore(null); }, [data]);
  useEffect(() => () => pageRequest.current?.abort(), []);
  const rows = more?.notifications || data?.notifications || [], cursor = more ? more.cursor : data?.cursor;
  const run = async (key: string, operation: () => Promise<void>) => {
    if (busy) return; setBusy(key); setFailure('');
    try { await operation(); } catch (value) { setFailure(value instanceof Error ? value.message : '알림을 처리하지 못했습니다.'); }
    finally { setBusy(''); }
  };
  const read = (item: Notification, openTarget = false) => run(item.id, async () => {
    if (!item.read_at) await api(`/api/v1/notifications/${item.id}/read`, { method: 'PATCH', body: '{}' });
    await reload();
    if (openTarget) { setOpen(false); setTarget({ type: item.target_type as 'document' | 'entity', id: item.target_id, title: item.target_title || '구독한 자료' }); }
  });
  const showSubscriptions = () => run('subscriptions', async () => {
    pageRequest.current?.abort(); const controller = new AbortController(); pageRequest.current = controller;
    const response = await api<{ subscriptions: NonNullable<typeof subscriptions> }>('/api/v1/subscriptions', { signal: controller.signal });
    if (!controller.signal.aborted) setSubscriptions(response.subscriptions);
  });
  return <>
    <button type="button" className="notification-pill" aria-label={`알림 ${data?.unread ?? data?.total ?? 0}개 열기`} onClick={() => { setOpen(true); setSubscriptions(null); setFailure(''); void reload(); }}><Bell size={19} /><span>알림</span><b>{data?.unread ?? data?.total ?? 0}</b></button>
    {open && <WorkspaceDialog title="알림함" onClose={() => setOpen(false)}>
      <div className="notification-toolbar"><p>구독한 문서와 지식의 변경 사항</p><RefreshButton onClick={reload} loading={loading} /><button type="button" className="outline-button" disabled={!!busy} onClick={() => subscriptions ? setSubscriptions(null) : void showSubscriptions()}>{subscriptions ? '알림으로 돌아가기' : '구독 관리'}</button></div>
      {error && <ErrorNotice message={error} onRetry={reload} />}
      {failure && <ErrorNotice message={failure} />}
      {loading && <Loading label="알림을 확인하고 있습니다" />}
      {subscriptions ? <div className="notification-list">{!subscriptions.length && <Empty title="구독한 자료가 없습니다" body="자료 상세나 검색 화면에서 구독을 시작하세요." />}{subscriptions.map((item) => <article key={item.id}><div><strong>{item.title}</strong>{!item.available && <p>현재 자료 접근 권한이 없습니다.</p>}</div><button type="button" className="outline-button" disabled={!!busy} onClick={() => void run(item.id, async () => { await api(`/api/v1/subscriptions/${item.id}`, { method: 'DELETE' }); setSubscriptions((old) => old?.filter((entry) => entry.id !== item.id) || []); })}>구독 해지</button></article>)}</div>
        : <>{!loading && !error && !rows.length && <Empty title="새로운 변경 사항이 없습니다" body="검색 결과에서 자료를 구독하면 변경 사항을 이곳에서 확인할 수 있습니다." />}
          <div className="notification-list">{rows.map((item) => <article key={item.id}><div><strong>{changes[item.change_type] || '구독한 자료가 변경되었습니다'}</strong><p>{item.target_title || (item.target_type === 'document' ? '문서' : '연결 지식')}</p><time dateTime={item.created_at}>{formatDate(item.created_at)}</time>{item.read_at && <small> · 읽음</small>}</div><div className="notification-actions">{['document', 'entity'].includes(item.target_type) && <button type="button" className="outline-button" disabled={!!busy} onClick={() => void read(item, true)}>자료 열기</button>}{!item.read_at && <button type="button" className="text-button" disabled={!!busy} onClick={() => void read(item)}>읽음 처리</button>}</div></article>)}</div>
          {cursor && <button type="button" className="outline-button" disabled={!!busy} onClick={() => void run('more', async () => {
            pageRequest.current?.abort(); const controller = new AbortController(); pageRequest.current = controller;
            const response = await api<{ notifications: Notification[]; cursor?: string | null }>(`/api/v1/notifications?cursor=${encodeURIComponent(cursor)}`, { signal: controller.signal });
            if (!controller.signal.aborted) setMore({ ...response, notifications: [...rows, ...response.notifications] });
          })}>이전 알림 더 보기</button>}
        </>}
      <p className="workspace-dialog-foot">현재 계정에서 접근할 수 있는 자료의 알림만 표시합니다.</p>
    </WorkspaceDialog>}
    {target && <ResourceDrawer target={target} onClose={() => setTarget(null)} />}
  </>;
}

export function GettingStarted({ navigate }: { navigate: (view: View) => void }) {
  const [hidden, setHidden] = useState(() => { try { return localStorage.getItem('paikp-start-guide-hidden') === 'true'; } catch { return false; } });
  const change = (value: boolean) => { setHidden(value); try { localStorage.setItem('paikp-start-guide-hidden', String(value)); } catch { /* Preference storage is optional. */ } };
  if (hidden) return <button type="button" className="text-button" onClick={() => change(false)}>시작 안내 다시 보기</button>;
  return <section className="getting-started" aria-label="시작 안내"><div className="getting-started-heading"><div><span className="eyebrow">시작 안내</span><h2>문서에서 첫 답변까지</h2></div><button type="button" className="text-button" onClick={() => change(true)}>안내 접기</button></div><div className="getting-started-steps">{[
    { view: 'documents' as View, title: '문서 모으기', body: '파일을 업로드하고 처리 상태를 확인하세요.' },
    { view: 'search' as View, title: '근거로 질문하기', body: '업무 질문을 입력하고 답변의 원문을 확인하세요.' },
    { view: 'knowledge' as View, title: '팀 지식 찾아보기', body: '정리된 Wiki와 FAQ에서 업무 맥락을 확인하세요.' },
  ].map((step, index) => <button type="button" key={step.view} onClick={() => navigate(step.view)}><span>{index + 1}</span><div><strong>{step.title}</strong><p>{step.body}</p></div></button>)}</div></section>;
}
