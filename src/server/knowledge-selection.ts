import type { EffectiveScope } from '../shared/types.js';
import { AuthorizationService } from './authz.js';
import { activeOntologyPackForCollection, getOntologyPack } from './ontology.js';
import { getDb } from './db.js';

export class KnowledgeSelectionError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) { super(message); }
}

export function resolveKnowledgeSelection(scope: EffectiveScope, input: unknown = {}): { collectionId?: string; ontologyPackageId?: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new KnowledgeSelectionError('INVALID_ARGUMENT', 'scope must be an object.');
  const values = input as Record<string, unknown>;
  if (Object.keys(values).some((key) => !['collection_id', 'ontology_package_id'].includes(key))
    || Object.values(values).some((value) => value !== undefined && (typeof value !== 'string' || !value.trim()))) {
    throw new KnowledgeSelectionError('INVALID_ARGUMENT', 'Supported scope fields: collection_id, ontology_package_id (nonempty strings).');
  }
  let collectionId = values.collection_id as string | undefined;
  const ontologyPackageId = values.ontology_package_id as string | undefined
    || (collectionId ? activeOntologyPackForCollection(scope.tenantId, collectionId) : undefined);
  if (ontologyPackageId) {
    const pack = getOntologyPack(scope.tenantId, ontologyPackageId);
    if (!pack || pack.status !== 'active' || pack.collection_id && !AuthorizationService.canRead(scope, {
      tenantId: scope.tenantId, collectionId: String(pack.collection_id), securityLabel: scope.pushdown.securityLabelMax,
    })) throw new KnowledgeSelectionError('ONTOLOGY_PACK_UNAVAILABLE', 'The selected ontology pack is unavailable.', 404);
    if (pack.collection_id && collectionId && pack.collection_id !== collectionId) {
      throw new KnowledgeSelectionError('ONTOLOGY_PACK_COLLECTION_MISMATCH', 'The selected ontology pack belongs to a different collection.');
    }
    collectionId ||= pack.collection_id ? String(pack.collection_id) : undefined;
  }
  if (collectionId && (!getDb().prepare('SELECT id FROM collections WHERE tenant_id=? AND id=?').get(scope.tenantId, collectionId)
    || !AuthorizationService.canRead(scope, { tenantId: scope.tenantId, collectionId, securityLabel: scope.pushdown.securityLabelMax }))) {
    throw new KnowledgeSelectionError('COLLECTION_UNAVAILABLE', 'The selected collection is unavailable.', 404);
  }
  return { collectionId, ontologyPackageId };
}
