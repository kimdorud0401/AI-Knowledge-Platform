import { useState } from 'react';
import { api } from '../api';
import { ErrorNotice, PageHeading, SuccessNotice } from '../components/ui';

export function AccountView({ email }: { email?: string }) {
  const [currentPassword, setCurrentPassword] = useState('');
  const [nextPassword, setNextPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault(); if (busy) return; setMessage(''); setError('');
    if (nextPassword !== confirm) { setError('새 비밀번호 확인이 일치하지 않습니다.'); return; }
    setBusy(true);
    try {
      await api('/auth/change-password', { method: 'POST', body: JSON.stringify({ current_password: currentPassword, new_password: nextPassword }) });
      setCurrentPassword(''); setNextPassword(''); setConfirm(''); setMessage('비밀번호를 변경했습니다.');
    } catch (e) { setError(e instanceof Error ? e.message : '비밀번호를 변경하지 못했습니다.'); }
    finally { setBusy(false); }
  };
  return <div className="page">
    <PageHeading eyebrow="Account security" title="계정 설정" description="로그인 비밀번호를 안전하게 변경합니다." />
    <section className="panel account-panel"><p className="account-email">로그인 계정 <b>{email || '이메일 계정'}</b></p>
      <form className="auth-form" onSubmit={submit}>
        <input type="hidden" autoComplete="username" name="username" value={email || ''} readOnly />
        <label>현재 비밀번호<input disabled={busy} aria-label="현재 비밀번호" type="password" autoComplete="current-password" required value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} /></label>
        <label>새 비밀번호<input disabled={busy} aria-label="새 비밀번호" type="password" autoComplete="new-password" minLength={10} maxLength={128} required value={nextPassword} onChange={(e) => setNextPassword(e.target.value)} /><small>10자 이상 입력하세요.</small></label>
        <label>새 비밀번호 확인<input disabled={busy} aria-label="새 비밀번호 확인" type="password" autoComplete="new-password" minLength={10} maxLength={128} required value={confirm} onChange={(e) => setConfirm(e.target.value)} /></label>
        {error && <ErrorNotice message={error} />}{message && <SuccessNotice message={message} />}
        <button className="primary-button" disabled={busy}>{busy ? '변경 중…' : '비밀번호 변경'}</button>
      </form>
    </section>
  </div>;
}
