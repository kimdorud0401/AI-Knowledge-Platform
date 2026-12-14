import { useEffect, useRef, useState } from 'react';
import { api, formatDate } from '../api';
import { useResource } from '../use-resource';
import { ErrorNotice, Loading, RefreshButton } from './ui';
import { Check, Copy, KeyRound, Plug, ShieldCheck } from './icons';
import { ClientHelp, ClientPicker, ClientSetup, ConnectionTest, PiLocalSetup, SearchTrial, type Client } from './mcp-client';
import { statusLabels } from '../labels';
import type { Json } from '../types';
import './agent-connections.css';

const loadConnections = (signal: AbortSignal) => api<Json>('/api/v1/agent-connections', { signal });
const scopeNames: Record<string, string> = {
  'knowledge:read': '자료 검색·질문·근거 읽기', 'documents:write': '원문 문서 수집·갱신',
  'knowledge:propose': '근거 기반 지식 변경 제안', 'tasks:execute': '작업 실행·취소',
  'workflows:write': '업무 흐름 작성·수정', 'workflows:execute': '업무 흐름 시작·재개·취소',
};
const presets: [string, string[]][] = [
  ['검색만 허용', ['knowledge:read']],
  ['문서 수집·제안', ['knowledge:read', 'documents:write', 'knowledge:propose']],
  ['검색·작업 실행', ['knowledge:read', 'tasks:execute']],
  ['업무 흐름 실행', ['knowledge:read', 'workflows:execute']],
];
const deadlines: Record<string, string> = { '3600': '1시간', '86400': '1일', '604800': '7일', '2592000': '30일', '7776000': '90일', custom: '직접 지정', never: '무기한' };
const until = (value?: string | null) => value === null ? '무기한' : value ? formatDate(value, true) : '확인 필요';
const toggle = (group: string[], id: string) => group.includes(id) ? group.filter(item => item !== id) : [...group, id];

export function AgentConnections() {
  const { data, error: loadError, loading, reload } = useResource(loadConnections);
  const [client, setClient] = useState<Client>('pi');
  const [name, setName] = useState('');
  const [requestedScopes, setScopes] = useState(['knowledge:read']);
  const [collections, setCollections] = useState<string[] | null>(null);
  const [projects, setProjects] = useState<string[] | null>(null);
  const [level, setLevel] = useState('');
  const [duration, setDuration] = useState('3600');
  const [customDays, setCustomDays] = useState('14');
  const [days, setDays] = useState('30');
  const [collectionQuery, setCollectionQuery] = useState('');
  const [credential, setCredential] = useState<Json | null>(null);
  const [showTokens, setShowTokens] = useState(false);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const receipt = useRef<HTMLHeadingElement>(null);
  const [error, setError] = useState('');
  const errorBox = useRef<HTMLDivElement>(null);
  useEffect(() => { if (error) errorBox.current?.scrollIntoView?.({ block: 'nearest' }); }, [error]);
  const [notice, setNotice] = useState('');
  const [confirmation, setConfirmation] = useState<{ id: string; action: 'rotate' | 'revoke' } | null>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 4000);
    return () => clearTimeout(timer);
  }, [notice]);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => { if (credential) receipt.current?.focus(); }, [credential]);
  const available: Json[] = data?.collections ?? [];
  const all = available.map(item => String(item.id));
  const selected = collections?.filter(id => all.includes(id)) ?? all;
  const visible = available.filter(item => `${item.name} ${item.id}`.toLocaleLowerCase().includes(collectionQuery.trim().toLocaleLowerCase()));
  const allowed: string[] = data?.scopes ?? [];
  const scopes = requestedScopes.filter(scope => allowed.includes(scope));
  const levels: string[] = data?.clearances ?? [];
  const clearance = levels.includes(level) ? level : levels.at(-1);
  const projectIds: string[] = data?.project_ids ?? [];
  const chosenProjects = projects?.filter(id => projectIds.includes(id)) ?? projectIds;
  const lifetime = duration === 'custom' ? Number(customDays) * 86400 : duration === 'never' ? 'never' : Number(duration);
  const lifetimeLabel = duration === 'custom' ? customDays + '일' : deadlines[duration];

  function chooseDuration(value: string, custom = customDays) {
    setDuration(value);
    const minimum = value === 'custom' ? Number(custom) : Math.ceil(Number(value) / 86400);
    if (value === 'never') setDays('never');
    else if (days === 'never' || Number(days) < minimum) setDays(String(Math.max(30, Math.min(3650, minimum))));
  }
  function reuse(connection: Json) {
    setConfirmation(null); setName(connection.name);
    setScopes(connection.scopes.filter((scope: string) => allowed.includes(scope)));
    setCollections(all.filter(id => connection.collection_ids.includes(id)));
    setProjects(projectIds.filter(id => connection.project_ids?.includes(id)));
    setLevel(levels.includes(connection.clearance) ? connection.clearance : levels.at(-1) || '');
    setDuration('3600'); setDays('30'); setCollectionQuery(''); setError('');
    setNotice('현재 계정에 허용된 범위만 가져왔습니다. 사용 기간은 기본값으로 설정했습니다. 기존 연결은 유지됩니다.');
    nameInput.current?.focus();
  }
  async function submit(action: 'create' | 'revoke' | 'rotate', connection?: Json) {
    if (pending.current || loading) return;
    setNotice(''); setError('');
    if (action === 'create') {
      if (!name.trim()) { setError('Agent 이름을 입력하세요.'); nameInput.current?.focus(); return; }
      if (!selected.length) { setError('접근할 자료를 1개 이상 선택하세요. 자료가 없으면 관리자에게 접근 권한을 요청하세요.'); return; }
      if (duration === 'custom' && (!Number.isInteger(Number(customDays)) || Number(customDays) < 1 || Number(customDays) > 3650)) {
        setError('토큰 사용 기간은 1~3650일로 입력하세요.'); return;
      }
      if (days !== 'never' && (!Number.isInteger(Number(days)) || Number(days) < 1 || Number(days) > 3650 || lifetime === 'never' || lifetime > Number(days) * 86400)) {
        setError('연결 기간은 토큰 사용 기간 이상으로 1~3650일 안에서 지정하세요.'); return;
      }
    }
    pending.current = true; setBusy(true); setShowTokens(false);
    try {
      const path = '/api/v1/agent-connections';
      if (action === 'revoke') {
        await api(`${path}/${connection!.id}`, { method: 'DELETE' });
        if (credential?.connection_id === connection!.id) setCredential(null);
        setNotice(`${connection!.name} 연결을 회수했습니다.`);
      } else {
        const result = await api<Json>(connection ? `${path}/${connection.id}/rotate` : path, {
          method: 'POST', body: JSON.stringify(connection ? { revision: connection.revision } : {
            name: name.trim(), scopes, collection_ids: selected, project_ids: chosenProjects, clearance,
            expires_in_days: days === 'never' ? 'never' : Number(days), access_lifetime_seconds: lifetime,
          }),
        });
        setCredential(result); setName(''); setNow(Date.now());
        setScopes(['knowledge:read']); setDays('30'); setDuration('3600'); setCollectionQuery('');
      }
      setConfirmation(null); reload();
    } catch (value) { setError(value instanceof Error ? value.message : '연결 요청을 처리하지 못했습니다.'); }
    finally { pending.current = false; setBusy(false); }
  }
  const copy = async (value: string, label: string) => {
    setError(''); setNotice('');
    try { await navigator.clipboard.writeText(value); setNotice(`${label} 복사 완료`); }
    catch { setError('복사하지 못했습니다. 표시된 값을 직접 복사하세요.'); }
  };
  if (!data) return loadError ? <ErrorNotice message={loadError} onRetry={reload} /> : <Loading label="MCP 연결을 불러오는 중입니다" />;
  const endpoint = data.endpoint || new URL('/mcp', location.href).href;
  const connections: Json[] = data.connections || [];
  const local = data.supported === true;
  return <section className="mcp-hub" aria-label="MCP 연결 설정">
    {loadError && <ErrorNotice message={loadError} onRetry={reload} />}
    {notice && <p role="status" className="connection-notice"><Check size={16}/>{notice}</p>}
    {error && <div ref={errorBox} className="connection-error"><ErrorNotice message={error}/></div>}
    <div className="mcp-grid">
      <div className="panel agent-connections">
        {credential ? <>
          <h2 tabIndex={-1} ref={receipt}><Check size={20}/>설정 준비 완료 · {credential.connection?.name}</h2>
          <p>접근 토큰 만료 <b>{until(credential.access_expires_at)}</b> · 연결 만료 <b>{until(credential.refresh_expires_at)}</b></p>
          <ConnectionTest key={credential.connection_id} token={credential.access_token}/>
          <ClientPicker value={client} onChange={setClient}/>
          <ClientSetup client={client} endpoint={endpoint} token={credential.access_token} copy={copy}/>
          <div className="connection-credential">
            <h3>토큰 보관</h3>
            <p>화면을 떠나면 다시 볼 수 없습니다. 갱신 토큰은 자동 갱신을 구현한 앱에서만 필요합니다.</p>
            {(['access_token','refresh_token'] as const).map(key => {
              const label = key === 'access_token' ? '접근 토큰' : '갱신 토큰';
              return <div key={key} className="mcp-copy"><input aria-label={label} type={showTokens ? 'text' : 'password'} readOnly autoComplete="off" value={credential[key]}/>
                <button type="button" className="outline-button" onClick={() => copy(credential[key], label)}>{label} 복사</button></div>;
            })}
            <button type="button" className="text-button" onClick={() => setShowTokens(!showTokens)}>{showTokens ? '토큰 숨기기' : '토큰 표시'}</button>
          </div>
          <button type="button" className="primary-button" onClick={() => { setCredential(null); setShowTokens(false); setNotice(''); setError(''); setConfirmation(null); }}>저장 완료·화면에서 지우기</button>
        </> : !local ? <>
          <h2><Plug size={20}/>{data.mode === 'oidc' ? '조직 계정 연결' : 'MCP 설정 미리보기'}</h2>
          <p>{data.mode === 'oidc' ? '조직 인증 서버에서 발급한 Bearer 토큰을 사용하세요. 자료 접근은 조직 계정의 권한을 따릅니다.' : '데모 모드에서는 아래 설정을 미리 보고 MCP 검색을 체험할 수 있습니다. 개인 토큰 발급은 로컬 계정으로 로그인한 뒤 이용하세요.'}</p>
          {data.mode === 'demo' && <details className="demo-setup">
            <summary>관리자용 · 개인 토큰 발급 활성화</summary>
            <ol>
              <li>서버에서 <code>PAIKP_AUTH_MODE=local</code>을 설정하고 <code>PAIKP_PUBLIC_ORIGIN</code>에 사용자가 접속할 웹 주소를 지정하세요.</li>
              <li>웹 연결 테스트에는 같은 주소를 <code>PAIKP_MCP_ALLOWED_ORIGINS</code>에 추가하세요.</li>
              <li>처음 설정할 때는 운영 안내서의 자체 이메일 계정 절차로 관리자를 생성한 후 서버를 다시 시작하세요.</li>
              <li>사용자 관리에서 계정을 활성화하고 자료 접근 범위를 지정한 뒤 MCP 연결을 여세요.</li>
            </ol>
          </details>}
          <ClientPicker value={client} onChange={setClient}/>
          <ClientSetup endpoint={endpoint} client={client} copy={copy}/>
        </> : <form className="connection-form" noValidate onSubmit={e => { e.preventDefault(); void submit('create'); }}>
          <div className="mcp-form-title"><h2><Plug size={20}/>새 MCP 연결</h2>
            <button type="button" className="text-button" onClick={() => listHeading.current?.focus()}>내 연결 {connections.length}개 보기</button></div>
          <fieldset disabled={busy} className="connection-fields">
            <label>연결 이름<input ref={nameInput} aria-label="Agent 이름" maxLength={100} placeholder="예: 내 연구 도우미" value={name} onChange={e => setName(e.target.value)}/></label>
            <ClientPicker value={client} onChange={setClient}/>
            <label>접근 토큰 사용 기간<select aria-label="접근 토큰 사용 기간" value={duration} onChange={e => chooseDuration(e.target.value)}>
              {Object.entries(deadlines).map(([id, text]) => <option key={id} value={id}>{text}</option>)}
            </select></label>
            {duration === 'custom' && <label>사용 일수<input type="number" min={1} max={3650} value={customDays} onChange={e => { setCustomDays(e.target.value); chooseDuration('custom', e.target.value); }}/></label>}
            <label>연결 기간<select aria-label="연결 기간" disabled={duration === 'never'} value={days} onChange={e => setDays(e.target.value)}>
              {Array.from(new Set(['7','30','90',days,'never'])).map(value =>
                <option key={value} value={value} disabled={typeof lifetime === 'number' && Number(value)*86400 < lifetime}>{value === 'never' ? '무기한' : value + '일'}</option>)}
            </select></label>
          </fieldset>
          {days === 'never' ? <p className="mcp-warning">{duration === 'never' ? '토큰과 연결은' : '연결은'} 직접 회수할 때까지 유지됩니다. 토큰이 노출되면 즉시 연결을 회수하세요.</p>
            : <p>접근 토큰이 만료되면 연결 기간 안에서 토큰을 교체할 수 있습니다.</p>}
          <fieldset disabled={busy}>
            <legend>허용할 작업</legend>
            <div className="mcp-presets">{presets.filter(([, group]) => group.every(scope => allowed.includes(scope))).map(([label, group]) =>
              <button type="button" key={label} aria-pressed={group.length === scopes.length && group.every(scope => scopes.includes(scope))} onClick={() => setScopes(group)}>{label}</button>)}</div>
            {allowed.length <= 1 ? <p>현재 계정은 읽기 전용입니다. 자료 변경이나 작업 실행은 관리자에게 지식 편집자 권한을 요청하세요.</p>
              : <details><summary>작업별로 조정 · {scopes.length}개 허용</summary><div className="mcp-checks">{allowed.map(scope =>
                <label key={scope}><input type="checkbox" aria-label={scopeNames[scope]} disabled={scope === 'knowledge:read'} checked={scopes.includes(scope)} onChange={() => setScopes(toggle(scopes, scope))}/>{scopeNames[scope]}</label>)}</div></details>}
          </fieldset>
          <fieldset disabled={busy}>
            <legend>접근할 자료 · {selected.length}/{all.length}개</legend>
            <input type="search" aria-label="자료 검색" placeholder="컬렉션 이름 또는 ID 검색" value={collectionQuery} onChange={e => setCollectionQuery(e.target.value)}/>
            <div className="connection-actions">
              <button type="button" className="text-button" onClick={() => setCollections(all)}>모두 선택</button>
              <button type="button" className="text-button" onClick={() => setCollections([])}>모두 해제</button>
              {collectionQuery.trim() && <button type="button" className="text-button" onClick={() => setCollections([...new Set([...selected, ...visible.map(item => item.id)])])}>검색 결과 선택</button>}
            </div>
            {!all.length ? <p>접근 가능한 자료가 없습니다. 관리자에게 컬렉션 접근 권한을 요청하세요.</p> :
              !visible.length ? <p>일치하는 자료가 없습니다.</p> : <div className="mcp-checks">{visible.map(item => <label key={item.id}>
                <input aria-label={item.name} type="checkbox" checked={selected.includes(item.id)} onChange={() => setCollections(toggle(selected, item.id))}/>
                <span>{item.name}<small>{item.id}</small></span></label>)}</div>}
            {!!levels.length && <details><summary>보안 등급 · {statusLabels[clearance!]} / 프로젝트 {chosenProjects.length}개</summary>
              <label>최대 보안 등급<select aria-label="최대 보안 등급" value={clearance} onChange={e => setLevel(e.target.value)}>{levels.map(item => <option key={item} value={item}>{statusLabels[item]}</option>)}</select></label>
              <div className="mcp-checks">{projectIds.map(id => <label key={id}><input type="checkbox" checked={chosenProjects.includes(id)} onChange={() => setProjects(toggle(chosenProjects, id))}/>{id}</label>)}</div>
              <p>선택하지 않은 프로젝트의 문서는 제외됩니다. 새 컬렉션은 자동으로 추가되지 않습니다.</p>
            </details>}
          </fieldset>
          <button type="submit" className="primary-button" disabled={busy || loading}><KeyRound size={16}/>{busy ? '처리 중…' : '연결 발급'}</button>
        </form>}
      </div>
      <aside>
        <section className="panel agent-connections">
          {local && !credential && <><h2><ShieldCheck size={19}/>권한 요약</h2>
            <dl className="grant-summary"><dt>접근 토큰</dt><dd>{lifetimeLabel}</dd><dt>연결 기간</dt><dd>{days === 'never' ? '무기한' : days+'일'}</dd>
              <dt>컬렉션</dt><dd>{selected.length}개</dd><dt>보안 등급</dt><dd>{statusLabels[clearance!] || '계정 기준'}</dd></dl>
            {scopes.map(scope => <div key={scope} className="grant-row"><Check size={15}/>{scopeNames[scope]}</div>)}
            <p>계정 권한과 연결 권한이 모두 허용하는 범위에서만 사용할 수 있습니다.</p></>}
          <h3>MCP 주소</h3><div className="mcp-copy"><input aria-label="MCP 주소" value={endpoint} readOnly/>
            <button type="button" className="outline-button" aria-label="MCP 주소 복사" onClick={() => copy(endpoint, 'MCP 주소')}><Copy size={15}/></button></div>
          <p>Streamable HTTP · Bearer 인증<br/>로그인만 지원하는 설치기에서는 사용할 수 없습니다.</p>
          {(!local || credential) && <SearchTrial token={credential?.access_token}/>}
          {local && !credential && client === 'pi' && <PiLocalSetup endpoint={endpoint} copy={copy}/>}
          <ClientHelp copy={copy}/>
          {local && <details><summary>토큰 갱신 방법</summary><p>내 연결에서 토큰을 교체한 뒤 앱 설정도 바꾸세요. 설정 복사만으로 자동 갱신되지 않습니다.</p>
            <p>자동화할 때는 아래 주소에 JSON을 POST하고 두 토큰을 함께 교체하세요. 이전 갱신 토큰을 재사용하면 연결이 회수됩니다.</p>
            <code>{data.refresh_endpoint}</code><pre>{JSON.stringify({grant_type:'refresh_token',refresh_token:'보관한 갱신 토큰'}, null, 2)}</pre></details>}
        </section>
      </aside>
    </div>
    {local && <section className="agent-connections panel connection-list">
      <div className="panel-head"><h2 ref={listHeading} tabIndex={-1}>내 연결 · {connections.length}</h2><RefreshButton loading={loading} onClick={() => { setConfirmation(null); reload(); }}/></div>
      {!connections.length && <p>발급한 연결이 없습니다.</p>}
      {connections.map(connection => {
        const active = !connection.revoked_at && (connection.expires_at === null || Date.parse(connection.expires_at) > now);
        const expired = connection.access_expires_at && Date.parse(connection.access_expires_at) <= now;
        const availableScopes = connection.scopes.filter((scope: string) => allowed.includes(scope)) as string[];
        const availableCount = connection.collection_ids.filter((id: string) => all.includes(id)).length;
        const limited = availableCount < connection.collection_ids.length || availableScopes.length < connection.scopes.length
          || (connection.clearance && !levels.includes(connection.clearance))
          || connection.project_ids?.some((id: string) => !projectIds.includes(id));
        const action = confirmation && confirmation.id === connection.id ? confirmation.action : null;
        return <article key={connection.id}>
          <div><h3>{connection.name}<span className={active && !expired ? 'state-live' : ''}>{connection.revoked_at ? '회수됨' : !active ? '만료됨' : expired ? '토큰 만료' : '활성'}</span></h3>
            <p>토큰 만료 {until(connection.access_expires_at)} · 연결 만료 {until(connection.expires_at)}{connection.last_used_at && ' · 최근 사용 '+until(connection.last_used_at)}</p>
            {active && limited && <p className="mcp-warning">계정 권한이 달라져 일부 권한이 제한됩니다. 아래에서 현재 범위를 확인하세요.</p>}
            <details><summary>자료 범위 확인 · {availableCount}/{connection.collection_ids.length}개</summary>
              {limited && <p>현재 허용 작업 · {availableScopes.map(scope => scopeNames[scope]).join(' · ') || '없음'}</p>}
              <b>발급한 범위</b>
              <p>{connection.scopes.map((scope: string) => scopeNames[scope]).join(' · ')} / {statusLabels[connection.clearance]}</p>
              {connection.collection_ids.map((id: string) => <div key={id}>{available.find(item => item.id === id)?.name || '현재 접근할 수 없는 자료'} <code>{id}</code></div>)}
              <p>프로젝트 {(connection.project_ids || []).join(', ') || '없음'}</p>
            </details>
          </div>
          {action ? <div><p>{action === 'rotate' ? '기존 토큰 두 개가 즉시 만료됩니다. 이전 갱신 토큰을 재사용하면 연결이 회수됩니다.' : '연결과 활성 세션이 즉시 중단됩니다.'}</p>
            <div className="connection-actions"><button className="outline-button" disabled={busy} onClick={() => setConfirmation(null)}>취소</button>
              <button className="primary-button" disabled={busy || loading} onClick={() => submit(action, connection)}>{action === 'rotate' ? '교체 확인' : '회수 확인'}</button></div></div>
            : <div className="connection-actions">
              {!credential && <button className="text-button" disabled={busy} onClick={() => reuse(connection)}>이 설정으로 새 연결 준비</button>}
              {active && !credential && connection.revision && <button className="outline-button" disabled={busy} onClick={() => setConfirmation({ id: connection.id, action: 'rotate' })}>토큰 교체</button>}
              {active && <button className="outline-button" disabled={busy} onClick={() => setConfirmation({ id: connection.id, action: 'revoke' })}>연결 회수</button>}
            </div>}
        </article>;
      })}
    </section>}
  </section>;
}
