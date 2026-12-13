import { prepareRead } from './db.js';
import { AuthorizationService } from './authz.js';
import { verifiedSourceVersionReadable } from './source-lineage.js';
import { entityIdentityKind } from '../shared/entity-identity.js';
import type { EffectiveScope } from '../shared/types.js';
import { structuredSnapshotReadable, structuredState } from './structured-knowledge.js';
import {registeredEntityCurrent,registeredEntityReadable,identityPayloadRevision} from './entity-identities.js';
import {memoKnowledgeRead,snapshotReadAllowed} from './knowledge-read.js';

type Row = Record<string, unknown>;

export function documentVisible(scope: EffectiveScope, documentId: string): boolean {
  return memoKnowledgeRead(scope.tenantId,'document-visible',[scope,documentId],()=>documentVisibleUncached(scope,documentId));
}
function documentVisibleUncached(scope: EffectiveScope, documentId: string): boolean {
  const row = prepareRead('SELECT * FROM documents WHERE tenant_id = ? AND id = ?').get(scope.tenantId, documentId) as Row | undefined;
  return documentRowVisible(scope,row);
}
function documentRowVisible(scope:EffectiveScope,row:Row|undefined):boolean {
  return Boolean(row && AuthorizationService.canRead(scope, {
    tenantId: String(row.tenant_id), collectionId: String(row.collection_id),
    projectId: row.project_id ? String(row.project_id) : null,
    securityLabel: String(row.security_label), status: String(row.status),
    resourceId: String(row.id), resourceType: 'document',
  }));
}

export function evidenceVisible(scope: EffectiveScope, evidenceId: string): boolean {
  return memoKnowledgeRead(scope.tenantId,'evidence-visible',[scope,evidenceId],()=>evidenceVisibleUncached(scope,evidenceId));
}
function evidenceVisibleUncached(scope: EffectiveScope, evidenceId: string): boolean {
  const row = prepareRead(`SELECT e.document_id, e.security_label, f.security_label AS fragment_label, f.version_id FROM evidence e
    JOIN fragments f ON f.tenant_id = e.tenant_id AND f.id = e.fragment_id WHERE e.tenant_id = ? AND e.id = ?`)
    .get(scope.tenantId, evidenceId) as Row | undefined;
  return evidenceRowVisible(scope,row);
}
function evidenceRowVisible(scope:EffectiveScope,row:Row|undefined):boolean {
  return Boolean(row && documentVisible(scope, String(row.document_id)) && verifiedSourceVersionReadable(scope, String(row.version_id)) && [row.security_label, row.fragment_label]
    .every((label) => AuthorizationService.canRead(scope, { tenantId: scope.tenantId, securityLabel: String(label) })));
}

function idsNeedingVisibilityCheck(
  scope: EffectiveScope,
  namespace: 'evidence-visible' | 'document-visible',
  ids: readonly string[],
): string[] {
  return [...new Set(ids)].filter(id => !snapshotReadAllowed(scope.tenantId, namespace, [scope, id]));
}

/** Populate the same request-scoped verdicts using bounded bulk reads. */
export function prefetchEvidenceVisibility(scope:EffectiveScope,evidenceIds:string[]):void {
  const ids = idsNeedingVisibilityCheck(scope, 'evidence-visible', evidenceIds);
  if(!ids.length)return;
  memoKnowledgeRead(scope.tenantId,'prefetch-evidence-visibility',[scope,ids],()=>{
    const rows:Row[]=[];
    for(let offset=0;offset<ids.length;offset+=128) {
      const batch=ids.slice(offset,offset+128);
      rows.push(...prepareRead(`SELECT e.id,e.document_id,e.security_label,f.security_label AS fragment_label,f.version_id FROM evidence e
        JOIN fragments f ON f.tenant_id=e.tenant_id AND f.id=e.fragment_id WHERE e.tenant_id=? AND e.id IN (${batch.map(()=>'?').join(',')})`)
        .all(scope.tenantId,...batch));
    }
    const documents = idsNeedingVisibilityCheck(scope, 'document-visible', rows.map(row => String(row.document_id)));
    for(let offset=0;offset<documents.length;offset+=128) {
      const batch=documents.slice(offset,offset+128);
      for(const row of prepareRead(`SELECT * FROM documents WHERE tenant_id=? AND id IN (${batch.map(()=>'?').join(',')})`).all(scope.tenantId,...batch))
        memoKnowledgeRead(scope.tenantId,'document-visible',[scope,String(row.id)],()=>documentRowVisible(scope,row));
    }
    for(const row of rows)memoKnowledgeRead(scope.tenantId,'evidence-visible',[scope,String(row.id)],()=>evidenceRowVisible(scope,row));
  });
}

function pageEvidenceIds(row: Row): string[] {
  try {
    const parsed = JSON.parse(String(row.evidence_ids_json || '[]')) as unknown;
    return Array.isArray(parsed) ? [...new Set(parsed.map(String).filter(Boolean))] : [];
  } catch {
    return [];
  }
}

/** Curator review only. Deleted evidence never becomes eligible for answers, publication or fact checks. */
export function evidenceReadableForReview(scope:EffectiveScope,evidenceId:string):boolean {
  const source=prepareRead(`SELECT e.document_id,e.security_label AS evidence_label,f.security_label AS fragment_label,f.version_id FROM evidence e
    JOIN fragments f ON f.tenant_id=e.tenant_id AND f.id=e.fragment_id WHERE e.tenant_id=? AND e.id=?
    UNION ALL SELECT document_id,evidence_label,fragment_label,version_id FROM deleted_evidence_access WHERE tenant_id=? AND evidence_id=? LIMIT 1`)
    .get(scope.tenantId,evidenceId,scope.tenantId,evidenceId) as Row|undefined;
  if(!source)return false;
  const document=prepareRead('SELECT * FROM documents WHERE tenant_id=? AND id=?').get(scope.tenantId,String(source.document_id)) as Row|undefined;
  return Boolean(document&&(!source.version_id||verifiedSourceVersionReadable(scope,String(source.version_id),0,true))&&AuthorizationService.canRead(scope,{tenantId:scope.tenantId,collectionId:String(document.collection_id),
    projectId:document.project_id?String(document.project_id):null,securityLabel:String(document.security_label),resourceType:'document',resourceId:String(document.id)},0,true)
    &&[source.evidence_label,source.fragment_label].every(label=>AuthorizationService.canRead(scope,{tenantId:scope.tenantId,securityLabel:String(label)})));
}

export function materializedPageEvidenceAvailable(tenantId: string, row: Row): boolean {
  if (String(row.tenant_id) !== tenantId || Number(row.stale || 0) !== 0) return false;
  const evidenceIds = pageEvidenceIds(row);
  if (!evidenceIds.length) return false;
  const placeholders = evidenceIds.map(() => '?').join(',');
  const available = prepareRead(`SELECT count(DISTINCT e.id) AS count
    FROM evidence e
    JOIN documents d ON d.id = e.document_id AND d.tenant_id = e.tenant_id
    JOIN fragments f ON f.id = e.fragment_id AND f.tenant_id = e.tenant_id
    JOIN document_versions v ON v.tenant_id=f.tenant_id AND v.id=f.version_id AND v.document_id=d.id AND v.version=d.current_version
    WHERE e.tenant_id = ? AND e.id IN (${placeholders}) AND d.status IN ('published','approved','validated')`)
    .get(tenantId, ...evidenceIds) as { count: number };
  return Number(available.count) === evidenceIds.length;
}

export function materializedPageVisible(scope: EffectiveScope, row: Row): boolean {
  if (!materializedPageEvidenceAvailable(scope.tenantId, row)) return false;
  if (!AuthorizationService.canRead(scope, {
    tenantId: String(row.tenant_id), securityLabel: String(row.security_label || 'internal'),
    status: row.status ? String(row.status) : undefined,
  })) return false;
  return pageEvidenceIds(row).every((evidenceId) => evidenceVisible(scope, evidenceId));
}

export function entityVisible(scope: EffectiveScope, row: Row): boolean {
  return memoKnowledgeRead(scope.tenantId,'entity-visible',[scope,row.tenant_id,identityPayloadRevision(row)],()=>entityVisibleUncached(scope,row));
}
function entityVisibleUncached(scope: EffectiveScope, row: Row): boolean {
  const kind = entityIdentityKind(row);
  if (kind === 'unresolved' || !entityReadableForReview(scope, row)) return false;
  if (kind !== 'concept') return true;
  // Existing automatic concepts may be shared by multiple candidates. Require a
  // current proof readable by this caller, even before the next candidate scan.
  for (const endpoint of ['source_id', 'target_id']) {
    const relations = prepareRead(`SELECT * FROM relations WHERE tenant_id=? AND ${endpoint}=?
      AND verification_json IS NOT NULL AND superseded=0`).iterate(scope.tenantId, String(row.id));
    for (const relation of relations) {
      if (verifiedRelationVisible(scope, relation)) return true;
    }
  }
  return false;
}

/** Verification and curator review require ACL checks even before a candidate can be published. */
export function entityReadableForReview(scope: EffectiveScope, row: Row): boolean {
  if(!registeredEntityCurrent(row)||!registeredEntityReadable(scope,row))return false;
  return AuthorizationService.canRead(scope, {
    tenantId: String(row.tenant_id), projectId: row.project_id ? String(row.project_id) : null,
    securityLabel: String(row.security_label), status: String(row.status),
  }) && (row.type !== 'Document' || documentVisible(scope, String(row.external_id)))
    && (!row.evidence_id || evidenceVisible(scope, String(row.evidence_id)));
}

export function statementVisible(scope: EffectiveScope, row: Row): boolean {
  if (row.verification_json && (structuredState(row, 'statement')?.stale || !structuredSnapshotReadable(scope, row, 'statement'))) return false;
  if (row.tenant_id !== scope.tenantId || !AuthorizationService.canRead(scope, {tenantId: scope.tenantId, securityLabel: String(row.security_label)})) return false;
  let evidenceIds: unknown;
  try {evidenceIds = JSON.parse(String(row.evidence_ids_json || '[]'));} catch {return false;}
  if (!Array.isArray(evidenceIds) || row.deprecation_reason === 'source_deleted' && !evidenceIds.length
    || !evidenceIds.every(evidenceId => typeof evidenceId === 'string' && evidenceVisible(scope, evidenceId))) return false;
  const subject = row.subject_id ? prepareRead('SELECT * FROM entities WHERE tenant_id=? AND id=?').get(scope.tenantId, String(row.subject_id)) as Row | undefined : undefined;
  return !row.subject_id || Boolean(subject && entityVisible(scope, subject));
}

const relationPublished = (row: Row) => ['approved', 'published', 'validated'].includes(String(row.status));

function verifiedRelationVisible(scope: EffectiveScope, row: Row): boolean {
  // The proof supplies concept visibility. Its own endpoint checks must only
  // require readable identities and evidence, never another supporting proof.
  return Boolean(row.verification_json && row.source_id && row.target_id) && relationPublished(row)
    && !structuredState(row, 'relation')?.stale && structuredSnapshotReadable(scope, row, 'relation');
}

export function relationVisible(scope: EffectiveScope, row: Row): boolean {
  if (row.verification_json) return verifiedRelationVisible(scope, row);
  if (String(row.extractor_version || '').startsWith('ontology-auto@') || !relationPublished(row)) return false;
  if (!AuthorizationService.canRead(scope, { tenantId: String(row.tenant_id), securityLabel: String(row.security_label) })) return false;
  if (row.evidence_id && !evidenceVisible(scope, String(row.evidence_id))) return false;
  return [row.source_id, row.target_id].every((entityId) => {
    const entity = prepareRead('SELECT * FROM entities WHERE tenant_id = ? AND id = ?').get(scope.tenantId, String(entityId)) as Row | undefined;
    return Boolean(entity && entityVisible(scope, entity));
  });
}
