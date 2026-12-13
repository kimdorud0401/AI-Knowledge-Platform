import type { EffectiveScope, Principal } from '../shared/types.js';
import { isAgentPrincipal, type ApprovalRecord } from './approvals.js';
import { readablePackCollection } from './ontology-neighborhood.js';
import { OntologyError } from './ontology.js';

export function canReviewOntology(principal: Principal) {
  return principal.roles.some(role => ['knowledge-curator', 'knowledge-admin', 'admin', 'platform-admin'].includes(role))
    && !isAgentPrincipal(principal);
}

export function ontologyImportApprovalVisible(approval: ApprovalRecord, scope: EffectiveScope, principal: Principal) {
  const { kind, import_target, package_id } = approval.action;
  if (kind !== 'ontology_extension' || !import_target) return true;
  if (!canReviewOntology(principal) || typeof package_id !== 'string' || !package_id) return false;
  try {
    readablePackCollection(scope, package_id);
    return true;
  } catch (error) {
    if (error instanceof OntologyError && error.status === 404) return false;
    throw error;
  }
}
