import { useEffect, useState } from 'react';
import { api } from '../api';
import { Empty, Loading, PageHeading } from '../components/ui';
import { UsersRound } from '../components/icons';

type User = {
  id: string; username: string; email: string; display_name: string;
  roles: string[]; collection_ids: string[]; clearance: 'public' | 'internal' | 'confidential' | 'restricted'; status: 'pending' | 'active' | 'disabled';
  must_change_password: boolean; last_login_at: string | null; created_at: string;
};
type Draft = { display_name: string; clearance: User['clearance']; status: User['status']; roles: string[]; collection_ids: string };
const roleOptions = [
  ['employee', '직원'], ['knowledge-curator', '지식 편집자'],
  ['knowledge-admin', '지식 관리자'], ['admin', '서비스 관리자'],
] as const;
const statusLabel: Record<User['status'], string> = { pending: '승인 대기', active: '활성', disabled: '중지' };

export function UsersView() {
  const [users, setUsers] = useState<User[]>([]);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [passwords, setPasswords] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const refresh = async () => {
    const result = await api<{ users: User[] }>('/api/v1/admin/users');
    setUsers(result.users);
    setDrafts(Object.fromEntries(result.users.map((user) => [user.id, {
      display_name: user.display_name, clearance: user.clearance, status: user.status, roles: user.roles, collection_ids: user.collection_ids.join(', '),
    }])));
  };
  useEffect(() => {
    let active = true;
    void api<{ users: User[] }>('/api/v1/admin/users').then((result) => {
      if (!active) return;
      setUsers(result.users);
      setDrafts(Object.fromEntries(result.users.map((user) => [user.id, {
        display_name: user.display_name, clearance: user.clearance, status: user.status, roles: user.roles, collection_ids: user.collection_ids.join(', '),
      }])));
    }).catch((e) => { if (active) setError(e instanceof Error ? e.message : '사용자 목록을 불러오지 못했습니다.'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);
  const changeDraft = (user: User, changes: Partial<Draft>) => setDrafts((current) => ({ ...current,
    [user.id]: { ...current[user.id], display_name: user.display_name, clearance: user.clearance, status: user.status, roles: user.roles, collection_ids: user.collection_ids.join(', '), ...changes },
  }));
  const save = async (user: User) => {
    const draft = drafts[user.id]; setBusy(user.id); setError(''); setNotice('');
    try {
      const collection_ids = draft.collection_ids.split(',').map((value) => value.trim()).filter(Boolean);
      await api(`/api/v1/admin/users/${encodeURIComponent(user.id)}`, { method: 'PATCH', body: JSON.stringify({ display_name: draft.display_name, clearance: draft.clearance, status: draft.status, roles: draft.roles, collection_ids }) });
      await refresh(); setNotice(`${user.email} 계정 설정을 저장했습니다.`);
    } catch (e) { setError(e instanceof Error ? e.message : '사용자 설정을 저장하지 못했습니다.'); }
    finally { setBusy(''); }
  };
  const resetPassword = async (user: User) => {
    const password = passwords[user.id] || '';
    setBusy(`${user.id}:password`); setError(''); setNotice('');
    try {
      await api(`/api/v1/admin/users/${encodeURIComponent(user.id)}/password`, { method: 'POST', body: JSON.stringify({ password }) });
      setPasswords((current) => ({ ...current, [user.id]: '' })); await refresh();
      setNotice(`${user.email}의 비밀번호를 초기화했습니다. 다음 로그인 때 변경해야 합니다.`);
    } catch (e) { setError(e instanceof Error ? e.message : '비밀번호를 초기화하지 못했습니다.'); }
    finally { setBusy(''); }
  };

  return <div className="page">
    <PageHeading eyebrow="Access control" title="사용자 관리" description="가입 신청을 승인하고 계정 역할과 문서 접근 범위를 관리합니다." />
    {notice && <p className="users-notice" role="status">{notice}</p>}{error && <p className="users-error" role="alert">{error}</p>}
    {loading ? <Loading label="사용자 목록을 불러오고 있습니다" /> : users.length === 0
      ? <Empty icon={UsersRound} title="등록된 사용자가 없습니다" body="이메일 가입 신청이 들어오면 이 화면에서 승인할 수 있습니다." />
      : <section className="users-list" aria-label="사용자 계정">
        {users.map((user) => {
          const draft = drafts[user.id] || { display_name: user.display_name, clearance: user.clearance, status: user.status, roles: user.roles, collection_ids: user.collection_ids.join(', ') };
          return <article className="user-card panel" key={user.id}>
            <header className="user-card-head"><div><span className={`user-status status-${user.status}`}>{statusLabel[user.status]}</span><h2>{user.display_name}</h2><p>{user.email} · {user.username}</p></div><small>가입 {new Intl.DateTimeFormat('ko-KR').format(new Date(user.created_at))}</small></header>
            <div className="user-controls">
              <label>표시 이름<input aria-label={`${user.email} 표시 이름`} value={draft.display_name} maxLength={100} onChange={(e) => changeDraft(user, { display_name: e.target.value })} /></label>
              <label>계정 상태<select value={draft.status} onChange={(e) => changeDraft(user, { status: e.target.value as User['status'] })}>
                <option value="pending">승인 대기</option><option value="active">활성</option><option value="disabled">중지</option>
              </select></label>
              <label>문서 보안 등급<select value={draft.clearance} onChange={(e) => changeDraft(user, { clearance: e.target.value as User['clearance'] })}>
                <option value="public">공개</option><option value="internal">사내</option><option value="confidential">기밀</option><option value="restricted">제한</option>
              </select></label>
              <label>Collection ID<input aria-label={`${user.email} Collection ID`} value={draft.collection_ids} onChange={(e) => changeDraft(user, { collection_ids: e.target.value })} placeholder="예: col_policies, col_projects" /><small>쉼표로 구분 · 비우면 문서 검색 권한 없음</small></label>
            </div>
            <fieldset className="user-roles"><legend>역할</legend>{roleOptions.map(([value, label]) => <label key={value}><input aria-label={`${user.email} ${label}`} type="checkbox" checked={draft.roles.includes(value)} disabled={value === 'employee'} onChange={(e) => changeDraft(user, { roles: e.target.checked ? [...new Set([...draft.roles, value])] : draft.roles.filter((role) => role !== value) })} />{label}</label>)}</fieldset>
            <div className="user-card-actions"><button className="primary-button" disabled={busy === user.id} onClick={() => void save(user)}>{busy === user.id ? '저장 중…' : user.status === 'pending' && draft.status === 'active' ? '승인하고 저장' : '변경 저장'}</button></div>
            <details className="user-reset"><summary>비밀번호 초기화</summary><div><label>{user.email} 새 임시 비밀번호<input aria-label={`${user.email} 새 임시 비밀번호`} type="password" autoComplete="new-password" minLength={15} maxLength={128} value={passwords[user.id] || ''} onChange={(e) => setPasswords((current) => ({ ...current, [user.id]: e.target.value }))} /></label><button className="outline-button" disabled={busy === `${user.id}:password` || (passwords[user.id] || '').length < 15} onClick={() => void resetPassword(user)}>{busy === `${user.id}:password` ? '초기화 중…' : '초기화하고 강제 변경'}</button></div></details>
          </article>;
        })}
      </section>}
  </div>;
}
