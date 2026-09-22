import { useEffect, useState } from 'react';
import { api } from '../api';
import { Braces, Check, ChevronDown, ChevronRight, Database, Fingerprint, LoaderCircle, ShieldCheck, Sparkles, UserRound } from '../components/icons';
import { Badge, ErrorNotice, PageHeading } from '../components/ui';
import type { Json } from '../types';

export function AgentView() {
  const [tools, setTools] = useState<Json[]>([]);
  const [models, setModels] = useState<Json[]>([]);
  const [agents, setAgents] = useState<Json[]>([]);
  const [session, setSession] = useState<Json | null>(null);
  const [pack, setPack] = useState<Json | null>(null);
  const [objective, setObjective] = useState('Atlas 프로젝트의 한국어 검색 위험과 대응 근거를 정리한다.');
  const [loading, setLoading] = useState(false);
  const [category, setCategory] = useState('');
  const [error, setError] = useState('');
  useEffect(() => { Promise.all([api<Json>('/api/v1/tools'), api<Json>('/api/v1/models'), api<Json>('/api/v1/agents')])
    .then(([toolData, modelData, agentData]) => { setTools(toolData.tools); setModels(modelData.models); setAgents(agentData.agents); }); }, []);
  const categories = [...new Set(tools.map((tool) => tool.category))];
  const buildPack = async () => {
    setLoading(true); setError('');
    try {
      let active = session;
      if (!active) { active = await api<Json>('/api/v1/sessions', { method: 'POST', body: JSON.stringify({ objective, profile: 'knowledge-reader' }) }); setSession(active); }
      setPack(await api<Json>('/api/v1/context-packs', { method: 'POST', body: JSON.stringify({ objective, query: objective, session_id: active.session_id, token_budget: 2400 }) }));
    } catch (value: any) { setError(value.message); }
    finally { setLoading(false); }
  };
  return <div className="page agent-page"><PageHeading eyebrow="MCP 2025-11-25" title="Agent Gateway" description="사람과 Agent는 같은 Evidence에서 출발합니다. Tool은 Profile·Scope·Risk 정책의 교집합만 노출됩니다." actions={<Badge tone="green"><span className="live-dot" aria-hidden="true" /> Streamable HTTP ready</Badge>} />
    {error && <ErrorNotice message={error} />}
    <section className="gateway-map"><div><span><UserRound size={20} /></span><b>Principal</b><small>OIDC · Scope</small></div><ChevronRight /><div><span><Braces size={20} /></span><b>MCP Gateway</b><small>Schema · Session</small></div><ChevronRight /><div><span><ShieldCheck size={20} /></span><b>Policy</b><small>Risk · Approval</small></div><ChevronRight /><div><span><Database size={20} /></span><b>Knowledge Engine</b><small>Evidence · Graph</small></div></section>
    <section className="registry-strip"><div><small>등록 Agent</small><b>{agents.length}</b><span>{agents[0]?.profile || '—'}</span></div><div><small>Local models</small><b>{models.length}</b><span>{models.map((model) => model.kind).join(' · ')}</span></div><div><small>Model health</small><b>{models.filter((model) => model.health === 'healthy').length}/{models.length}</b><span>외부 전송 없음</span></div><div><small>Session policy</small><b>4 / 10</b><span>동시 Tool / Pack</span></div></section>
    <section className="agent-layout"><div className="panel context-builder"><div className="panel-head"><div><span className="eyebrow">Context Pack 1.1.0</span><h2>Agent용 근거 만들기</h2></div><Fingerprint size={19} /></div><label>작업 목표<textarea rows={3} value={objective} onChange={(event) => setObjective(event.target.value)} /></label><div className="builder-options"><div><small>Token budget</small><b>2,400</b></div><div><small>Profile</small><b>knowledge-reader</b></div><div><small>수명</small><b>60분</b></div></div><button className="primary-button wide" onClick={buildPack} disabled={loading}>{loading ? <LoaderCircle className="spin" size={17} /> : <Sparkles size={17} />} Context Pack 생성</button>{session && <div className="session-line"><span className="pulse-dot" aria-hidden="true" /><span>Session {session.session_id.slice(-10)}</span><Badge tone="green">active</Badge></div>}
        {pack && <div className="pack-receipt"><div className="receipt-head"><Check size={17} /><div><b>Pack이 계약 검증을 통과했습니다</b><small>{pack.context_pack_id}</small></div></div><div className="pack-numbers"><div><strong>{pack.evidence.length}</strong><span>Evidence</span></div><div><strong>{Object.values(pack.entities).flat().length}</strong><span>Entities</span></div><div><strong>{pack.relationships.length}</strong><span>Relations</span></div><div><strong>{pack.token_budget.used}</strong><span>Tokens</span></div></div><div className="fingerprint-line"><Fingerprint size={14} /><code>{pack.acl_fingerprint.slice(0, 32)}…</code></div><details><summary>구조화 JSON 보기 <ChevronDown size={14} /></summary><pre>{JSON.stringify(pack, null, 2)}</pre></details></div>}
      </div>
      <div className="panel tool-registry"><div className="panel-head"><div><span className="eyebrow">Visible tool registry</span><h2>{tools.length}개 Tool</h2></div><Badge tone="blue">Profile filtered</Badge></div><div className="tool-filters"><button type="button" aria-pressed={!category} className={!category ? 'active' : ''} onClick={() => setCategory('')}>전체</button>{categories.map((value) => <button type="button" aria-pressed={category === value} className={category === value ? 'active' : ''} onClick={() => setCategory(value)} key={value}>{value.replace('Knowledge ', '').replace(' & ', '·')}</button>)}</div><div className="tool-list" role="list">{tools.filter((tool) => !category || tool.category === category).map((tool) => <div role="listitem" key={tool.name}><span className={`risk risk-${tool.risk_level.toLocaleLowerCase()}`}>{tool.risk_level}</span><div><code>{tool.name}</code><p>{tool.description}</p></div><Badge>{tool.version}</Badge></div>)}</div></div>
    </section>
  </div>;
}
