import { useCallback, useEffect, useState } from 'react';
import type { InferenceConclusion, InferencePremise, InferenceProof, OntologyInference } from '../../shared/ontology-inference';
import { api } from '../api';
import { RefreshCw } from '../components/icons';
import { Badge } from '../components/ui';
import { useResource } from '../use-resource';

function Fact({ fact }: { fact: Omit<InferencePremise, 'id'> }) {
  return <>
    <strong>{fact.source_name} → {fact.target_name}</strong>
    <span>{fact.label} · {fact.type}</span>
    <small>유효 기간 {fact.valid_from || '시작 제한 없음'} ~ {fact.valid_to || '종료 제한 없음'}</small>
  </>;
}

interface Evidence { document_title: string; location: string; quote: string }
interface Pack { id: string; name: string; status: string }

interface EvidenceAccess {
  onDenied: () => void;
  verify: (signal: AbortSignal) => Promise<boolean>;
}

function EvidenceQuote({ id, onDenied, verify }: EvidenceAccess & { id: string }) {
  const load = useCallback(async (signal: AbortSignal) => {
    try {
      const evidence = await api<Evidence>('/api/v1/evidence/' + encodeURIComponent(id), { signal, cache: 'no-store' });
      signal.throwIfAborted();
      if (!await verify(signal)) throw new Error('관계 경로가 변경되었습니다.');
      return evidence;
    } catch (error) {
      if (!signal.aborted) onDenied();
      throw error;
    }
  }, [id, onDenied, verify]);
  const { data, loading, error } = useResource(load);
  if (loading) return <p role="status">근거 확인 중…</p>;
  if (error || !data) return <p role="alert">현재 권한으로 근거를 확인할 수 없습니다.</p>;
  return <blockquote>{data.quote}<footer>{data.document_title} · {data.location}</footer></blockquote>;
}

interface Selection { index: number; quote?: { stepId: string; id: string } }

function Premise({ step, number, onDenied, verify, open, toggle }: EvidenceAccess & {
  step: InferencePremise; number: number; open?: string; toggle: (id?: string) => void;
}) {
  return <li>
    <Fact fact={step} />
    {step.evidence_ids.map((id, index) => <button type="button" key={id} className="outline-button"
      aria-label={`${number}단계 근거 ${index + 1}`} aria-expanded={open === id}
      onClick={() => toggle(open === id ? undefined : id)}>근거 {index + 1}</button>)}
    {open && <EvidenceQuote key={open} id={open} onDenied={onDenied} verify={verify} />}
  </li>;
}

const ruleLabels = { direct: '직접 관계', transitive: '추이', symmetric: '대칭', inverseOf: '역관계', propertyChain: '관계 연쇄' };

function Conclusion({ item, proofs, selection, select, onDenied, verify }: EvidenceAccess & {
  item: InferenceConclusion;
  proofs: InferenceProof[];
  selection: Selection | null;
  select: (choice: Selection | null) => void;
}) {
  const expanded = selection !== null;
  const selected = selection?.index ?? 0;
  const proof = proofs[selected];
  return <>
    <div>
      {proof.rule === 'direct' ? <Badge tone="green">직접 관계</Badge>
        : <Badge tone="violet">추론 · {ruleLabels[proof.rule]} 규칙</Badge>}
      {item.conflict && <Badge tone="amber">상충</Badge>}
    </div>
    <Fact fact={{ ...item, ...proof }} />
    <details open={expanded}>
      <summary onClick={event => {
        event.preventDefault();
        select(expanded ? null : { index: 0 });
      }}>관계 경로와 근거 · {proofs.length > 1 ? `경로 ${proofs.length}개` : `${proof.premises.length}단계`}</summary>
      {expanded && <>
        {proofs.length > 1 && <select aria-label="증명 경로" value={selected} onChange={event => select({ index: event.target.selectedIndex })}>
          {proofs.map((path, index) => <option key={index} value={index}>
            {index === 0 ? '대표 경로' : `대체 경로 ${index}`} · {ruleLabels[path.rule]} · {path.premises.length}단계
          </option>)}
        </select>}
        <ol key={selected}>{proof.premises.map((step, i) =>
          <Premise key={step.id} step={step} number={i + 1} onDenied={onDenied} verify={verify}
            open={selection.quote?.stepId === step.id ? selection.quote.id : undefined}
            toggle={id => select({ index: selected, quote: id ? { stepId: step.id, id } : undefined })} />)}</ol>
      </>}
    </details>
  </>;
}

function pathKey(item: InferenceConclusion) {
  const proofs = [item, ...(item.alternative_proofs ?? [])];
  return JSON.stringify([item.ontology_version, item.source_id, item.type, item.target_id,
    proofs.map(p => [p.rule, p.premises.map(step => [step.id, step.evidence_ids])])]);
}

function Conclusions({ data, pending, refresh, load }: {
  load: (signal: AbortSignal) => Promise<{ result: OntologyInference }>;
  data: OntologyInference | null; pending: boolean; refresh: () => void;
}) {
  const [expanded, setExpanded] = useState<{ path: string; choice: Selection } | null>(null);
  useEffect(() => {
    if (!pending && expanded && !data?.items.some(item => pathKey(item) === expanded.path)) setExpanded(null);
  }, [pending, data, expanded]);
  const verify = useCallback(async (signal: AbortSignal) => {
    const { result } = await load(signal);
    return result.items.some(item => pathKey(item) === expanded?.path);
  }, [expanded, load]);
  const onDenied = useCallback(() => {
    setExpanded(null);
    refresh();
  }, [refresh]);
  return <>
    {pending && <p role="status">관계 확인 중…</p>}
    {!pending && data && <>
      <small>온톨로지 버전 {data.ontology_version}</small>
      {data.truncated && <p role="status">탐색 한도에 도달해 일부 결과만 표시합니다.</p>}
      {!data.items.length && <p role="status">미확인 · 현재 권한과 시점에서 확인된 관계가 없습니다. 관계가 없다는 뜻은 아닙니다.</p>}
    </>}
    {data?.items.map(item => {
      const path = pathKey(item);
      // Unmount quotes during checks. Only an unchanged proof list can
      // restore the requested index and fetch its evidence.
      return <article key={path}>{!pending && <Conclusion item={item}
        proofs={[item, ...(item.alternative_proofs ?? [])]} onDenied={onDenied} verify={verify}
        selection={expanded?.path === path ? expanded.choice : null}
        select={choice => {
          setExpanded(choice ? { path, choice } : null);
          if (choice) refresh();
        }} />}</article>;
    })}
  </>;
}

export function RelationExplanation({ entityId, revision }: { entityId: string; revision: number }) {
  const [packId, setPackId] = useState('');
  const packs = useResource(useCallback((signal: AbortSignal) =>
    api<{ packs: Pack[] }>('/api/v1/ontology/packs?available=true', { signal, cache: 'no-store' }), [revision]));
  const load = useCallback(async (signal: AbortSignal) => {
    const params = new URLSearchParams({ entity_id: entityId });
    if (packId) params.set('package_id', packId);
    return { packId, result: await api<OntologyInference>('/api/v1/ontology/inference?' + params, { signal, cache: 'no-store' }) };
  }, [entityId, packId, revision]);
  const { data: response, loading, error, reload } = useResource(load);
  const refresh = useCallback(() => {
    void packs.reload();
    void reload();
  }, [packs.reload, reload]);
  const data = response?.packId === packId ? response.result : null;
  const available = packs.loading || packs.error ? [] : packs.data?.packs?.filter(pack => pack.status === 'active') ?? [];
  const pending = loading || (packId !== '' && packs.loading);
  const unavailable = packId && !available.some(pack => pack.id === packId);
  return <section className="relation-explanation" aria-label="관계 설명">
    <header>
      <h3>관계 설명</h3>
      <button type="button" className="icon-button" aria-label="관계 설명 새로고침" disabled={pending}
        onClick={refresh}><RefreshCw size={15} /></button>
    </header>
    <select aria-label="관계 설명 기준" value={packId} onChange={event => setPackId(event.target.value)}>
      <option value="">기본 정의</option>
      {unavailable && <option value={packId} disabled>{packs.loading ? '팩 확인 중…' : '사용할 수 없는 팩'}</option>}
      {available.map(pack =>
        <option key={pack.id} value={pack.id}>{pack.name}</option>)}
    </select>
    {!pending && (error || unavailable || !data?.items) ? <p role="alert">관계를 조회할 수 없습니다.</p>
      : <Conclusions key={packId} load={load} refresh={refresh} pending={pending} data={data} />}
  </section>;
}
