import { createHash } from 'node:crypto';
import type { Request } from 'express';
import type { EffectiveScope, Principal, SecurityLabel } from '../shared/types.js';
import { getDb } from './db.js';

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
    collectionIds: listHeader(req, 'x-collections', ['col_policies', 'col_projects', 'col_product']),
    projectIds: listHeader(req, 'x-projects', ['prj_atlas', 'prj_portable']),
    clearance: safeClearance,
    locale: req.header('x-locale') || 'ko-KR',
  };
}

export class AuthorizationService {
  static resolveScope(principal: Principal): EffectiveScope {
    const collections = principal.collectionIds.includes('*') && principal.roles.includes('admin')
      ? (getDb().prepare('SELECT id FROM collections WHERE tenant_id = ? ORDER BY id').all(principal.tenantId) as Array<{ id: string }>).map((row) => row.id)
      : principal.collectionIds.filter((id) => id !== '*');
    const normalized = {
      tenantId: principal.tenantId,
      principalId: principal.principalId,
      roles: [...principal.roles].sort(),
      collections: [...collections].sort(),
      projects: [...principal.projectIds].sort(),
      clearance: principal.clearance,
      policyVersions: ['knowledge-access@1.1.0', 'existence-leak@1.0.0'],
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
  ): boolean {
    try {
      if (resource.tenantId !== scope.tenantId) return false;
      const label = resource.securityLabel as SecurityLabel;
      if (!(label in labelRank) || labelRank[label] > labelRank[scope.pushdown.securityLabelMax]) return false;
      if (resource.collectionId && !scope.pushdown.collectionIds.includes(resource.collectionId)) return false;
      if (resource.projectId && scope.pushdown.projectIds.length > 0 && !scope.pushdown.projectIds.includes(resource.projectId)) return false;
      if (resource.status && !scope.pushdown.statuses.includes(resource.status)) return false;
      if (resource.resourceId && resource.resourceType?.toLocaleLowerCase() === 'document') {
        const acl = getDb().prepare(`SELECT
            EXISTS (
              SELECT 1 FROM connector_items ci
              WHERE ci.tenant_id = ? AND ci.document_id = ? AND ci.permission_managed = 1
            ) AS managed,
            EXISTS (
              SELECT 1 FROM resource_acl ra
              WHERE ra.tenant_id = ? AND ra.resource_type = 'document' AND ra.resource_id = ?
                AND ra.principal_id = ? AND ra.permission = 'read'
            ) AS allowed`)
          .get(resource.tenantId, resource.resourceId, resource.tenantId, resource.resourceId, scope.principalId) as {
            managed: number;
            allowed: number;
          };
        if (Boolean(acl.managed) && !Boolean(acl.allowed)) return false;
      }
      return true;
    } catch {
      return false;
    }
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
    return {
      clause: `${p}tenant_id = ? AND ${p}collection_id IN (${collections.map(() => '?').join(',')}) AND ${p}security_label IN (${labels.map(() => '?').join(',')})`,
      params: [scope.tenantId, ...collections, ...labels],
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
