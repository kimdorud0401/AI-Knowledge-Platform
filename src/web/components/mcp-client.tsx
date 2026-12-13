import { useState } from 'react';
import { api } from '../api';
import type { Json } from '../types';
import { Copy, ExternalLink, Play } from './icons';

const clients = {
  pi: { label: 'Pi / 일반 JSON', path: '~/.pi/agent/mcp.json', help: 'Pi 1.10은 MCP를 기본 지원합니다. mcpServers에 cratos를 추가하고 접근 토큰을 설정한 뒤 Pi를 다시 시작해 /mcp에서 확인하세요.' },
  cursor: { label: 'Cursor', path: '~/.cursor/mcp.json', help: 'mcpServers에 cratos를 추가하고 Cursor 설정의 Tools & MCP에서 서버를 활성화하세요.' },
  vscode: { label: 'VS Code', path: 'MCP: Open User Configuration', help: '명령 팔레트에서 사용자 MCP 설정을 열고 servers에 cratos를 추가한 뒤 서버를 시작하세요.' },
  codex: { label: 'Codex', path: '~/.codex/config.toml', help: '환경변수 CRATOS_ACCESS_TOKEN을 설정하고 아래 항목을 추가한 뒤 Codex를 다시 시작하세요. /mcp에서 연결을 확인하세요.' },
};
export type Client = keyof typeof clients;
export function ClientPicker({ value, onChange }: { value: Client; onChange: (value: Client) => void }) {
  return <label>사용할 앱<select value={value} onChange={e => onChange(e.target.value as Client)}>
    {Object.entries(clients).map(([key, item]) => <option key={key} value={key}>{item.label}</option>)}
  </select></label>;
}

export function mcpConfig(client: Client, url: string, token?: string, directSearch = false) {
  if (client === 'codex') return `[mcp_servers.cratos]\nurl = ${JSON.stringify(url)}\nbearer_token_env_var = "CRATOS_ACCESS_TOKEN"`;
  const variable = client === 'vscode' || client === 'cursor' ? '${env:CRATOS_ACCESS_TOKEN}' : '${CRATOS_ACCESS_TOKEN}';
  const server = { url, headers: { Authorization: `Bearer ${token ?? variable}` },
    ...(client === 'pi' && directSearch ? {toolExposure: {'knowledge.search': 'direct'}} : {}) };
  return JSON.stringify(client === 'vscode' ? { servers: { cratos: { type: 'http', ...server } } }
    : { mcpServers: { cratos: server } }, null, 2);
}

type CopyText = (text: string, label: string) => void;
const localServers = [
  {name:'Ollama', port:11434, model:'qwen3:4b'},
  {name:'LM Studio', port:1234, model:''},
  {name:'llama.cpp', port:8080, model:''},
];

export function PiLocalSetup({endpoint, copy}: {endpoint: string; copy: CopyText}) {
  const [server, setServer] = useState(localServers[0]);
  const [model, setModel] = useState(server.model);
  const baseUrl = `http://127.0.0.1:${server.port}/v1`;
  const config = JSON.stringify({providers:{local:{baseUrl, api:'openai-completions', apiKey:'local',
    models:[{id:model.trim(), contextWindow:16384, maxTokens:2048}]}}}, null, 2);
  return <details className="pi-local">
    <summary>Pi에서 로컬 모델로 검색하기</summary>
    <p>Pi를 실행하는 컴퓨터의 모델을 사용합니다. 지식 서버의 답변 모델은 별도 설정입니다.</p>
    <h3>1. 검색 도구 직접 연결</h3>
    <p><code>~/.pi/agent/mcp.json</code>의 mcpServers에 cratos 항목을 병합하세요. <code>knowledge.search</code>를 직접 호출할 수 있습니다. 다른 도구와 서버 권한은 그대로 유지됩니다.</p>
    <button type="button" className="outline-button" onClick={() => copy(mcpConfig('pi', endpoint, undefined, true), 'Pi 검색 설정')}><Copy size={15}/>검색 직접 호출 설정 복사</button>
    <h3>2. 로컬 모델 선택</h3>
    <label>Pi 모델 서버<select value={server.port} onChange={e => {
      const next = localServers.find(item => item.port === Number(e.target.value))!;
      setServer(next); setModel(next.model);
    }}>{localServers.map(item => <option key={item.port} value={item.port}>{item.name}</option>)}</select></label>
    <label>Pi 모델 ID<input value={model} onChange={e => setModel(e.target.value)} placeholder="설치한 모델 ID" maxLength={200}/></label>
    <p><code>{baseUrl}/models</code>에서 도구 호출을 지원하는 모델의 ID를 확인하세요. 주소와 컨텍스트 크기는 실행 설정에 맞추세요.</p>
    <code>~/.pi/agent/models.json</code>
    {model.trim() && <pre aria-label="Pi 모델 설정 미리보기">{config}</pre>}
    <button type="button" className="outline-button" disabled={!model.trim()} onClick={() => copy(config, 'Pi 모델 설정')}><Copy size={15}/>Pi 모델 설정 복사</button>
    <p>인증 없는 서버의 예시입니다. 기존 providers에 병합하세요. 모델 키에 MCP 접근 토큰을 넣지 마세요.</p>
    <h3>3. Pi에서 확인</h3>
    <p><code>CRATOS_ACCESS_TOKEN</code>에 접근 토큰을 설정한 터미널에서 <code>pi mcp list</code>로 연결을 확인한 뒤 Pi의 <code>/model</code>에서 local 모델을 선택하세요.</p>
    <p>첫 요청 예시 · <code>mcp__cratos__knowledge_search</code>로 Atlas를 1건 검색하고 출처를 알려 줘.</p>
    <p>Pi가 직접 답변하려면 <code>knowledge.search</code>로 근거만 받으세요. <code>knowledge.ask</code>는 서버의 답변 생성과 검증도 기다립니다. 시간이 초과되면 Pi의 cratos 설정에서 <code>timeout</code>(초)을 확인하세요.</p>
    <p>pi-mcp-adapter를 쓰면 기본 MCP가 꺼질 수 있습니다. <code>/mcp-adapter</code>에서 확인하고 <code>cratos_knowledge_search</code>를 사용하세요.</p>
  </details>;
}

export function ClientSetup({ endpoint, client, token, copy }: {
  endpoint: string; client: Client; token?: string; copy: CopyText;
}) {
  const template = mcpConfig(client, endpoint);
  return <div className="client-setup">
    <code>{clients[client].path}</code>
    <p>{clients[client].help} 기존 서버 항목은 유지하세요.</p>
    <pre aria-label="MCP 설정 미리보기">{template}</pre>
    <div className="connection-actions">
      <button type="button" className="outline-button" onClick={() => copy(template, '환경변수 설정')}><Copy size={15}/>환경변수 설정 복사</button>
      {token && client !== 'codex' && <button type="button" className="outline-button" onClick={() => copy(mcpConfig(client, endpoint, token), '접근 토큰 포함 설정')}>접근 토큰 포함 설정 복사</button>}
    </div>
    <p>환경변수를 지원하는 앱에서는 CRATOS_ACCESS_TOKEN에 접근 토큰을 넣으세요. 토큰을 포함한 설정은 개인 설정에만 저장하세요.</p>
    {client === 'pi' && <PiLocalSetup endpoint={endpoint} copy={copy}/>}
  </div>;
}

// Test the actual Bearer identity. Never send credentials to a URL supplied by a client or follow redirects.
export function ConnectionTest({ token }: { token: string }) {
  const [result, setResult] = useState('');
  const [busy, setBusy] = useState(false);
  const test = async () => {
    setBusy(true); setResult('');
    const signal = AbortSignal.timeout(12000);
    async function rpc(method: string, id?: number, params?: object) {
      const response = await fetch('/mcp', { method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error', signal,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
          Authorization: 'Bearer ' + token, 'MCP-Protocol-Version': '2025-11-25' },
        body: JSON.stringify({ jsonrpc: '2.0', method, id, params }) });
      if (response.status === 401) throw new Error('인증 실패 · 연결 상태를 확인하고 토큰을 교체하세요.');
      if (response.status === 403) throw new Error('접근 거부 · 계정 권한과 웹 주소의 MCP 허용 여부를 관리자에게 확인하세요.');
      if (!response.ok) throw new Error(`MCP 요청 실패 (${response.status}) · 서버 주소와 버전을 확인하세요.`);
      if (id === undefined) return;
      const body = await response.json();
      if (body.error || !body.result || body.id !== id) throw new Error('MCP 응답을 확인할 수 없습니다.');
      return body.result;
    }
    try {
      await rpc('initialize', 1, { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'PAIKP Web', version: '1.0' } });
      await rpc('notifications/initialized');
      const { tools } = await rpc('tools/list', 2, {});
      if (!Array.isArray(tools)) throw new Error('도구 목록을 확인할 수 없습니다.');
      setResult(`인증 성공 · 도구 ${tools.length}개 확인. 외부 앱에서도 연결을 확인하세요.`);
    } catch (e) {
      setResult(e instanceof Error && e.constructor === Error ? e.message : '서버 연결을 확인하고 다시 시도하세요.');
    } finally { setBusy(false); }
  };
  return <div className="mcp-test"><button type="button" className="primary-button" disabled={busy} onClick={test}>
    <Play size={15}/>{busy ? '확인 중…' : '연결 테스트'}</button>
    <span role="status">{result || '현재 서버에서 인증과 도구 목록만 확인합니다.'}</span></div>;
}

export function ClientHelp({ copy }: { copy: CopyText }) {
  const sample = 'knowledge.search로 개인정보 보존 기간을 찾아 출처와 함께 요약해 줘.';
  return <div className="client-help">
    <h3><ExternalLink size={16}/> 앱에서 첫 질문하기</h3>
    <p>{sample}</p><button className="text-button" type="button" onClick={() => copy(sample, '예시 질문')}><Copy size={14}/>예시 복사</button>
    <details><summary>연결이 안 될 때</summary>
      <p>401 · Bearer 헤더와 접근 토큰 만료를 확인하세요. 토큰을 교체한 뒤 앱 설정도 갱신하세요.</p>
      <p>403 · 작업 권한과 자료 범위를 확인하세요. 브라우저 주소가 서버의 PAIKP_MCP_ALLOWED_ORIGINS에 있는지 관리자에게 문의하세요.</p>
      <p>405 · 주소를 브라우저에서 열면 발생합니다. Streamable HTTP 방식으로 POST를 사용하는 앱에서 연결하세요.</p>
      <p>결과가 없을 때는 선택한 컬렉션, 프로젝트, 보안 등급과 현재 계정 권한을 확인하세요.</p>
    </details>
  </div>;
}

// A fixed read-only example for users who want to try MCP before installing a client.
export function SearchTrial({ token }: { token?: string }) {
  const [query, setQuery] = useState('Atlas');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [quotes, setQuotes] = useState<string[]>([]);
  async function search() {
    if (busy || !query.trim()) return;
    setBusy(true); setQuotes([]); setMessage('');
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'knowledge.search', arguments: { query: query.trim(), max_results: 3 } } });
    try {
      let response: Json;
      if (token) {
        const result = await fetch('/mcp', { method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error',
          signal: AbortSignal.timeout(15000), body, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' } });
        if (!result.ok) throw new Error();
        response = await result.json();
      } else {
        response = await api<Json>('/mcp', { method: 'POST', body, signal: AbortSignal.timeout(15000) });
      }
      const hits = response.result?.structuredContent?.evidence;
      if (response.error || response.result?.isError || !Array.isArray(hits)) throw new Error();
      setQuotes(hits.slice(0, 3).map(item => String(item.quote).slice(0, 220)));
      setMessage(hits.length ? '검색한 근거 일부' : '검색 결과가 없습니다. 자료 범위나 검색어를 확인하세요.');
    } catch { setMessage('검색 실패 · 인증 상태와 웹 주소의 MCP 허용 여부를 확인하세요.'); }
    finally { setBusy(false); }
  }
  return <form className="mcp-trial" onSubmit={event => { event.preventDefault(); void search(); }}>
    <h3>MCP 검색 체험</h3>
    <p>{token ? '발급한 토큰' : '현재 웹 계정'}의 권한으로 knowledge.search를 실행합니다.</p>
    <div className="mcp-copy"><input aria-label="MCP 검색어" value={query} onChange={e => setQuery(e.target.value)} disabled={busy}/>
      <button type="submit" className="outline-button" disabled={!query.trim() || busy}>{busy ? '검색 중…' : '검색 실행'}</button></div>
    <div role="status">{message}</div>
    {quotes.map((text, index) => <blockquote key={index}>{text}</blockquote>)}
  </form>;
}
