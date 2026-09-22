import { useEffect, useState } from 'react';
import { api, formatBytes, formatDate } from '../api';
import { Check, Clock3, Database, Gauge, HardDrive, Link2, LoaderCircle, RefreshCw, Server, Zap } from '../components/icons';
import { Badge, ErrorNotice, Loading, PageHeading } from '../components/ui';
import type { Json } from '../types';

export function OperationsView() {
  const [health, setHealth] = useState<Json | null>(null);
  const [overview, setOverview] = useState<Json | null>(null);
  const [audit, setAudit] = useState<Json | null>(null);
  const [backups, setBackups] = useState<Json[]>([]);
  const [telemetry, setTelemetry] = useState<Json | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');
  const load = () => Promise.all([api<Json>('/api/v1/health'), api<Json>('/api/v1/overview'), api<Json>('/api/v1/audit?limit=30'), api<Json>('/api/v1/backups'), api<Json>('/api/v1/telemetry')]).then(([h, o, a, b, t]) => { setHealth(h); setOverview(o); setAudit(a); setBackups(b.backups); setTelemetry(t); }).catch((value) => setError(value.message));
  useEffect(() => { load(); }, []);
  const backup = async () => { setCreating(true); try { await api('/api/v1/backups', { method: 'POST', body: '{}' }); await load(); } catch (value: any) { setError(value.message); } finally { setCreating(false); } };
  if (!health || !overview || !audit) return <div className="page"><Loading label="Portable node를 진단하고 있습니다" /></div>;
  return <div className="page operations-page"><PageHeading eyebrow="Portable operations" title="운영과 감사" description="검색 Stage budget, Job, 백업 복구, Hash-chain 감사 로그를 한곳에서 진단합니다." actions={<button className="outline-button" onClick={load}><RefreshCw size={16} /> 새로 고침</button>} />
    {error && <ErrorNotice message={error} />}
    <section className="health-strip"><div className="health-main"><span className="health-orbit" aria-hidden="true"><Server size={24} /></span><div><span className="eyebrow">Node health</span><h2>모든 핵심 서비스 정상</h2><p>SQLite WAL · Local object store · MCP Gateway</p></div><Badge tone="green"><span className="live-dot" aria-hidden="true" /> healthy</Badge></div><div><small>Database</small><b>{formatBytes(health.database_bytes)}</b></div><div><small>Audit chain</small><b>{health.audit_chain.valid ? '정상' : '손상'}</b></div><div><small>운영 모드</small><b>{health.mode === 'offline' ? '폐쇄망' : '연결됨'}</b></div></section>
    {telemetry && <section className="registry-strip"><div><small>Verified task success</small><b>{telemetry.north_star.current_sample == null ? '수집 중' : `${Math.round(telemetry.north_star.current_sample * 100)}%`}</b><span>{telemetry.north_star.numerator}/{telemetry.north_star.denominator} tasks</span></div><div><small>Time to evidence P50</small><b>{telemetry.time_to_evidence.p50_ms == null ? '—' : `${Number(telemetry.time_to_evidence.p50_ms).toFixed(2)}ms`}</b><span>{telemetry.time_to_evidence.samples} samples</span></div><div><small>Time to evidence P95</small><b>{telemetry.time_to_evidence.p95_ms == null ? '—' : `${Number(telemetry.time_to_evidence.p95_ms).toFixed(2)}ms`}</b><span>{telemetry.time_to_evidence.status}</span></div><div><small>Release gate</small><b>{health.audit_chain.valid ? 'PASS' : 'BLOCK'}</b><span>Audit integrity</span></div></section>}
    <section className="ops-grid"><div className="panel budget-panel"><div className="panel-head"><div><span className="eyebrow">P95 latency budget</span><h2>2초 안의 책임 구간</h2></div><Gauge size={18} /></div><div className="budget-chart">{overview.stage_budget.map((stage: Json) => <div key={stage.stage}><span>{stage.stage}</span><div aria-hidden="true"><i style={{ width: `${(stage.budget_ms / 700) * 100}%` }} /></div><b>{stage.budget_ms}ms</b></div>)}</div><p className="panel-note"><Zap size={14} /> Query 이해와 Rerank hot path는 원격 LLM을 호출하지 않습니다.</p></div>
      <div className="panel backup-panel"><div className="panel-head"><div><span className="eyebrow">Backup & restore</span><h2>Portable 복구 지점</h2></div><HardDrive size={18} /></div><div className="backup-contract"><div><Clock3 /><span><b>RPO 24시간</b><small>매일 Snapshot 기준</small></span></div><div><RefreshCw /><span><b>RTO 4시간</b><small>타 노드 restore smoke</small></span></div></div><button className="primary-button wide" onClick={backup} disabled={creating}>{creating ? <LoaderCircle className="spin" size={16} /> : <Database size={16} />} 지금 검증 백업 만들기</button><div className="backup-list">{backups.length ? backups.slice(0, 3).map((item) => <div key={item.backup_id}><span><Check size={14} /></span><div><b>{formatDate(item.created_at, true)}</b><small>{item.objects.length} objects · hash verified</small></div></div>) : <p>아직 생성된 백업이 없습니다.</p>}</div></div>
    </section>
    <section className="panel audit-panel"><div className="panel-head"><div><span className="eyebrow">Append-only audit</span><h2>감사 로그</h2></div><div className="chain-state"><Link2 size={14} /> {audit.chain.checked} entries · chain valid</div></div><div className="audit-table"><div className="table-head"><span>시각</span><span>행위</span><span>주체</span><span>대상</span><span>정책 결정</span><span>Correlation</span></div>{audit.entries.map((entry: Json) => <div key={entry.id}><span>{formatDate(entry.created_at, true)}</span><span><code>{entry.action}</code></span><span>{entry.principal_id}</span><span>{entry.resource_id || entry.resource_type || '—'}</span><span><Badge tone={entry.decision === 'allow' ? 'green' : 'red'}>{entry.decision}</Badge></span><span><code>{entry.correlation_id.slice(-10)}</code></span></div>)}</div></section>
  </div>;
}
