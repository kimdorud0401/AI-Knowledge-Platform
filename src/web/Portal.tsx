import { useEffect, useState } from 'react';
import { App } from './App';
import { api, setAuthMode } from './api';
import { ErrorNotice, Loading, SuccessNotice } from './components/ui';

type Account = { email: string; username: string; must_change_password: boolean };
export type PortalIdentity = {
  mode: string;
  offline: boolean;
  principal: { displayName: string; roles: string[]; email?: string; username?: string; principalId?: string };
  account?: Account;
};
type AuthConfig = { mode: string; offline: boolean; configured: boolean; registration_open?: boolean };

export function Portal() {
  const [identity, setIdentity] = useState<PortalIdentity | null>(null);
  const [authConfig, setAuthConfig] = useState<AuthConfig | null>(null);
  const [ready, setReady] = useState(false);
  const [form, setForm] = useState<'login' | 'register'>('login');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [loginForm, setLoginForm] = useState({ identifier: '', password: '' });
  const [registration, setRegistration] = useState({ display_name: '', email: '', password: '' });
  const [passwordForm, setPasswordForm] = useState({ current_password: '', new_password: '', confirm: '' });

  const loadIdentity = async (cfg: AuthConfig) => {
    const me = await api<{ principal: PortalIdentity['principal']; account?: Account }>('/api/v1/me');
    setIdentity({ ...cfg, principal: { ...me.principal, email: me.account?.email, username: me.account?.username }, account: me.account });
  };

  useEffect(() => {
    let active = true;
    const expired = () => { setIdentity(null); setForm('login'); setReady(true); };
    window.addEventListener('paikp-session-expired', expired);
    setError(''); setNotice(''); setReady(false);
    void (async () => {
      const response = await fetch('/auth/config');
      if (!response.ok) throw new Error('로그인 설정을 불러오지 못했습니다.');
      const cfg = await response.json() as AuthConfig;
      setAuthMode(cfg.mode);
      if (cfg.mode === 'oidc' && !cfg.configured) throw new Error('관리자가 OIDC 로그인 설정을 완료해야 합니다.');
      if (active) setAuthConfig(cfg);
      try {
        await loadIdentity(cfg);
      } catch (e) {
        if ((e as { status?: number }).status !== 401) throw e;
        if (active) { setIdentity(null); setForm('login'); }
      }
      if (active) setReady(true);
    })().catch((e) => { if (active) { setError(e instanceof Error ? e.message : '로그인 상태를 확인하지 못했습니다.'); setReady(true); } });
    return () => { active = false; window.removeEventListener('paikp-session-expired', expired); };
  }, [attempt]);

  const submitLogin = async (event: React.FormEvent) => {
    event.preventDefault(); setBusy(true); setError('');
    try {
      await api('/auth/local/login', { method: 'POST', body: JSON.stringify(loginForm) });
      if (authConfig) await loadIdentity(authConfig);
    } catch (e) { setError(e instanceof Error ? e.message : '로그인하지 못했습니다.'); }
    finally { setBusy(false); }
  };
  const submitRegistration = async (event: React.FormEvent) => {
    event.preventDefault(); setBusy(true); setError(''); setNotice('');
    try {
      const result = await api<{ detail: string }>('/auth/local/register', { method: 'POST', body: JSON.stringify(registration) });
      setNotice(result.detail); setRegistration({ display_name: '', email: '', password: '' }); setForm('login');
    } catch (e) { setError(e instanceof Error ? e.message : '가입 신청을 처리하지 못했습니다.'); }
    finally { setBusy(false); }
  };
  const submitPasswordChange = async (event: React.FormEvent) => {
    event.preventDefault(); setError(''); setNotice('');
    if (passwordForm.new_password !== passwordForm.confirm) { setError('새 비밀번호 확인이 일치하지 않습니다.'); return; }
    setBusy(true);
    try {
      await api('/auth/change-password', { method: 'POST', body: JSON.stringify({ current_password: passwordForm.current_password, new_password: passwordForm.new_password }) });
      setPasswordForm({ current_password: '', new_password: '', confirm: '' });
      if (authConfig) await loadIdentity(authConfig);
    } catch (e) { setError(e instanceof Error ? e.message : '비밀번호를 변경하지 못했습니다.'); }
    finally { setBusy(false); }
  };

  if (identity && !(identity.account?.must_change_password)) return <App identity={identity} />;
  if (!ready) return <main className="page"><section className="panel"><h1>PAIKP 지식 플랫폼</h1><Loading label="로그인 상태를 확인하고 있습니다" /></section></main>;

  const local = authConfig?.mode === 'local';
  return <main className="auth-page">
    <section className="auth-card" aria-labelledby="auth-title">
      <div className="auth-brand"><div className="brand-mark" aria-hidden="true"><span /><span /><span /></div><span>PAIKP</span></div>
      <span className="eyebrow">Evidence knowledge</span>
      {identity?.account?.must_change_password ? <>
        <h1 id="auth-title">관리자 비밀번호 변경</h1>
        <p>계정 보호를 위해 계속 사용하기 전에 새 비밀번호를 설정하세요. 10자 이상으로 입력해야 합니다.</p>
        <form className="auth-form" onSubmit={submitPasswordChange}>
          <input type="hidden" name="username" autoComplete="username" value={identity.account?.email || 'admin'} readOnly />
          <label>현재 비밀번호<input aria-label="현재 비밀번호" autoComplete="current-password" type="password" required value={passwordForm.current_password} onChange={(e) => setPasswordForm({ ...passwordForm, current_password: e.target.value })} /></label>
          <label>새 비밀번호<input aria-label="새 비밀번호" autoComplete="new-password" type="password" minLength={10} maxLength={128} required value={passwordForm.new_password} onChange={(e) => setPasswordForm({ ...passwordForm, new_password: e.target.value })} /></label>
          <label>새 비밀번호 확인<input aria-label="새 비밀번호 확인" autoComplete="new-password" type="password" minLength={10} maxLength={128} required value={passwordForm.confirm} onChange={(e) => setPasswordForm({ ...passwordForm, confirm: e.target.value })} /></label>
          {error && <ErrorNotice message={error} />}
          <button className="primary-button wide" disabled={busy}>{busy ? '변경 중…' : '비밀번호 변경하고 계속'}</button>
        </form>
      </> : local ? <>
        <h1 id="auth-title">{form === 'login' ? '다시 만나 반갑습니다' : '계정 만들기'}</h1>
        <p>{form === 'login' ? '이메일 또는 관리자 계정으로 로그인하세요.' : '이메일로 가입 신청을 보내면 관리자가 승인 후 계정을 활성화합니다.'}</p>
        {form === 'login' ? <form className="auth-form" onSubmit={submitLogin}>
          <label>이메일 또는 사용자 이름<input aria-label="이메일 또는 사용자 이름" autoComplete="username" value={loginForm.identifier} onChange={(e) => setLoginForm({ ...loginForm, identifier: e.target.value })} required /></label>
          <label>비밀번호<input aria-label="비밀번호" autoComplete="current-password" type="password" value={loginForm.password} onChange={(e) => setLoginForm({ ...loginForm, password: e.target.value })} required /></label>
          {error && <ErrorNotice message={error} />}{notice && <SuccessNotice message={notice} />}
          <button className="primary-button wide" disabled={busy}>{busy ? '확인 중…' : '로그인'}</button>
          {authConfig?.registration_open && <button className="auth-link" type="button" onClick={() => { setError(''); setNotice(''); setForm('register'); }}>처음 오셨나요? 이메일로 가입</button>}
        </form> : <form className="auth-form" onSubmit={submitRegistration}>
          <label>이름<input aria-label="이름" autoComplete="name" maxLength={100} value={registration.display_name} onChange={(e) => setRegistration({ ...registration, display_name: e.target.value })} required /></label>
          <label>이메일<input aria-label="이메일" autoComplete="email" type="email" maxLength={254} value={registration.email} onChange={(e) => setRegistration({ ...registration, email: e.target.value })} required /></label>
          <label>비밀번호<input aria-label="비밀번호" autoComplete="new-password" type="password" minLength={10} maxLength={128} value={registration.password} onChange={(e) => setRegistration({ ...registration, password: e.target.value })} required /><small>10자 이상</small></label>
          {error && <ErrorNotice message={error} />}
          <button className="primary-button wide" disabled={busy}>{busy ? '신청 중…' : '가입 신청'}</button>
          <button className="auth-link" type="button" onClick={() => { setError(''); setForm('login'); }}>로그인으로 돌아가기</button>
        </form>}
      </> : <>
        <h1 id="auth-title">PAIKP 지식 플랫폼</h1>
        {error ? <ErrorNotice message={error} onRetry={() => setAttempt((n) => n + 1)} /> : <><p>조직 계정으로 안전하게 로그인하세요.</p><a className="primary-button" href="/auth/login">조직 계정으로 로그인</a></>}
      </>}
      {local && <small className="auth-footnote">계정 신청은 관리자 승인 후 활성화됩니다.</small>}
    </section>
  </main>;
}
