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
  const [collectionQuery, setCollectionQuery] = useState('');
  const [credential, setCredential] = useState<Json | null>(null);
  const [showTokens, setShowTokens] = useState(false);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const selected = collections ?? data?.collections?.map((item: Json) => String(item.id)) ?? [];
  const visibleCollections = (data?.collections || []).filter((item: Json) => `${item.name} ${item.id}`.toLocaleLowerCase().includes(collectionQuery.trim().toLocaleLowerCase()));
  const clientConfig = (token: string) => JSON.stringify({ mcpServers: { cratos: { url: data?.endpoint, headers: { Authorization: `Bearer ${token}` } } } }, null, 2);
  const reuse = (connection: Json) => {
    if (!data || busy) return;
    setName(`${connection.name}`.slice(0, 100));
    setScopes(connection.scopes.filter((scope: string) => data.scopes.includes(scope)));
    setCollections(connection.collection_ids.filter((id: string) => data.collections.some((item: Json) => item.id === id)));
    setCollectionQuery(''); setError('');
    setNotice('현재 계정이 허용하는 범위만 가져왔습니다. 선택을 수정하고 새 연결을 발급하세요. 기존 연결은 유지되며 필요하면 별도로 회수하세요.');
    nameInput.current?.focus();
  };
  const create = async (event: React.FormEvent) => {
    event.preventDefault(); if (pending.current || loading) return;
    if (!name.trim()) { setError('Agent 이름을 입력하세요. 예: 내 MCP'); nameInput.current?.focus(); return; }
    if (!selected.length) { setError(data?.collections.length ? '접근할 자료를 1개 이상 선택하세요. 모두 선택 버튼을 사용할 수 있습니다.' : '접근 가능한 자료가 없습니다. 서비스 관리자에게 자료 접근 권한을 요청하세요.'); return; }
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
    {loadError && <ErrorNotice message={loadError} onRetry={reload} />}
    {notice && <p role="status" className="connection-notice">{notice}</p>}
    {data && !data.supported && <p>{data.mode === 'oidc' ? '외부 인증 서버에서 발급한 Bearer 토큰으로 MCP에 연결할 수 있습니다.' : '원격 연결을 발급하려면 로컬 계정 로그인을 설정하세요. 현재는 데모 모드입니다.'}</p>}
    {data?.supported && <>
      <p>Agent마다 접근할 자료와 작업을 선택하세요. 계정 권한이 바뀌거나 연결을 회수하면 Agent 접근에도 반영됩니다.</p>
      <p>연결 순서: 자료·작업 선택 → 연결 발급 → 클라이언트 설정 복사. 이 연결은 Bearer 인증을 사용합니다. OAuth 로그인만 지원하는 설치기에서는 사용할 수 없습니다.</p>
      <details><summary>Pi Agent 연결 방법과 오류 해결</summary>
        <p>Pi의 pi-mcp-adapter에서는 발급 후 복사한 설정의 cratos 항목을 사용자 설정 ~/.pi/agent/mcp.json의 mcpServers에 추가하세요. 기존 서버 항목은 유지하고 /reload 후 /mcp에서 상태를 확인하세요. 프로젝트 설정에 같은 이름이 있으면 그 설정도 확인하세요.</p>
        <p>401: Authorization 헤더 누락 또는 접근 토큰 만료를 확인하세요. OAuth 로그인 대신 Bearer 헤더가 전달되어야 합니다. 403: 자료·작업 권한과 클라이언트 요청 차단 여부를 확인하세요.</p>
        <p>발급된 접근 토큰은 1시간 후 갱신해야 합니다. 설정 JSON 복사만으로 자동 갱신되지는 않습니다.</p>
      </details>
      <label>MCP 주소<input aria-label="MCP 주소" readOnly value={data.endpoint} /></label>
      <button type="button" className="text-button" onClick={() => copy(data.endpoint, 'MCP 주소')}>MCP 주소 복사</button>
      <form noValidate onSubmit={create} className="connection-form">
        <div className="connection-fields"><label>Agent 이름<input ref={nameInput} aria-label="Agent 이름" required maxLength={100} value={name} onChange={(event) => setName(event.target.value)} placeholder="예: 개인 연구 Agent" disabled={busy} /></label>
          <label>연결 만료<select value={days} disabled={busy} onChange={(event) => setDays(event.target.value)}><option value="7">7일</option><option value="30">30일</option><option value="90">90일</option></select></label></div>
        <fieldset disabled={busy}><legend>허용할 작업</legend>
          <div className="connection-actions connection-wide">
            <button type="button" className="text-button" onClick={() => setScopes(['knowledge:read'])}>검색만 허용</button>
            {data.scopes.includes('documents:write') && data.scopes.includes('knowledge:propose') && <button type="button" className="text-button" onClick={() => setScopes(['knowledge:read', 'documents:write', 'knowledge:propose'])}>문서 수집·제안</button>}
            {data.scopes.includes('tasks:execute') && <button type="button" className="text-button" onClick={() => setScopes(['knowledge:read', 'tasks:execute'])}>검색·작업 실행</button>}
          </div>
          <p className="connection-wide">용도를 선택하면 아래 작업 권한이 교체됩니다. 필요한 작업만 추가로 체크하세요. 보이지 않는 권한은 사용자 관리에서 계정 역할을 먼저 확인하세요.</p>
          {data.scopes.map((scope: string) => <label className="connection-choice" key={scope}>
          <input aria-label={scopeNames[scope] || scope} type="checkbox" checked={scopes.includes(scope)} disabled={scope === 'knowledge:read'} onChange={(event) => setScopes((current) => event.target.checked ? [...current, scope] : current.filter((item) => item !== scope))} />{scopeNames[scope] || scope}</label>)}</fieldset>
        <fieldset disabled={busy}><legend>접근할 자료 · {selected.length}개 선택</legend>
          <label className="connection-wide">자료 검색<input type="search" aria-label="자료 검색" value={collectionQuery} onChange={(event) => setCollectionQuery(event.target.value)} placeholder="자료 이름 또는 ID" /></label>
          <div className="connection-actions">
            <button type="button" className="text-button" disabled={!data.collections.length} onClick={() => setCollections(data.collections.map((item: Json) => String(item.id)))}>모두 선택</button>
            <button type="button" className="text-button" disabled={!selected.length} onClick={() => setCollections([])}>모두 해제</button>
          </div>
          {!data.collections.length && <p>접근 가능한 자료가 없습니다. 서비스 관리자에게 사용자 관리에서 자료 접근 범위를 지정해 달라고 요청하세요.</p>}
          {collectionQuery.trim() && <div className="connection-actions connection-wide">
            <button type="button" className="text-button" disabled={!visibleCollections.length} onClick={() => setCollections([...new Set([...selected, ...visibleCollections.map((item: Json) => String(item.id))])])}>검색 결과 선택</button>
            <span>{visibleCollections.length}개 검색됨 · 모두 선택은 검색과 관계없이 전체 자료를 선택합니다.</span>
          </div>}
          {visibleCollections.map((collection: Json) => <label className="connection-choice" key={collection.id}>
          <input aria-label={collection.name} type="checkbox" checked={selected.includes(collection.id)} onChange={(event) => setCollections(event.target.checked ? [...selected, collection.id] : selected.filter((item: string) => item !== collection.id))} />{collection.name} ({collection.id})</label>)}</fieldset>
        <p>현재 {selected.length}개 자료 · {scopes.length}개 작업 · 연결 수명 {days}일. 새로 추가된 자료는 이 연결에 자동 포함되지 않습니다.</p>
        <p>Agent 이름을 직접 입력하고 접근할 자료를 1개 이상 선택한 뒤 연결 발급을 누르세요.</p>
        {error && <ErrorNotice message={error} />}
        <button className="primary-button" type="submit" disabled={busy || loading}>{busy ? '처리 중…' : '연결 발급'}</button>
      </form>
      {credential && <section className="connection-credential" aria-label="새 연결 자격 증명">
        <h3>연결 자격 증명이 발급되었습니다</h3><p>이 화면을 닫으면 토큰을 다시 볼 수 없습니다. 접근 토큰은 1시간 동안 유효하며 갱신 토큰으로 교체할 수 있습니다.</p>
        <label>접근 토큰<input aria-label="접근 토큰" type={showTokens ? 'text' : 'password'} readOnly autoComplete="off" value={credential.access_token} /></label>
        <button type="button" className="outline-button" onClick={() => copy(credential.access_token, '접근 토큰')}>접근 토큰 복사</button>
        <label>갱신 토큰<input aria-label="갱신 토큰" type={showTokens ? 'text' : 'password'} readOnly autoComplete="off" value={credential.refresh_token} /></label>
        <button type="button" className="outline-button" onClick={() => copy(credential.refresh_token, '갱신 토큰')}>갱신 토큰 복사</button>
        <div className="connection-actions"><button type="button" className="text-button" onClick={() => setShowTokens((value) => !value)}>{showTokens ? '토큰 숨기기' : '토큰 표시'}</button>
          <button type="button" className="text-button" onClick={() => setCredential(null)}>저장 완료·화면에서 지우기</button></div>
        <h3>클라이언트 설정 복사</h3>
        <p>아래 미리보기는 환경변수 CRATOS_ACCESS_TOKEN을 참조합니다. 환경변수를 지원하는 클라이언트에서 설정하거나, 접근 토큰 포함 설정을 복사해 사용하세요. 토큰 포함 설정은 비밀이므로 공유하거나 저장소에 커밋하지 마세요.</p>
        <pre aria-label="MCP 설정 미리보기">{clientConfig('${CRATOS_ACCESS_TOKEN}')}</pre>
        <div className="connection-actions">
          <button type="button" className="outline-button" onClick={() => copy(clientConfig('${CRATOS_ACCESS_TOKEN}'), '환경변수 설정')}>환경변수 설정 복사</button>
          <button type="button" className="outline-button" onClick={() => copy(clientConfig(credential.access_token), '접근 토큰 포함 설정')}>접근 토큰 포함 설정 복사</button>
        </div>
        <details><summary>토큰 갱신 방법</summary><p>MCP와 REST 요청에 Authorization: Bearer 접근_토큰 헤더를 넣으세요.</p>
          <p>갱신 주소: <code>{data.refresh_endpoint}</code></p><pre>{JSON.stringify({ grant_type: 'refresh_token', refresh_token: '보관한 갱신 토큰' }, null, 2)}</pre>
          <p>위 JSON을 POST로 보내고 응답의 두 토큰을 함께 교체하세요. 사용한 갱신 토큰을 다시 보내면 연결이 회수됩니다. 네트워크 오류로 갱신 결과를 받지 못했다면 이 화면에서 새 연결을 발급하세요.</p></details>
      </section>}
      <div className="connection-list">{data.connections.length === 0 && <p>아직 발급한 연결이 없습니다.</p>}
        {data.connections.map((connection: Json) => {
          const active = !connection.revoked_at && Date.parse(connection.expires_at) > Date.now();
          return <article key={connection.id}><div><h3>{connection.name}</h3><p>{connection.scopes.map((scope: string) => scopeNames[scope] || scope).join(' · ')}</p>
            <details><summary>자료 범위 확인 · {connection.collection_ids?.length || 0}개</summary>
              <ul>{(connection.collection_ids || []).map((id: string) => <li key={id}>{data.collections.find((item: Json) => item.id === id)?.name || '현재 접근할 수 없는 자료'} <code>{id}</code></li>)}</ul>
              <p>실제 접근은 이 연결의 범위와 현재 계정 권한을 모두 만족해야 합니다.</p>
            </details>
            <button type="button" className="text-button" disabled={busy} onClick={() => reuse(connection)}>이 설정으로 새 연결 준비</button>
            <small>{connection.revoked_at ? '회수됨' : active ? `만료 ${formatDate(connection.expires_at, true)}` : '만료됨'}{connection.last_used_at ? ` · 최근 사용 ${formatDate(connection.last_used_at, true)}` : ''}</small></div>
            {active && <button type="button" className="outline-button" disabled={busy} onClick={() => revoke(connection)} aria-label={`${connection.name} 연결 회수`}>연결 회수</button>}</article>;
        })}</div>
    </>}
  </section>;
}
