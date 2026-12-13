import { useRef, useState } from 'react';
import { api, formatDate } from '../api';
import { useResource } from '../use-resource';
import type { Json } from '../types';
import { ErrorNotice, Loading } from './ui';
import './agent-connections.css';

const load = async (signal: AbortSignal): Promise<Json> => {
  const [executors, connections] = await Promise.all([
    api<Json>('/api/v1/agent-executors', { signal }), api<Json>('/api/v1/agent-connections', { signal }),
  ]);
  return { ...executors, connections: connections.connections || [] };
};
const states: Record<string, string> = { ready: '최근 연결됨', offline: '연결 대기', disabled: '비활성', unavailable: '연결 권한 확인 필요' };
export function AgentExecutors() {
  const [open, setOpen] = useState(false);
  return <section className="panel agent-connections"><div className="panel-head"><div><h2>원격 Agent에 작업 위임</h2><p>실행기를 연결해 조사 결과를 받고, 별도 승인한 외부 작업을 실행합니다.</p></div>
    <button className="outline-button" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? '실행기 설정 닫기' : '실행기 설정 열기'}</button></div>
    {open && <ExecutorSettings />}</section>;
}
function ExecutorSettings() {
  const { data, loading, error: loadError, reload } = useResource(load);
  const [connectionId, setConnectionId] = useState(''), [profile, setProfile] = useState('research');
  const [external, setExternal] = useState(false), [executorId, setExecutorId] = useState('');
  const [objective, setObjective] = useState(''), [inputs, setInputs] = useState('{}');
  const [error, setError] = useState(''), [notice, setNotice] = useState(''), [busy, setBusy] = useState(false);
  const [submitted, setSubmitted] = useState<Json | null>(null);
  const pending = useRef(false), request = useRef<{ signature: string; key: string } | null>(null);
  const active = (data?.executors || []).filter((item: Json) => item.enabled && item.state !== 'unavailable');
  const selected = active.find((item: Json) => item.id === executorId) || active[0];
  const choices = (data?.connections || []).filter((item: Json) => !item.revoked_at && (item.expires_at === null || Date.parse(item.expires_at) > Date.now())
    && item.scopes.includes('tasks:execute') && !(data?.executors || []).some((executor: Json) => executor.connection_id === item.id));
  const act = async (work: () => Promise<void>) => {
    if (pending.current) return;
    pending.current = true; setBusy(true); setError(''); setNotice('');
    try { await work(); } catch (value: any) { setError(value.message); }
    finally { pending.current = false; setBusy(false); }
  };
  const register = (event: React.FormEvent) => {
    event.preventDefault();
    void act(async () => {
      await api('/api/v1/agent-executors', { method: 'POST', body: JSON.stringify({ connection_id: connectionId || choices[0]?.id,
        profile, modes: external ? ['analysis','external_action'] : ['analysis'] }) });
      setConnectionId(''); setNotice('실행기를 등록했습니다. 원격 환경에서 작업 수신 프로그램을 시작하세요.'); reload();
    });
  };
  const delegate = (event: React.FormEvent) => {
    event.preventDefault();
    void act(async () => {
      const parsed = JSON.parse(inputs);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('작업 입력은 JSON 객체로 작성하세요.');
      const payload = { target_profile: selected.profile, executor_id: selected.id, executor_revision: selected.revision, mode: 'analysis', objective, inputs: parsed };
      const signature = JSON.stringify(payload);
      if (request.current?.signature !== signature) request.current = { signature, key: crypto.randomUUID() };
      const response = await api<Json>('/api/v1/agent-delegations', { method: 'POST', body: JSON.stringify({ ...payload, request_key: request.current.key }) });
      setSubmitted(response.data); setNotice('작업을 등록했습니다. 작업 화면에서 진행 상태와 결과를 확인하세요.');
    });
  };
  return <div className="executor-settings">
    {loading && <Loading label="원격 실행기를 불러오고 있습니다" />}
    {(loadError || error) && <ErrorNotice message={error || loadError || ''} onRetry={reload} />}
    {notice && <p role="status">{notice}</p>}
    {data?.supported === false && <p>현재 인증 모드는 원격 실행기 등록을 지원하지 않습니다. 로컬 계정의 Agent 연결이 필요합니다.</p>}
    {data?.supported && <>
      <button type="button" className="text-button" disabled={busy || loading} onClick={reload}>연결 상태 새로고침</button>
      <form className="connection-form" onSubmit={register}>
        <label>작업을 받을 연결<select aria-label="실행기 Agent 연결" value={connectionId || choices[0]?.id || ''} disabled={busy || !choices.length} onChange={(event) => setConnectionId(event.target.value)}>
          {!choices.length && <option value="">작업 실행 권한이 있는 연결을 먼저 발급하세요</option>}
          {choices.map((item: Json) => <option value={item.id} key={item.id}>{item.name}</option>)}
        </select></label>
        <label>실행기 프로필<input aria-label="실행기 프로필" value={profile} disabled={busy} pattern="[a-z](?:[a-z0-9_]|-)*" maxLength={80} onChange={(event) => setProfile(event.target.value)} /></label>
        <label className="connection-choice"><input type="checkbox" aria-label="외부 파일·서비스 변경 작업도 수신" checked={external} disabled={busy} onChange={(event) => setExternal(event.target.checked)} />외부 파일·서비스 변경 작업도 수신</label>
        <p>조사 작업은 읽기와 결과물 작성만 허용합니다. 외부 변경은 MCP 요청별 실행 승인을 추가로 받습니다. 지식 변경은 근거 검증을 통과해야 반영됩니다.</p>
        <button className="outline-button" type="submit" disabled={busy || !choices.length || !profile}>실행기 등록</button>
      </form>
      <div className="connection-list">{(data.executors || []).map((item: Json) => <article key={item.id}><div><h3>{item.name} · {item.profile}</h3>
        <p>{states[item.state] || item.state} · {item.modes.includes('external_action') ? '조사·승인한 외부 변경' : '조사'}</p>
        <small>실행기 ID: <code>{item.id}</code>{item.last_seen_at && ` · 마지막 접속 ${formatDate(item.last_seen_at, true)}`}</small></div>
        <button type="button" className="outline-button" disabled={busy} aria-label={`${item.name} 실행기 ${item.enabled ? '비활성화' : '활성화'}`} onClick={() => void act(async () => {
          await api(`/api/v1/agent-executors/${item.id}`, { method: 'PATCH', body: JSON.stringify({ enabled: !item.enabled, revision: item.revision }) });
          setNotice(item.enabled ? '실행기를 비활성화했습니다. 진행 중인 작업을 중단 처리하며, 이미 실행한 외부 변경은 별도로 확인하세요.' : '실행기를 활성화했습니다.'); reload();
        })}>{item.enabled ? '비활성화' : '활성화'}</button></article>)}</div>
      <details><summary>원격 환경에서 연결하기</summary><p>프로젝트의 <code>scripts/remote-agent-worker.mjs</code>에 서버 주소, 실행기 ID, 자격 증명 파일, 사용할 Agent 프로그램을 설정합니다. 프로그램은 작업 JSON을 표준 입력으로 받고 결과 JSON을 출력해야 합니다.</p>
        <pre>{'node scripts/remote-agent-worker.mjs --config worker.json'}</pre><p>구체적인 설정과 REST 계약은 docs/AGENT_INTEGRATION.md의 원격 실행기 항목을 확인하세요.</p></details>
      <form className="connection-form" onSubmit={delegate}><h3>조사 작업 보내기</h3>
        <label>실행기<select aria-label="작업 실행기" disabled={busy || !active.length} value={selected?.id || ''} onChange={(event) => { setExecutorId(event.target.value); setSubmitted(null); }}>
          {!active.length && <option value="">먼저 실행기를 등록하세요</option>}{active.map((item: Json) => <option key={item.id} value={item.id}>{item.name} · {states[item.state]}</option>)}
        </select></label>
        <label>작업 목표<textarea aria-label="원격 작업 목표" value={objective} rows={3} maxLength={16000} disabled={busy} onChange={(event) => { setObjective(event.target.value); setSubmitted(null); }} /></label>
        <label>전달할 입력(JSON)<textarea aria-label="원격 작업 입력" value={inputs} rows={4} disabled={busy} onChange={(event) => { setInputs(event.target.value); setSubmitted(null); }} /></label>
        <button className="primary-button" type="submit" disabled={busy || !selected || !selected.modes.includes('analysis') || !objective.trim() || Boolean(submitted)}>조사 작업 등록</button>
        {selected?.state === 'offline' && <p>실행기가 연결되면 대기 작업을 전달합니다. 기본 대기·실행 수명은 1시간입니다.</p>}
        {submitted && <p role="status">작업 ID: <code>{submitted.task_id}</code> · <a href="#/tasks">작업 화면에서 확인</a></p>}
      </form>
    </>}
  </div>;
}
