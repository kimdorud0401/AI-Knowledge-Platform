import { useRef, useState } from 'react';
import { api } from '../api';
import { Braces, Check, ChevronDown, ChevronRight, Database, Fingerprint, LoaderCircle, ShieldCheck, Sparkles, UserRound } from '../components/icons';
import { Badge, Empty, ErrorNotice, Loading, PageHeading, RefreshButton } from '../components/ui';
import type { Json } from '../types';

import { useResource } from '../use-resource';
import { AgentConnections } from '../components/agent-connections';
import { AgentExecutors } from '../components/agent-executors';
import { KnowledgeChangeHistory } from '../components/knowledge-change-history';

const loadCatalog = async (signal: AbortSignal) => {
  const [tools, models, agents] = await Promise.all(['/api/v1/tools', '/api/v1/models', '/api/v1/agents'].map((path) => api<Json>(path, { signal })));
  return { tools: tools.tools as Json[], models: models.models as Json[], agents: agents.agents as Json[] };
};

type OntologyPackOption = { id: string; name: string; version: string; collection_id?: string | null };

export function AgentView({ ontologyPacks = [] }: { ontologyPacks?: OntologyPackOption[] }) {
  const { data, loading: catalogLoading, error: catalogError, reload } = useResource(loadCatalog);
  const { tools, models, agents } = data || { tools: [] as Json[], models: [] as Json[], agents: [] as Json[] };
  const sessionObjective = useRef('');
  const [session, setSession] = useState<Json | null>(null);
  const [pack, setPack] = useState<Json | null>(null);
  const [objective, setObjective] = useState('Atlas 프로젝트의 한국어 검색 위험과 대응 근거를 정리한다.');
  const [ontologyPackageId, setOntologyPackageId] = useState('');
  const [loading, setLoading] = useState(false);
  const [section, setSection] = useState(0);
  const [category, setCategory] = useState('');
  const [error, setError] = useState('');
  const categories: string[] = [...new Set<string>(tools.map((tool: Json) => String(tool.category)))];
  const buildPack = async () => {
    if (loading || !objective.trim()) return;
    setLoading(true); setError(''); setPack(null);
    try {
      let active = sessionObjective.current === objective.trim() ? session : null;
      if (!active) { active = await api<Json>('/api/v1/sessions', { method: 'POST', body: JSON.stringify({ objective, profile: 'knowledge-reader' }) }); setSession(active); sessionObjective.current = objective.trim(); }
      setPack(await api<Json>('/api/v1/context-packs', { method: 'POST', body: JSON.stringify({
        objective, query: objective, session_id: active.session_id, token_budget: 2400,
        ...(ontologyPackageId ? { ontology_package_id: ontologyPackageId } : {}),
      }) }));
    } catch (value: any) { setError(value.message); }
    finally { setLoading(false); }
  };
  return <div className="page agent-page"><PageHeading eyebrow="MCP 2025-11-25" title="MCP와 에이전트" description="외부 앱에 지식을 연결하고 앱별로 허용할 자료와 작업을 설정하세요." actions={section === 1 && <RefreshButton onClick={reload} loading={catalogLoading} disabled={loading} />} />
    <div className="agent-tabs" role="group" aria-label="에이전트 관리">
      {['MCP 연결', '도구와 근거', '작업 위임', '변경 이력'].map((title,index) =>
        <button key={title} aria-pressed={section === index} onClick={() => setSection(index)}>{title}</button>)}
    </div>
    <div hidden={section !== 0}><AgentConnections /></div>
    <div hidden={section !== 2}><AgentExecutors /></div>
    <div hidden={section !== 3}><KnowledgeChangeHistory /></div>
    <div hidden={section !== 1}>
    {error && <ErrorNotice message={error} />}{catalogError && <ErrorNotice message={catalogError} onRetry={reload} />}{catalogLoading && <Loading label="에이전트와 도구 목록을 불러오고 있습니다" />}
    <section className="gateway-map"><div><span><UserRound size={20} /></span><b>Principal</b><small>OIDC · Scope</small></div><ChevronRight /><div><span><Braces size={20} /></span><b>MCP Gateway</b><small>Schema · Session</small></div><ChevronRight /><div><span><ShieldCheck size={20} /></span><b>Policy</b><small>Risk · Approval</small></div><ChevronRight /><div><span><Database size={20} /></span><b>Knowledge Engine</b><small>Evidence · Graph</small></div></section>
    <section className="registry-strip"><div><small>등록 Agent</small><b>{agents.length}</b><span>{agents[0]?.profile || '—'}</span></div><div><small>Local models</small><b>{models.length}</b><span>{models.map((model: Json) => model.kind).join(' · ')}</span></div><div><small>Model health</small><b>{models.filter((model: Json) => model.health === 'healthy').length}/{models.length}</b><span>모델 연결 상태</span></div><div><small>Session policy</small><b>4 / 10</b><span>동시 Tool / Pack</span></div></section>
    <section className="agent-layout"><div className="panel context-builder"><div className="panel-head"><div><span className="eyebrow">Context Pack 1.1.0</span><h2>Agent용 근거 만들기</h2></div><Fingerprint size={19} /></div><label>작업 목표<textarea disabled={loading} rows={3} value={objective} onChange={(event) => setObjective(event.target.value)} /></label>
        <label className="builder-domain">지식 영역과 온톨로지<select disabled={loading} aria-label="Agent 지식 영역과 온톨로지 팩" value={ontologyPackageId} onChange={(event) => setOntologyPackageId(event.target.value)}><option value="">내 접근 범위 전체</option>{ontologyPacks.map((item) => <option key={item.id} value={item.id}>{item.name} · v{item.version}</option>)}</select><small>선택한 팩의 컬렉션 문서와 어휘를 Context Pack에 함께 적용합니다.</small></label>
        <div className="builder-options"><div><small>Token budget</small><b>2,400</b></div><div><small>Profile</small><b>knowledge-reader</b></div><div><small>수명</small><b>60분</b></div></div><button className="primary-button wide" onClick={buildPack} disabled={loading || catalogLoading || !data || !objective.trim()}>{loading ? <LoaderCircle className="spin" size={17} /> : <Sparkles size={17} />} Context Pack 생성</button>{session && <div className="session-line"><span className="pulse-dot" aria-hidden="true" /><span>Session {session.session_id.slice(-10)}</span><Badge tone="green">active</Badge></div>}
        {pack && <div className="pack-receipt"><div className="receipt-head"><Check size={17} /><div><b>Pack이 계약 검증을 통과했습니다</b><small>{pack.context_pack_id}</small></div></div><div className="pack-numbers"><div><strong>{pack.evidence.length}</strong><span>Evidence</span></div><div><strong>{Object.values(pack.entities).flat().length}</strong><span>Entities</span></div><div><strong>{pack.relationships.length}</strong><span>Relations</span></div><div><strong>{pack.token_budget.used}</strong><span>Tokens</span></div></div><div className="fingerprint-line"><Fingerprint size={14} /><code>{pack.acl_fingerprint.slice(0, 32)}…</code></div><details><summary>구조화 JSON 보기 <ChevronDown size={14} /></summary><pre>{JSON.stringify(pack, null, 2)}</pre></details></div>}
      </div>
      <div className="panel tool-registry"><div className="panel-head"><div><span className="eyebrow">Visible tool registry</span><h2>{tools.length}개 Tool</h2></div><Badge tone="blue">Profile filtered</Badge></div><div className="tool-filters"><button type="button" aria-pressed={!category} className={!category ? 'active' : ''} onClick={() => setCategory('')}>전체</button>{categories.map((value) => <button type="button" aria-pressed={category === value} className={category === value ? 'active' : ''} onClick={() => setCategory(value)} key={value}>{value.replace('Knowledge ', '').replace(' & ', '·')}</button>)}</div><div className="tool-list" role="list">{!catalogLoading && !catalogError && tools.length === 0 && <Empty title="사용 가능한 도구가 없습니다" body="관리자에게 에이전트 실행 권한을 확인하세요." />}{tools.filter((tool: Json) => !category || tool.category === category).map((tool: Json) => <div role="listitem" key={tool.name}><span className={`risk risk-${tool.risk_level.toLocaleLowerCase()}`}>{tool.risk_level}</span><div><code>{tool.name}</code><p>{tool.description}</p></div><Badge>{tool.version}</Badge></div>)}</div></div>
    </section>
    </div>
  </div>;
}
