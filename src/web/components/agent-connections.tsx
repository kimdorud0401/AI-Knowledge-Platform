import { useRef, useState } from 'react';
import { api, formatDate } from '../api';
import { useResource } from '../use-resource';
import { ErrorNotice, Loading } from './ui';
import type { Json } from '../types';
import './agent-connections.css';

const loadConnections = (signal: AbortSignal) => api<Json>('/api/v1/agent-connections', { signal });
const scopeNames: Record<string, string> = {
  'knowledge:read': '자료 검색·질문·근거 읽기', 'documents:write': '원문 문서 수집·갱신',
  'knowledge:propose': '근거 기반 지식 변경 제안', 'tasks:execute': '작업 실행·취소',
  'workflows:write': '업무 흐름 작성·수정', 'workflows:execute': '업무 흐름 시작·재개·취소',
};
export function AgentConnections() {
  const { data, error: loadError, loading, reload } = useResource(loadConnections);
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState(['knowledge:read']);
  const [collections, setCollections] = useState<string[] | null>(null);
  const [days, setDays] = useState('30');
  const [credential, setCredential] = useState<Json | null>(null);
  const [showTokens, setShowTokens] = useState(false);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const selected = collections ?? data?.collections?.map((item: Json) => String(item.id)) ?? [];
  const create = async (event: React.FormEvent) => {
    event.preventDefault(); if (pending.current || !name.trim()) return;
    pending.current = true; setBusy(true); setError(''); setNotice(''); setCredential(null); setShowTokens(false);
    try {
      const result = await api<Json>('/api/v1/agent-connections', { method: 'POST', body: JSON.stringify({ name: name.trim(),
        scopes, collection_ids: selected, expires_in_days: Number(days) }) });
      setCredential(result); setName(''); reload();
    } catch (value) { setError(value instanceof Error ? value.message : '연결을 만들지 못했습니다.'); }
    finally { pending.current = false; setBusy(false); }
  };
  const revoke = async (connection: Json) => {
    if (pending.current) return; pending.current = true; setBusy(true); setError('');
    try {
      await api(`/api/v1/agent-connections/${connection.id}`, { method: 'DELETE' });
      if (credential?.connection_id === connection.id) setCredential(null);
      setNotice(`${connection.name} 연결을 회수했습니다.`); reload();
    } catch (value) { setError(value instanceof Error ? value.message : '연결을 회수하지 못했습니다.'); }
    finally { pending.current = false; setBusy(false); }
  };
  const copy = async (value: string, label: string) => {
    try { await navigator.clipboard.writeText(value); setNotice(`${label}을 복사했습니다.`); }
    catch { setError('복사하지 못했습니다. 값을 표시한 뒤 직접 복사하세요.'); }
  };
  return <section className="panel agent-connections" aria-label="원격 Agent 연결">
    <div className="panel-head"><div><span className="eyebrow">Remote agents</span><h2>원격 Agent 연결</h2></div></div>
    {loading && !data && <Loading label="Agent 연결을 불러오는 중입니다" />}
    {loadError && <ErrorNotice message={loadError} onRetry={reload} />}{error && <ErrorNotice message={error} />}
    {notice && <p role="status" className="connection-notice">{notice}</p>}
    {data && !data.supported && <p>{data.mode === 'oidc' ? '외부 인증 서버에서 발급한 Bearer 토큰으로 MCP에 연결할 수 있습니다.' : '원격 연결을 발급하려면 로컬 계정 로그인을 설정하세요. 현재는 데모 모드입니다.'}</p>}
    {data?.supported && <>
      <p>Agent마다 접근할 자료와 작업을 선택하세요. 계정 권한이 바뀌거나 연결을 회수하면 Agent 접근에도 반영됩니다.</p>
      <label>MCP 주소<input aria-label="MCP 주소" readOnly value={data.endpoint} /></label>
      <form onSubmit={create} className="connection-form">
        <div className="connection-fields"><label>Agent 이름<input aria-label="Agent 이름" required maxLength={100} value={name} onChange={(event) => setName(event.target.value)} placeholder="예: 개인 연구 Agent" disabled={busy} /></label>
          <label>연결 만료<select value={days} disabled={busy} onChange={(event) => setDays(event.target.value)}><option value="7">7일</option><option value="30">30일</option><option value="90">90일</option></select></label></div>
        <fieldset disabled={busy}><legend>허용할 작업</legend>{data.scopes.map((scope: string) => <label className="connection-choice" key={scope}>
          <input aria-label={scopeNames[scope] || scope} type="checkbox" checked={scopes.includes(scope)} disabled={scope === 'knowledge:read'} onChange={(event) => setScopes((current) => event.target.checked ? [...current, scope] : current.filter((item) => item !== scope))} />{scopeNames[scope] || scope}</label>)}</fieldset>
        <fieldset disabled={busy}><legend>접근할 자료</legend>{data.collections.map((collection: Json) => <label className="connection-choice" key={collection.id}>
          <input aria-label={collection.name} type="checkbox" checked={selected.includes(collection.id)} onChange={(event) => setCollections(event.target.checked ? [...selected, collection.id] : selected.filter((item: string) => item !== collection.id))} />{collection.name}</label>)}</fieldset>
        <button className="primary-button" type="submit" disabled={busy || !name.trim() || !selected.length}>{busy ? '처리 중…' : '연결 발급'}</button>
      </form>
      {credential && <section className="connection-credential" aria-label="새 연결 자격 증명">
        <h3>연결 자격 증명이 발급되었습니다</h3><p>이 화면을 닫으면 토큰을 다시 볼 수 없습니다. 접근 토큰은 1시간 동안 유효하며 갱신 토큰으로 교체할 수 있습니다.</p>
        <label>접근 토큰<input aria-label="접근 토큰" type={showTokens ? 'text' : 'password'} readOnly autoComplete="off" value={credential.access_token} /></label>
        <button type="button" className="outline-button" onClick={() => copy(credential.access_token, '접근 토큰')}>접근 토큰 복사</button>
        <label>갱신 토큰<input aria-label="갱신 토큰" type={showTokens ? 'text' : 'password'} readOnly autoComplete="off" value={credential.refresh_token} /></label>
        <button type="button" className="outline-button" onClick={() => copy(credential.refresh_token, '갱신 토큰')}>갱신 토큰 복사</button>
        <div className="connection-actions"><button type="button" className="text-button" onClick={() => setShowTokens((value) => !value)}>{showTokens ? '토큰 숨기기' : '토큰 표시'}</button>
          <button type="button" className="text-button" onClick={() => setCredential(null)}>저장 완료·화면에서 지우기</button></div>
        <details><summary>원격 클라이언트 연결 방법</summary><p>MCP와 REST 요청에 Authorization: Bearer 접근_토큰 헤더를 넣으세요.</p>
          <p>갱신 주소: <code>{data.refresh_endpoint}</code></p><pre>{JSON.stringify({ grant_type: 'refresh_token', refresh_token: '보관한 갱신 토큰' }, null, 2)}</pre>
          <p>위 JSON을 POST로 보내고 응답의 두 토큰을 함께 교체하세요. 사용한 갱신 토큰을 다시 보내면 연결이 회수됩니다. 네트워크 오류로 갱신 결과를 받지 못했다면 이 화면에서 새 연결을 발급하세요.</p></details>
      </section>}
      <div className="connection-list">{data.connections.length === 0 && <p>아직 발급한 연결이 없습니다.</p>}
        {data.connections.map((connection: Json) => {
          const active = !connection.revoked_at && Date.parse(connection.expires_at) > Date.now();
          return <article key={connection.id}><div><h3>{connection.name}</h3><p>{connection.scopes.map((scope: string) => scopeNames[scope] || scope).join(' · ')}</p>
            <small>{connection.revoked_at ? '회수됨' : active ? `만료 ${formatDate(connection.expires_at, true)}` : '만료됨'}{connection.last_used_at ? ` · 최근 사용 ${formatDate(connection.last_used_at, true)}` : ''}</small></div>
            {active && <button type="button" className="outline-button" disabled={busy} onClick={() => revoke(connection)} aria-label={`${connection.name} 연결 회수`}>연결 회수</button>}</article>;
        })}</div>
    </>}
  </section>;
}
