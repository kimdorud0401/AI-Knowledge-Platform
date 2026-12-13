import { useEffect, useRef, useState } from 'react';
import type { OntologyReasoning, ReasoningPredicate } from '../../shared/ontology-reasoning';
import { api, ApiError } from '../api';
import { ErrorNotice } from './ui';

type Pack = { id: string; name: string };
const predicates: Record<ReasoningPredicate, string> = {
  'rdfs:subClassOf': '상위 클래스', 'rdfs:subPropertyOf': '상위 속성',
  'rdfs:domain': '정의역', 'rdfs:range': '치역',
  'owl:equivalentClass': '동등한 클래스', 'owl:equivalentProperty': '동등한 속성',
  'owl:inverseOf': '역관계', 'owl:disjointWith': '서로 배타적인 클래스',
};

function analysisError(value: unknown) {
  if (value instanceof ApiError) {
    if (value.status === 503) return '로컬 추론기를 실행할 수 없습니다. 서버 관리자에게 설치 상태를 확인해 달라고 요청하세요. 설치 명령은 npm run owl:install 입니다.';
    if (value.status === 422) return '저장된 정의의 형식을 확인하고 분석 범위를 2 MiB, 삼중항 10,000개 이내로 줄여 주세요.';
    if (value.status === 403) return '분석 권한이 없습니다. 지식 검수자 또는 관리자 권한을 확인하세요.';
    if (value.status === 404 || value.status === 409) return '정의 또는 접근 권한이 변경되었을 수 있습니다. 새로고침한 뒤 분석 대상을 확인하세요.';
  }
  return '정의를 분석하지 못했습니다. 잠시 후 다시 시도하세요.';
}

export function OwlAnalysis({ pack, disabled }: { pack?: Pack; disabled: boolean }) {
  const [result, setResult] = useState<OntologyReasoning & { scope: string }>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  async function analyze(target?: Pack) {
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setResult(undefined);
    setError('');
    try {
      const data = await api<OntologyReasoning>('/api/v1/ontology/reason', {
        signal: controller.signal, method: 'POST', body: JSON.stringify({ package_id: target?.id }),
      });
      if (!controller.signal.aborted) setResult({ ...data, scope: target?.name ?? '테넌트 기본 정의' });
    } catch (value) {
      if (!controller.signal.aborted) setError(analysisError(value));
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return <details className="panel owl-analysis" aria-label="OWL 2 RL 분석">
    <summary>OWL 2 RL 분석</summary>
    <p>서버에 저장된 정의만 로컬에서 분석합니다. 편집 중인 변경과 개별 사실은 제외합니다.
      OWL 2 RL 규칙으로 도출한 관계는 검토용이며 검증된 사실로 저장되지 않습니다.</p>
    <div className="management-actions">
      {pack && <button type="button" className="outline-button" disabled={disabled || busy} onClick={() => void analyze(pack)}>선택한 팩 분석 · {pack.name}</button>}
      <button type="button" className="outline-button" disabled={disabled || busy} onClick={() => void analyze()}>테넌트 기본 정의 분석</button>
    </div>
    {error && <ErrorNotice message={error} />}
    {busy && <p role="status">저장된 정의를 분석 중입니다.</p>}
    {result && <>
      <p role="status">{result.scope} · 저장본 v{result.ontology_version} · {result.inferred.length
        ? `새로 추론한 스키마 관계 ${result.inferred.length}건` : '새로 추론한 스키마 관계가 없습니다.'}</p>
      {result.truncated && <p>결과가 많아 일부만 표시합니다.</p>}
      {result.inferred.length > 0 && <ul aria-label="새로 추론한 스키마 관계">
        {result.inferred.map(({ source, predicate, target }, index) => <li key={index}>
          <b>{source}</b> → {predicates[predicate] ? `${predicates[predicate]} (${predicate})` : predicate} → <b>{target}</b>
        </li>)}
      </ul>}
      {result.warnings.length > 0 && <>
        <h4>분석 시 주의 사항</h4>
        <ul>{result.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>
      </>}
    </>}
  </details>;
}
