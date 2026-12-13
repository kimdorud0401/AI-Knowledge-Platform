import { isDeepStrictEqual } from 'node:util';
import type { InferenceProof } from '../../shared/ontology-inference.js';
import type { EffectiveScope } from '../../shared/types.js';
import { withKnowledgeSnapshot } from '../knowledge-read.js';
import { inferRelations } from '../ontology-inference.js';

const reasons = {
  direct: '직접 확인한 관계',
  inverseOf: '역관계 규칙으로 추론',
  symmetric: '대칭 규칙으로 추론',
  transitive: '추이 규칙으로 추론',
  propertyChain: '관계 연쇄 규칙으로 추론',
};

interface Options {
  packageId?: string;
  maxDepth: number;
  maxResults: number;
  includeEvidence: boolean;
}

function project(scope: EffectiveScope, root: string, options: Omit<Options, 'includeEvidence'>) {
  const inference = inferRelations(scope, root, options.packageId);
  const withinDepth = (proof: InferenceProof) => proof.premises.length <= options.maxDepth;
  let truncated = inference.truncated;
  // The primary proof is shortest, so deeper conclusions have no visible alternative.
  const items = inference.items.filter(withinDepth).slice(0, options.maxResults)
    .map(({ alternative_proofs = [], ...item }) => {
      const visible = alternative_proofs.filter(withinDepth);
      if (visible.length < alternative_proofs.length) truncated = true;
      return { ...item, ...(visible.length ? { alternative_proofs: visible } : {}),
        explanation: item.conflict
          ? reasons[item.rule] + ' (다른 관계와 상충하여 확정할 수 없습니다.)' : reasons[item.rule] };
    });
  if (items.length < inference.items.length) truncated = true;
  return { ...inference, package_id: options.packageId ?? null, max_depth: options.maxDepth,
    max_results: options.maxResults, items, truncated };
}

// A saved proof can become invalid even when its document and entities are still visible.
export function inferenceStillCurrent(scope: EffectiveScope, saved: Record<string, unknown>): boolean {
  if (typeof saved.entity_id !== 'string' || (saved.package_id !== null && typeof saved.package_id !== 'string')
    || typeof saved.max_depth !== 'number' || typeof saved.max_results !== 'number') return false;
  try {
    return isDeepStrictEqual(saved, project(scope, saved.entity_id, {
      packageId: saved.package_id ?? undefined, maxDepth: saved.max_depth, maxResults: saved.max_results,
    }));
  } catch {
    return false;
  }
}

export function explainInference(scope: EffectiveScope, root: string, options: Options,
  readEvidence: (scope: EffectiveScope, id: string) => Record<string, unknown> | null) {
  return withKnowledgeSnapshot(scope.tenantId, () => {
    const inference = project(scope, root, options);
    const { items, truncated } = inference;
    const warnings = truncated ? ['탐색 깊이 또는 결과 한도에 도달해 일부 관계나 증명 경로를 생략했습니다.'] : [];
    if (!items.length) warnings.push('미확인 관계입니다. 읽을 수 있는 근거가 부족해도 관계가 없다고 단정할 수 없습니다.');
    const ids = options.includeEvidence ? [...new Set(items.flatMap(item =>
      [item, ...(item.alternative_proofs ?? [])].flatMap(proof => proof.evidence_ids)))] : [];
    const evidence = ids.slice(0, Math.min(options.maxResults, 20)).flatMap(evidence_id => {
      const row = readEvidence(scope, evidence_id);
      return row ? [{ evidence_id, document_id: row.document_id, fragment_id: row.fragment_id,
        quote: String(row.quote ?? '').slice(0, 240) }] : [];
    });
    if (ids.length > evidence.length) warnings.push('근거 인용은 열람 가능한 범위와 개수 한도 내에서 제공합니다.');
    return { inference, warnings, evidence };
  }, () => {});
}
