import { createHash } from 'node:crypto';
import type { Request } from 'express';
import type { EffectiveScope, Principal, SecurityLabel } from '../shared/types.js';
import { prepareRead } from './db.js';
import { packageDocumentReadable, packageIdentityRealm } from './package-access.js';
import { assertTenantActive } from './tenant-access.js';
import { verifiedSourcePushdown, verifiedSourceReadable } from './source-lineage.js';
import {memoKnowledgeRead} from './knowledge-read.js';

const labelRank: Record<SecurityLabel, number> = {
  public: 0,
  internal: 1,
  confidential: 2,
  restricted: 3,
};

function listHeader(req: Request, name: string, fallback: string[]): string[] {
  const value = req.header(name);
  if (!value) return fallback;
  return value.split(',').map((part) => part.trim()).filter(Boolean);
}

export function principalFromRequest(req: Request): Principal {
  const clearance = (req.header('x-clearance') || 'confidential') as SecurityLabel;
  const safeClearance = clearance in labelRank ? clearance : 'internal';
  return {
    tenantId: req.header('x-tenant-id') || 'acme',
    principalId: req.header('x-principal-id') || 'user_minseo',
    displayName: decodeURIComponent(req.header('x-principal-name') || '%EA%B9%80%EB%AF%BC%EC%84%9C'),
    roles: listHeader(req, 'x-roles', ['employee']),
    collectionIds: listHeader(req, 'x-collections', ['col_policies', 'col_projects', 'col_product', 'col_world_history', 'col_world_classics', 'col_ancient_philosophy']),
    projectIds: listHeader(req, 'x-projects', ['prj_atlas', 'prj_portable']),
    clearance: safeClearance,
    locale: req.header('x-locale') || 'ko-KR',
  };
}

export class AuthorizationService {
  static resolveScope(principal: Principal): EffectiveScope {
    assertTenantActive(principal.tenantId);
    const collections = principal.collectionIds.includes('*') && principal.roles.includes('admin')
      ? (prepareRead('SELECT id FROM collections WHERE tenant_id = ? ORDER BY id').all(principal.tenantId) as Array<{ id: string }>).map((row) => row.id)
      : principal.collectionIds.filter((id) => id !== '*');
    const normalized = {
      tenantId: principal.tenantId,
      principalId: principal.principalId,
      roles: [...principal.roles].sort(),
      collections: [...collections].sort(),
      projects: [...principal.projectIds].filter((id) => id !== '*' || principal.roles.includes('admin')).sort(),
      clearance: principal.clearance,
      policyVersions: ['knowledge-access@1.5.0', 'existence-leak@1.1.0'],
      ...(principal.agent ? { agent: principal.agent.connectionId, delegatedBy: principal.agent.ownerId, agentScopes: [...principal.agent.scopes].sort() } : {}),
    };
    const aclFingerprint = createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
    return {
      tenantId: principal.tenantId,
      principalId: principal.principalId,
      pushdown: {
        collectionIds: normalized.collections,
        projectIds: normalized.projects,
        securityLabelMax: principal.clearance,
        statuses: ['published', 'approved', 'validated'],
      },
      aclFingerprint,
      evaluatedAt: new Date().toISOString(),
      policyVersions: normalized.policyVersions,
      ...(principal.agent ? { aclPrincipalId: principal.agent.ownerId } : {}),
    };
  }

  static canRead(
    scope: EffectiveScope,
    resource: {
      tenantId: string;
      collectionId?: string | null;
      projectId?: string | null;
      securityLabel: string;
      status?: string;
      resourceId?: string;
      resourceType?: string;
    },
    lineageDepth = 0,
    forReview = false,
  ): boolean {
    // Equivalent resource objects can arrive with a different property order.
    return memoKnowledgeRead(scope.tenantId,'authorization-read',[scope,resource.tenantId,resource.collectionId,resource.projectId,
      resource.securityLabel,resource.status,resource.resourceId,resource.resourceType,lineageDepth,forReview],()=>{
      try {
        assertTenantActive(scope.tenantId);
        if (resource.tenantId !== scope.tenantId) return false;
        const label = resource.securityLabel as SecurityLabel;
        if (!(label in labelRank) || labelRank[label] > labelRank[scope.pushdown.securityLabelMax]) return false;
        if (resource.collectionId && !scope.pushdown.collectionIds.includes(resource.collectionId)) return false;
        if (resource.projectId && !scope.pushdown.projectIds.includes('*') && !scope.pushdown.projectIds.includes(resource.projectId)) return false;
        if (resource.status && !scope.pushdown.statuses.includes(resource.status)) return false;
        if (resource.resourceId && resource.resourceType?.toLocaleLowerCase() === 'document') {
          const acl = prepareRead(`SELECT
              EXISTS (
                SELECT 1 FROM connector_items ci
                WHERE ci.tenant_id = ? AND ci.document_id = ? AND ci.permission_managed = 1
              ) AS managed,
              EXISTS (
                SELECT 1 FROM resource_acl ra
                WHERE ra.tenant_id = ? AND ra.resource_type = 'document' AND ra.resource_id = ?
                  AND ra.principal_id = ? AND ra.permission = 'read'
              ) AS allowed`)
            .get(resource.tenantId, resource.resourceId, resource.tenantId, resource.resourceId, scope.aclPrincipalId || scope.principalId) as {
              managed: number;
              allowed: number;
            };
          if (Boolean(acl.managed) && !Boolean(acl.allowed)) return false;
          if (!packageDocumentReadable(resource.tenantId, resource.resourceId, scope.aclPrincipalId || scope.principalId)) return false;
          if (!verifiedSourceReadable(scope, resource.resourceId, lineageDepth, forReview)) return false;
        }
        return true;
      } catch {
        return false;
      }
    });
  }

  static filterVisible<T extends {
    tenantId: string;
    collectionId?: string | null;
    projectId?: string | null;
    securityLabel: string;
    status?: string;
    resourceId?: string;
    resourceType?: string;
  }>(
    scope: EffectiveScope,
    resources: T[],
  ): T[] {
    return resources.filter((resource) => AuthorizationService.canRead(scope, resource));
  }

  static sqlPushdown(scope: EffectiveScope, alias = ''): { clause: string; params: unknown[] } {
    const p = alias ? `${alias}.` : '';
    if (scope.pushdown.collectionIds.length === 0) return { clause: '1 = 0', params: [] };
    const labels = Object.entries(labelRank)
      .filter(([, rank]) => rank <= labelRank[scope.pushdown.securityLabelMax])
      .map(([label]) => label);
    const collections = scope.pushdown.collectionIds;
    const projects = scope.pushdown.projectIds;
    const projectClause = projects.includes('*') ? '1 = 1'
      : `(${p}project_id IS NULL OR ${p}project_id = ''${projects.length ? ` OR ${p}project_id IN (${projects.map(() => '?').join(',')})` : ''})`;
    return {
      clause: `${p}tenant_id = ? AND ${p}collection_id IN (${collections.map(() => '?').join(',')}) AND ${p}security_label IN (${labels.map(() => '?').join(',')}) AND ${projectClause}`,
      params: [scope.tenantId, ...collections, ...labels, ...(projects.includes('*') ? [] : projects)],
    };
  }

  static documentPushdown(scope: EffectiveScope, alias = 'd', includeLineage = true): { clause: string; params: unknown[] } {
    const base = this.sqlPushdown(scope, alias);
    const lineage = includeLineage ? verifiedSourcePushdown(scope, alias) : {clause: '1=1', params: []};
    return {
      clause: `${base.clause} AND ${alias}.status IN (${scope.pushdown.statuses.map(() => '?').join(',')})
        AND (NOT EXISTS (SELECT 1 FROM connector_items ci WHERE ci.tenant_id = ${alias}.tenant_id AND ci.document_id = ${alias}.id AND ci.permission_managed = 1)
          OR EXISTS (SELECT 1 FROM resource_acl ra WHERE ra.tenant_id = ${alias}.tenant_id AND ra.resource_type = 'document'
            AND ra.resource_id = ${alias}.id AND ra.principal_id = ? AND ra.permission = 'read'))
        AND NOT EXISTS (SELECT 1 FROM package_document_access pa WHERE pa.tenant_id=${alias}.tenant_id AND pa.document_id=${alias}.id
          AND (pa.identity_realm != ? OR NOT EXISTS (SELECT 1 FROM json_each(pa.principals_json) WHERE value=?))) AND ${lineage.clause}`,
      params: [...base.params, ...scope.pushdown.statuses, scope.aclPrincipalId || scope.principalId, packageIdentityRealm(), scope.aclPrincipalId || scope.principalId, ...lineage.params],
    };
  }
}

export function indistinguishableNotFound(): { status: 404; body: Record<string, unknown> } {
  return {
    status: 404,
    body: {
      type: 'https://errors.paikp.local/resource-not-found',
      title: 'Resource not found',
      status: 404,
      code: 'RESOURCE_NOT_FOUND',
      detail: '요청한 리소스를 찾을 수 없습니다.',
    },
  };
}
