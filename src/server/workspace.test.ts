import fs from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { config } from './config.js';
import { getDb } from './db.js';
import { WorkspaceGuard, WorkspaceGuardError, type WorkspaceGuardErrorCode } from './workspace.js';

type JsonRecord = Record<string, unknown>;

const suiteId = crypto.randomUUID().replaceAll('-', '');
const testDataDir = path.join(config.dataDir, 'workspace-tests', suiteId);

afterAll(() => {
  const testRoot = path.resolve(config.dataDir, 'workspace-tests');
  const resolved = path.resolve(testDataDir);
  const relative = path.relative(testRoot, resolved);
  if (relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
    fs.rmSync(resolved, { recursive: true, force: true });
  }
});

function expectGuardError(action: () => unknown, code: WorkspaceGuardErrorCode): void {
  let thrown: unknown;
  try {
    action();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(WorkspaceGuardError);
  expect(thrown).toMatchObject({ status: 403, code });
}

describe('Workspace execution isolation', () => {
  it('WFL-008 confines allowed reads and writes to the execution workspace and audit-logs boundary violations', () => {
    const executionId = `exec_${crypto.randomUUID().replaceAll('-', '')}`;
    const correlationId = `trc_${crypto.randomUUID()}`;
    const guard = new WorkspaceGuard({
      executionId,
      tenantId: 'acme',
      principalId: `user_workspace_${crypto.randomUUID()}`,
      correlationId,
      allowedPaths: ['artifacts/**', 'reports/*.md', 'exact.txt'],
      dataDir: testDataDir,
    });

    expect(guard.rootDir).toBe(path.resolve(testDataDir, 'workspaces', 'acme', executionId));
    expect(guard.writeFile('artifacts/nested/result.txt', 'isolated result')).toBe(
      path.join(guard.rootDir, 'artifacts', 'nested', 'result.txt'),
    );
    guard.writeFile('reports/summary.md', '# Summary');
    guard.writeFile('exact.txt', 'exact match');
    expect(guard.readFile('artifacts/nested/result.txt')).toBe('isolated result');
    expect(fs.readFileSync(path.join(guard.rootDir, 'exact.txt'), 'utf8')).toBe('exact match');

    const outsideTarget = path.join(testDataDir, 'outside.txt');
    expectGuardError(() => guard.writeFile('../outside.txt', 'escape'), 'WORKSPACE_BOUNDARY_VIOLATION');
    expectGuardError(() => guard.writeFile(outsideTarget, 'absolute escape'), 'WORKSPACE_BOUNDARY_VIOLATION');
    expectGuardError(() => guard.writeFile('not-allowed.txt', 'policy escape'), 'WORKSPACE_BOUNDARY_VIOLATION');
    expectGuardError(() => guard.writeFile('reports/nested/summary.md', 'glob escape'), 'WORKSPACE_BOUNDARY_VIOLATION');
    expect(fs.existsSync(outsideTarget)).toBe(false);

    const outsideDirectory = path.join(testDataDir, 'symlink-target');
    fs.mkdirSync(outsideDirectory, { recursive: true });
    fs.writeFileSync(path.join(outsideDirectory, 'secret.txt'), 'outside workspace');
    const link = path.join(guard.rootDir, 'artifacts', 'outside-link');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(outsideDirectory, link, process.platform === 'win32' ? 'junction' : 'dir');
      symlinkCreated = true;
    } catch (error) {
      if (!['EPERM', 'EACCES'].includes(String((error as NodeJS.ErrnoException).code))) throw error;
    }
    if (symlinkCreated) {
      expectGuardError(() => guard.readFile('artifacts/outside-link/secret.txt'), 'WORKSPACE_BOUNDARY_VIOLATION');
    }

    const auditRows = getDb().prepare(`SELECT action, decision, details_json FROM audit_log
      WHERE tenant_id = ? AND resource_type = 'workspace' AND resource_id = ? AND correlation_id = ?
      ORDER BY seq`).all('acme', executionId, correlationId) as JsonRecord[];
    expect(auditRows.some((row) => row.action === 'workspace.write' && row.decision === 'allow')).toBe(true);
    expect(auditRows.some((row) => row.action === 'workspace.read' && row.decision === 'allow')).toBe(true);
    const denials = auditRows.filter((row) => row.action === 'workspace.boundary.denied' && row.decision === 'deny');
    expect(denials.length).toBeGreaterThanOrEqual(4);
    expect(denials.every((row) => JSON.parse(String(row.details_json)).code === 'WORKSPACE_BOUNDARY_VIOLATION')).toBe(true);
  });

  it('WFL-009 denies egress by default, allows only exact or leading-wildcard hosts, and audit-logs policy decisions', () => {
    const deniedExecutionId = `exec_${crypto.randomUUID().replaceAll('-', '')}`;
    const deniedCorrelationId = `trc_${crypto.randomUUID()}`;
    const denied = new WorkspaceGuard({
      executionId: deniedExecutionId,
      tenantId: 'acme',
      principalId: `user_egress_${crypto.randomUUID()}`,
      correlationId: deniedCorrelationId,
      allowedPaths: ['artifacts/**'],
      dataDir: testDataDir,
    });
    expect(denied.egressPolicy).toEqual({ mode: 'deny', allowlist: [] });
    expectGuardError(() => denied.checkEgress('https://api.example.com/v1'), 'EGRESS_DENIED');

    const allowedExecutionId = `exec_${crypto.randomUUID().replaceAll('-', '')}`;
    const allowedCorrelationId = `trc_${crypto.randomUUID()}`;
    const allowed = new WorkspaceGuard({
      executionId: allowedExecutionId,
      tenantId: 'acme',
      principalId: `user_egress_${crypto.randomUUID()}`,
      correlationId: allowedCorrelationId,
      allowedPaths: ['artifacts/**'],
      egressAllowlist: ['api.example.com', '*.trusted.example'],
      dataDir: testDataDir,
    });
    expect(allowed.checkEgress('https://api.example.com/v1')).toBe(true);
    expect(allowed.checkEgress('https://deep.service.trusted.example/resource')).toBe(true);
    expectGuardError(() => allowed.checkEgress('https://trusted.example/resource'), 'EGRESS_DENIED');
    expectGuardError(() => allowed.checkEgress('https://api.example.com.evil.test/resource'), 'EGRESS_DENIED');
    expectGuardError(() => allowed.checkEgress('file:///etc/passwd'), 'EGRESS_DENIED');

    const deniedAudit = getDb().prepare(`SELECT decision, details_json FROM audit_log
      WHERE tenant_id = ? AND resource_id = ? AND action = 'workspace.egress.denied' ORDER BY seq DESC LIMIT 1`)
      .get('acme', deniedExecutionId) as JsonRecord;
    expect(deniedAudit.decision).toBe('deny');
    expect(JSON.parse(String(deniedAudit.details_json))).toMatchObject({ code: 'EGRESS_DENIED', host: 'api.example.com' });

    const allowedAudits = getDb().prepare(`SELECT action, decision, details_json FROM audit_log
      WHERE tenant_id = ? AND resource_id = ? AND correlation_id = ? ORDER BY seq`)
      .all('acme', allowedExecutionId, allowedCorrelationId) as JsonRecord[];
    expect(allowedAudits.filter((row) => row.action === 'workspace.egress.allowed' && row.decision === 'allow')).toHaveLength(2);
    expect(allowedAudits.filter((row) => row.action === 'workspace.egress.denied' && row.decision === 'deny')).toHaveLength(3);
    expect(allowedAudits.filter((row) => row.action === 'workspace.egress.denied')
      .every((row) => JSON.parse(String(row.details_json)).code === 'EGRESS_DENIED')).toBe(true);
  });
});
