import { useEffect, useState } from 'react';
import { App } from './App';
import { api, setAuthMode } from './api';
import { ErrorNotice, Loading } from './components/ui';

export type PortalIdentity = { mode: string; offline: boolean; principal: { displayName: string; roles: string[] } };
export function Portal() {
  const [identity, setIdentity] = useState<PortalIdentity | null>(null);
  const [login, setLogin] = useState(false);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    const expired = () => { setIdentity(null); setLogin(true); };
    window.addEventListener('paikp-session-expired', expired);
    setError(''); setLogin(false);
    void (async () => {
      const response = await fetch('/auth/config');
      if (!response.ok) throw new Error('로그인 설정을 불러오지 못했습니다.');
      const config = await response.json();
      setAuthMode(config.mode);
      if (config.mode === 'oidc' && !config.configured) throw new Error('관리자가 OIDC 로그인 설정을 완료해야 합니다.');
      const me = await api<{ principal: PortalIdentity['principal'] }>('/api/v1/me');
      if (active) setIdentity({ ...config, principal: me.principal });
    })().catch((e) => { if (active && e.status !== 401) setError(e.message); });
    return () => { active = false; window.removeEventListener('paikp-session-expired', expired); };
  }, [attempt]);
  if (identity) return <App identity={identity} />;
  return <main className="page"><section className="panel"><h1>PAIKP 지식 플랫폼</h1>
    {error ? <ErrorNotice message={error} onRetry={() => setAttempt((n) => n + 1)} /> : login
      ? <><p>조직 계정으로 로그인하세요. 만료된 로그인은 다시 인증하면 계속 사용할 수 있습니다.</p><a className="primary-button" href="/auth/login">조직 계정으로 로그인</a></>
      : <Loading label="로그인 상태를 확인하고 있습니다" />}
  </section></main>;
}
