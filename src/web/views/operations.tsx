import { useState } from 'react';
import { api, formatBytes, formatDate } from '../api';
import { Check, Clock3, Database, Gauge, HardDrive, Link2, LoaderCircle, RefreshCw, Server, Zap } from '../components/icons';
import { Badge, Empty, ErrorNotice, Loading, PageHeading, RefreshButton, SuccessNotice } from '../components/ui';
import type { Json } from '../types';

import { useResource } from '../use-resource';
import { PackageTransfer } from '../components/package-transfer';
import { FactVerifierSettings } from '../components/fact-verifier-settings';
import { ModelSettings } from '../components/model-settings';

const loadOperations = async (signal: AbortSignal) => {
  const [health, overview, audit, backups, telemetry] = await Promise.all(['/api/v1/health', '/api/v1/overview', '/api/v1/audit?limit=30', '/api/v1/backups', '/api/v1/telemetry'].map((path) => api<Json>(path, { signal })));
  return { health, overview, audit, backups: (backups.backups || []) as Json[], telemetry };
};

export function OperationsView() {
  const { data, loading, error: loadError, reload } = useResource(loadOperations);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const backup = async () => {
    if (creating) return;
    setCreating(true); setError(''); setNotice('');
    try {
      const result = await api<Json>('/api/v1/backups', { method: 'POST', body: '{}' });
      if (!result.verified) setError('백업 파일은 생성됐지만 무결성 검증에 실패했습니다. 관리자 점검이 필요합니다.');
      else setNotice('백업을 만들고 무결성을 확인했습니다.');
      await reload();
    } catch (value) { setError((value as Error).message); }
    finally { setCreating(false); }
  };
  const heading = <PageHeading eyebrow="Operations" title="운영과 감사" description="서비스 상태, 처리 성능, 백업과 감사 기록을 확인합니다." actions={<RefreshButton onClick={reload} loading={loading} disabled={creating} />} />;
  if (!data) return <div className="page operations-page">{heading}{loading ? <Loading label="운영 상태를 불러오고 있습니다" /> : <ErrorNotice message={loadError} onRetry={reload} />}</div>;
  const { health, overview, audit, backups, telemetry } = data;
  const healthy = health.status === 'healthy' && health.audit_chain.valid && audit.chain.valid;
  return <div className="page operations-page">{heading}
    <PackageTransfer />
    <FactVerifierSettings />
    <ModelSettings />
    {(error || loadError) && <ErrorNotice message={error || loadError} onRetry={() => { setError(''); void reload(); }} />}
    {notice && <SuccessNotice message={notice} />}
    {health.malware && <section className="panel ocr-readiness-panel" aria-label="파일 보안 검사 상태"><div className="panel-head"><h2>업로드 파일 보안 검사</h2><Badge tone={health.malware.available ? 'green' : 'amber'}>{health.malware.available ? '연결됨' : '설정 필요'}</Badge></div><p>{health.malware.message}</p>{health.malware.version && <p>{health.malware.version}</p>}</section>}
    {health.ocr && <section className="panel ocr-readiness-panel" aria-label="문자 인식 준비 상태"><div className="panel-head"><div><span className="eyebrow">OCR</span><h2>이미지·스캔 문자 인식</h2></div><Badge tone={health.ocr.images_available ? 'green' : 'amber'}>{health.ocr.images_available ? '이미지 처리 가능' : '설정 필요'}</Badge></div>
      <p>{health.ocr.message}</p><p className="ocr-readiness-detail">언어: {health.ocr.languages.map((language: string) => language === 'kor' ? '한국어' : language === 'eng' ? '영어' : language).join(', ') || '미설정'} · 스캔 PDF: {health.ocr.scanned_pdf_available ? '처리 가능' : '준비 필요'} · 이번 실행의 최근 인식 성공: {health.ocr.last_success_at ? formatDate(health.ocr.last_success_at, true) : '아직 없음'}</p>
    </section>}
    <section className="health-strip"><div className="health-main"><span className="health-orbit" aria-hidden="true"><Server size={24} /></span><div><span className="eyebrow">Node health</span><h2>{healthy ? '기본 구성과 감사 기록 정상' : health.status === 'unknown' ? '외부 모델 연결 확인 필요' : '서비스 점검이 필요합니다'}</h2><p>SQLite WAL · Local object store · MCP Gateway</p></div><Badge tone={healthy ? "green" : "red"}>{healthy ? "정상" : "점검 필요"}</Badge></div><div><small>Database</small><b>{formatBytes(health.database_bytes)}</b></div><div><small>Audit chain</small><b>{health.audit_chain.valid ? '정상' : '손상'}</b></div><div><small>운영 모드</small><b>{health.mode === 'offline' ? '폐쇄망' : '연결됨'}</b></div></section>
    {telemetry && <section className="registry-strip"><div><small>Verified task success</small><b>{telemetry.north_star.current_sample == null ? '수집 중' : `${Math.round(telemetry.north_star.current_sample * 100)}%`}</b><span>{telemetry.north_star.numerator}/{telemetry.north_star.denominator} tasks</span></div><div><small>Time to evidence P50</small><b>{telemetry.time_to_evidence.p50_ms == null ? '—' : `${Number(telemetry.time_to_evidence.p50_ms).toFixed(2)}ms`}</b><span>{telemetry.time_to_evidence.samples} samples</span></div><div><small>Time to evidence P95</small><b>{telemetry.time_to_evidence.p95_ms == null ? '—' : `${Number(telemetry.time_to_evidence.p95_ms).toFixed(2)}ms`}</b><span>{telemetry.time_to_evidence.status}</span></div><div><small>감사 무결성</small><b>{health.audit_chain.valid ? 'PASS' : 'BLOCK'}</b><span>출시 검증은 별도</span></div></section>}
    <section className="ops-grid"><div className="panel budget-panel"><div className="panel-head"><div><span className="eyebrow">P95 latency budget</span><h2>2초 안의 책임 구간</h2></div><Gauge size={18} /></div><div className="budget-chart">{overview.stage_budget.map((stage: Json) => <div key={stage.stage}><span>{stage.stage}</span><div aria-hidden="true"><i style={{ width: `${(stage.budget_ms / 700) * 100}%` }} /></div><b>{stage.budget_ms}ms</b></div>)}</div><p className="panel-note"><Zap size={14} /> 검색 경로의 목표 예산입니다. 외부 모델 생성·답변 검증 시간은 별도로 측정하세요.</p></div>
      <div className="panel backup-panel"><div className="panel-head"><div><span className="eyebrow">Backup & restore</span><h2>백업 복구 지점</h2></div><HardDrive size={18} /></div><div className="backup-contract"><div><Clock3 /><span><b>복구 시점 목표</b><small>백업 주기로 확인 필요</small></span></div><div><RefreshCw /><span><b>복구 시간 목표</b><small>별도 복원 시험 필요</small></span></div></div><button className="primary-button wide" onClick={backup} disabled={creating}>{creating ? <LoaderCircle className="spin" size={16} /> : <Database size={16} />} 지금 검증 백업 만들기</button><div className="backup-list">{backups.length ? backups.slice(0, 3).map((item) => <div key={item.backup_id}><span><Check size={14} /></span><div><b>{formatDate(item.created_at, true)}</b><small>{item.object_count}개 파일</small></div></div>) : <p>아직 백업이 없습니다. 위 버튼으로 복구 지점을 만드세요.</p>}</div></div>
    </section>
    <section className="panel audit-panel"><div className="panel-head"><div><span className="eyebrow">Append-only audit</span><h2>감사 로그</h2></div><div className="chain-state"><Link2 size={14} /> {audit.chain.checked}개 기록 · {audit.chain.valid ? '무결성 정상' : '무결성 오류'}</div></div><div className="audit-table" role="region" aria-label="감사 로그 목록" tabIndex={0}><div className="table-head"><span>시각</span><span>행위</span><span>주체</span><span>대상</span><span>정책 결정</span><span>Correlation</span></div>{audit.entries.map((entry: Json) => <div key={entry.id}><span>{formatDate(entry.created_at, true)}</span><span><code>{entry.action}</code></span><span>{entry.principal_id}</span><span>{entry.resource_id || entry.resource_type || '—'}</span><span><Badge tone={entry.decision === 'allow' ? 'green' : 'red'}>{entry.decision}</Badge></span><span><code>{String(entry.correlation_id || '—').slice(-10)}</code></span></div>)}</div>{audit.entries.length === 0 && <Empty title="감사 기록이 없습니다" body="검색과 관리 작업이 발생하면 이곳에 기록됩니다." />}</section>
  </div>;
}
