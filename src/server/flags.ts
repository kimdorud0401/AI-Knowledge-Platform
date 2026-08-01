import { getDb } from './db.js';
import { sha256 } from './id.js';

export const SEARCH_DIAGNOSTICS_FLAG = 'search.diagnostics';
export const MCP_SYSTEM_HEALTH_FLAG = 'mcp.tool.system.health';

export interface FlagScope {
  tenantId: string;
  environment?: string;
  profile?: string;
  principalId?: string;
}

interface FeatureFlagRow {
  enabled: number;
  percentage: number | null;
}

/**
 * Resolves a tenant flag from the most-specific environment/profile scope.
 * Missing flags remain enabled so introducing the registry is backwards-compatible.
 */
export function isEnabled(flag: string, scope: FlagScope): boolean {
  const environment = scope.environment || '*';
  const profile = scope.profile || '*';
  const row = getDb().prepare(`SELECT enabled, percentage
    FROM feature_flags
    WHERE tenant_id = ? AND name = ?
      AND environment IN (?, '*') AND profile IN (?, '*')
    ORDER BY CASE
      WHEN environment = ? AND profile = ? THEN 0
      WHEN environment = ? AND profile = '*' THEN 1
      WHEN environment = '*' AND profile = ? THEN 2
      ELSE 3
    END
    LIMIT 1`)
    .get(scope.tenantId, flag, environment, profile, environment, profile, environment, profile) as FeatureFlagRow | undefined;

  if (!row) return true;
  if (!Boolean(row.enabled)) return false;
  if (row.percentage == null) return true;

  const percentage = Number(row.percentage);
  if (percentage <= 0) return false;
  if (percentage >= 100) return true;

  const rolloutSubject = scope.principalId || `${scope.tenantId}:${environment}:${profile}`;
  const bucket = Number.parseInt(sha256(`${flag}:${rolloutSubject}`).slice(0, 8), 16) % 100;
  return bucket < percentage;
}
