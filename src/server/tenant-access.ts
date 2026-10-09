import { prepareRead } from './db.js';

// Legacy installations may have data predating the tenant registry. An explicit
// deletion is authoritative for every authentication and background execution.
export function assertTenantActive(tenantId: string): void {
  const row = prepareRead('SELECT status FROM tenants WHERE id = ?').get(tenantId) as { status: string } | undefined;
  if (row && row.status !== 'active') throw new Error('TENANT_INACTIVE');
}
