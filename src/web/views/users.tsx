import { useEffect, useState } from 'react';
import { api } from '../api';
import { Empty, ErrorNotice, Loading, PageHeading, RefreshButton, SuccessNotice } from '../components/ui';
import { UsersRound } from '../components/icons';
import { useResource } from '../use-resource';

type User = {
  id: string; username: string; email: string; display_name: string;
  roles: string[]; collection_ids: string[]; project_ids?: string[]; clearance: 'public' | 'internal' | 'confidential' | 'restricted'; status: 'pending' | 'active' | 'disabled';
  must_change_password: boolean; last_login_at: string | null; created_at: string;
};
type Draft = { display_name: string; clearance: User['clearance']; status: User['status']; roles: string[]; collection_ids: string[]; project_ids: string };
const roleOptions = [
  ['employee', '직원'], ['knowledge-curator', '지식 편집자'],
  ['knowledge-admin', '지식 관리자'], ['admin', '서비스 관리자'],
] as const;
const statusLabel: Record<User['status'], string> = { pending: '승인 대기', active: '활성', disabled: '중지' };

const loadUsers = async (signal: AbortSignal) => {
  const [users, collections] = await Promise.all([
    api<{ users: User[] }>('/api/v1/admin/users', { signal }),
    api<{ collections: { id: string; name: string }[] }>('/api/v1/collections', { signal }),
  ]);
  return { ...users, ...collections };
};
const userDraft = (user: User): Draft => ({ display_name: user.display_name, clearance: user.clearance, status: user.status, roles: user.roles, collection_ids: user.collection_ids, project_ids: (user.project_ids || []).join(', ') });

export function UsersView() {
  const [users, setUsers] = useState<User[]>([]);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [passwords, setPasswords] = useState<Record<string, string>>({});
  const { data, loading, error: loadError, reload } = useResource(loadUsers);
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    if (data) { setUsers(data.users); setDrafts(Object.fromEntries(data.users.map((user) => [user.id, userDraft(user)]))); }
  }, [data]);
  const changeDraft = (user: User, changes: Partial<Draft>) => setDrafts((current) => ({ ...current,
    [user.id]: { ...(current[user.id] || userDraft(user)), ...changes },
  }));
  const save = async (user: User) => {
    if (busy) return;
    const draft = drafts[user.id]; setBusy(user.id); setError(''); setNotice('');
    try {
      const collection_ids = draft.collection_ids;
      const updated = await api<User>(`/api/v1/admin/users/${encodeURIComponent(user.id)}`, { method: 'PATCH', body: JSON.stringify({ display_name: draft.display_name, clearance: draft.clearance, status: draft.status, roles: draft.roles, collection_ids, project_ids: draft.project_ids.split(',').map((value) => value.trim()).filter(Boolean) }) });
      setUsers((current) => current.map((item) => item.id === updated.id ? updated : item));
      setDrafts((current) => ({ ...current, [updated.id]: userDraft(updated) })); setNotice(`${user.email} 계정 설정을 저장했습니다.`);
    } catch (e) { setError(e instanceof Error ? e.message : '사용자 설정을 저장하지 못했습니다.'); }
    finally { setBusy(''); }
  };
  const resetPassword = async (user: User) => {
    if (busy) return;
    const password = passwords[user.id] || '';
    setBusy(`${user.id}:password`); setError(''); setNotice('');
    try {
      await api(`/api/v1/admin/users/${encodeURIComponent(user.id)}/password`, { method: 'POST', body: JSON.stringify({ password }) });
      setPasswords((current) => ({ ...current, [user.id]: '' }));
      setUsers((current) => current.map((item) => item.id === user.id ? { ...item, must_change_password: true } : item));
      setNotice(`${user.email}의 비밀번호를 초기화했습니다. 다음 로그인 때 변경해야 합니다.`);
    } catch (e) { setError(e instanceof Error ? e.message : '비밀번호를 초기화하지 못했습니다.'); }
    finally { setBusy(''); }
  };

  return <div className="page">
    <PageHeading eyebrow="Access control" title="사용자 관리" description="가입 신청을 승인하고 계정 역할과 문서 접근 범위를 관리합니다." actions={<RefreshButton onClick={reload} loading={loading} disabled={Boolean(busy)} />} />
    {notice && <SuccessNotice message={notice} />}{(error || loadError) && <ErrorNotice message={error || loadError} onRetry={() => { setError(''); void reload(); }} />}
    {loading ? <Loading label="사용자 목록을 불러오고 있습니다" /> : loadError ? null : users.length === 0
      ? <Empty icon={UsersRound} title="등록된 사용자가 없습니다" body="이메일 가입 신청이 들어오면 이 화면에서 승인할 수 있습니다." />
      : <section className="users-list" aria-label="사용자 계정">
        {users.map((user) => {
          const draft = drafts[user.id] || { display_name: user.display_name, clearance: user.clearance, status: user.status, roles: user.roles, collection_ids: user.collection_ids, project_ids: (user.project_ids || []).join(', ') };
          return <article className="user-card panel" key={user.id}>
            <header className="user-card-head"><div><span className={`user-status status-${user.status}`}>{statusLabel[user.status]}</span><h2>{user.display_name}</h2><p>{user.email} · {user.username}</p></div><small>가입 {new Intl.DateTimeFormat('ko-KR').format(new Date(user.created_at))}</small></header>
            <div className="user-controls">
              <label>표시 이름<input disabled={Boolean(busy)} aria-label={`${user.email} 표시 이름`} value={draft.display_name} maxLength={100} onChange={(e) => changeDraft(user, { display_name: e.target.value })} /></label>
              <label>계정 상태<select disabled={Boolean(busy)} value={draft.status} onChange={(e) => changeDraft(user, { status: e.target.value as User['status'] })}>
                <option value="pending">승인 대기</option><option value="active">활성</option><option value="disabled">중지</option>
              </select></label>
              <label>문서 보안 등급<select disabled={Boolean(busy)} value={draft.clearance} onChange={(e) => changeDraft(user, { clearance: e.target.value as User['clearance'] })}>
                <option value="public">공개</option><option value="internal">사내</option><option value="confidential">기밀</option><option value="restricted">제한</option>
              </select></label>

              <label>프로젝트 접근 ID<input disabled={Boolean(busy)} aria-label={`${user.email} 프로젝트 접근 ID`} value={draft.project_ids} onChange={(e) => changeDraft(user, { project_ids: e.target.value })} placeholder="예: prj_atlas" /><small>{draft.roles.includes('admin') ? '서비스 관리자는 모든 프로젝트에 접근합니다.' : '쉼표로 구분 · 비우면 프로젝트 문서 접근 불가'}</small></label>
            </div>
            <fieldset className="user-roles user-collections" disabled={Boolean(busy)}>
              <legend>{user.email} 자료 접근 범위</legend>
              <div className="user-collection-actions">
                <button type="button" className="text-button" disabled={!data?.collections.length} onClick={() => changeDraft(user, { collection_ids: [...new Set([...draft.collection_ids, ...(data?.collections.map((item) => item.id) || [])])] })}>모두 선택</button>
                <button type="button" className="text-button" disabled={!draft.collection_ids.length} onClick={() => changeDraft(user, { collection_ids: [] })}>모두 해제</button>
                <span>{draft.collection_ids.length}개 선택</span>
              </div>
              {data?.collections.map((collection) => <label key={collection.id}>
                <input type="checkbox" checked={draft.collection_ids.includes(collection.id)} onChange={(event) => changeDraft(user, { collection_ids: event.target.checked ? [...draft.collection_ids, collection.id] : draft.collection_ids.filter((id) => id !== collection.id) })} />
                <span>{collection.name}<small>{collection.id}</small></span>
              </label>)}
              {draft.collection_ids.filter((id) => !data?.collections.some((item) => item.id === id)).map((id) => <label key={id}>
                <input type="checkbox" checked onChange={() => changeDraft(user, { collection_ids: draft.collection_ids.filter((value) => value !== id) })} />목록에 없는 기존 접근 ID: {id}
              </label>)}
              {!data?.collections.length && <p>선택할 자료가 없습니다.</p>}
              <p>{draft.roles.includes('admin') ? '서비스 관리자는 선택과 관계없이 모든 컬렉션에 접근합니다. 문서 보안 등급은 별도 적용됩니다.' : '선택하지 않으면 문서 검색 권한이 없습니다. 선택 후 변경 저장을 누르세요.'}</p>
            </fieldset>
            <fieldset className="user-roles"><legend>역할</legend>{roleOptions.map(([value, label]) => <label key={value}><input aria-label={`${user.email} ${label}`} type="checkbox" checked={draft.roles.includes(value)} disabled={Boolean(busy) || value === 'employee'} onChange={(e) => changeDraft(user, { roles: e.target.checked ? [...new Set([...draft.roles, value])] : draft.roles.filter((role) => role !== value) })} />{label}</label>)}</fieldset>
            <p className="user-agent-summary">
              MCP · {draft.status !== 'active' ? '활성 계정만 연결할 수 있습니다.' : !draft.collection_ids.length && !draft.roles.includes('admin') ? '자료를 한 개 이상 선택하면 연결을 발급할 수 있습니다.' :
                draft.roles.some(role => ['admin', 'knowledge-admin', 'knowledge-curator', 'platform-admin'].includes(role)) ? '검색 외에 문서 수집, 변경 제안, 작업 실행 권한을 앱에 위임할 수 있습니다.' : '자료 검색과 질문만 위임할 수 있습니다.'}
            </p>
            <div className="user-card-actions"><button className="primary-button" disabled={Boolean(busy) || !draft.display_name.trim()} onClick={() => void save(user)}>{busy === user.id ? '저장 중…' : user.status === 'pending' && draft.status === 'active' ? '승인하고 저장' : '변경 저장'}</button></div>
            <details className="user-reset"><summary>비밀번호 초기화</summary><form onSubmit={(event) => { event.preventDefault(); void resetPassword(user); }}><input type="hidden" name="username" autoComplete="username" value={user.email} readOnly /><label>{user.email} 새 임시 비밀번호<input disabled={Boolean(busy)} aria-label={`${user.email} 새 임시 비밀번호`} type="password" autoComplete="new-password" required minLength={10} maxLength={128} value={passwords[user.id] || ''} onChange={(e) => setPasswords((current) => ({ ...current, [user.id]: e.target.value }))} /></label><button className="outline-button" disabled={Boolean(busy) || (passwords[user.id] || '').length < 10} type="submit">{busy === `${user.id}:password` ? '초기화 중…' : '초기화하고 강제 변경'}</button></form></details>
          </article>;
        })}
      </section>}
  </div>;
}
