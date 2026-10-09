import { PackageError } from './package-error.js';
import type { StructuredType } from './structured-knowledge.js';

type Row = Record<string, any>;
/** Keep proof ACL ancestry even when a collection export would otherwise include only a relation's first evidence. */
export function validateStructuredPackage(knowledge: Row, version: string, exporting = false): void {
  const provenance = knowledge.provenance || {};
  const entities = new Set((knowledge.entities || []).map((row: Row) => row.id));
  const evidence = new Map<string, Row>((provenance.evidence || []).map((row: Row) => [row.id, row]));
  const deleted = new Map<string, Row>((provenance.deleted_evidence_access || []).map((row: Row) => [row.evidence_id, row]));
  const versions = new Map<string, Row>((provenance.document_versions || []).map((row: Row) => [row.id, row]));
  const fragments = new Map<string, Row>((provenance.fragments || []).map((row: Row) => [row.id, row]));
  const invalid = (scope = false): never => {throw new PackageError(scope ? 409 : 400, scope ? 'PACKAGE_STRUCTURED_SCOPE_INCOMPLETE' : 'PACKAGE_STRUCTURED_PROOF_INVALID',
    scope ? 'Structured facts require all endpoint entities and proof sources. Export the tenant scope to retain their ancestry.' : 'Structured fact proofs are incomplete or invalid. Re-export with package format 1.2.0.');};
  for (const type of ['statement','relation'] as const) for (const row of (knowledge[type === 'statement' ? 'statements' : 'relations'] || []) as Row[]) {
    if (!row.verification_json) {
      if (row.extractor_version === 'structured-fact@1.0.0') invalid();
      continue;
    }
    if (!['1.2.0','1.3.0'].includes(version) || typeof row.verification_json !== 'string') invalid();
    let saved: Row = {};
    try {saved = JSON.parse(row.verification_json);} catch {invalid();}
    if (!saved! || saved.rule_version !== 'structured-fact@1.0.0' || !Array.isArray(saved.sources) || !saved.sources.length
      || saved.sources.length > 8 || !Array.isArray(saved.bindings) || saved.bindings.length !== (type === 'relation' ? 2 : 1)
      || !saved.rule || typeof saved.rule.id !== 'string' || typeof saved.rule.template !== 'string'
      || typeof saved.claim !== 'string' || !/^[a-f0-9]{64}$/u.test(saved.payload_revision || '') || !/^[a-f0-9]{64}$/u.test(saved.ontology_revision || '')) invalid();
    const endpointIds = type === 'statement' ? [row.subject_id] : [row.source_id,row.target_id];
    if (saved.bindings.some((binding: Row, index: number) => binding?.id !== endpointIds[index] || !/^[a-f0-9]{64}$/u.test(binding?.revision || ''))) invalid();
    if (endpointIds.some(entityId => !entities.has(entityId))) invalid(exporting);
    const ids = new Set<string>();
    for (const source of saved.sources) {
      if (!source || typeof source.evidence_id !== 'string' || ids.has(source.evidence_id) || !Number.isSafeInteger(source.version)
        || !['content_hash','normalized_hash','provenance_revision'].every(key => /^[a-f0-9]{64}$/u.test(source[key] || ''))) invalid();
      ids.add(source.evidence_id);
      const proof = evidence.get(source.evidence_id), tombstone = deleted.get(source.evidence_id), sourceVersion = versions.get(source.version_id);
      if (!sourceVersion || !proof && !tombstone) invalid(exporting);
      if (sourceVersion?.document_id !== source.document_id || sourceVersion?.version !== source.version || sourceVersion?.content_hash !== source.content_hash
        || proof && (proof.document_id !== source.document_id || fragments.get(proof.fragment_id)?.version_id !== source.version_id)
        || !proof && (tombstone?.document_id !== source.document_id || tombstone?.version_id !== source.version_id)) invalid();
    }
    let rowIds: unknown;
    try {rowIds = type === 'statement' ? row.evidence_ids || JSON.parse(row.evidence_ids_json || '[]') : [row.evidence_id];} catch {invalid();}
    if (!Array.isArray(rowIds) || !rowIds.length || rowIds.some(evidenceId => !ids.has(evidenceId)) || type === 'statement' && ids.size !== new Set(rowIds).size) invalid();
  }
}
/** Imported attestations remain review records; source trust and grammar approval belong to the destination. */
export function importedStructuredFact<T extends Row>(row: T, type: StructuredType): T {
  if (!row.verification_json) return row;
  return {...row, verification_json: JSON.stringify({...JSON.parse(row.verification_json), imported: true}),
    ...(type === 'statement' ? {knowledge_status: 'candidate'} : {status: 'candidate'})};
}
