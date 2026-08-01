import fs from 'node:fs';
import path from 'node:path';
import { appendAudit } from './audit.js';
import { config } from './config.js';
import { sha256 } from './id.js';

export interface WorkspaceGuardOptions {
  executionId: string;
  tenantId: string;
  principalId: string;
  correlationId: string;
  allowedPaths: string[];
  egressAllowlist?: string[];
  egressPolicy?: {
    mode?: 'deny' | 'allowlist';
    allowlist?: string[];
    allowedDestinations?: string[];
  };
  dataDir?: string;
}

export interface WorkspaceEgressPolicy {
  mode: 'deny' | 'allowlist';
  allowlist: string[];
}

export type WorkspaceGuardErrorCode = 'WORKSPACE_BOUNDARY_VIOLATION' | 'EGRESS_DENIED';

export class WorkspaceGuardError extends Error {
  readonly status = 403;

  constructor(public readonly code: WorkspaceGuardErrorCode, message: string) {
    super(message);
    this.name = 'WorkspaceGuardError';
  }
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function toPolicyPath(value: string): string {
  return value.split(path.sep).join('/');
}

function normalizePattern(value: string): string | null {
  let pattern = value.trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+/g, '/');
  if (!pattern || pattern.startsWith('/') || pattern === '..' || pattern.startsWith('../')) return null;
  while (pattern.endsWith('/') && pattern.length > 1) pattern = pattern.slice(0, -1);
  return pattern;
}

function globExpression(pattern: string): RegExp {
  let expression = '^';
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index];
    if (character === '*' && pattern[index + 1] === '*') {
      index += 1;
      if (pattern[index + 1] === '/') {
        index += 1;
        expression += '(?:.*/)?';
      } else {
        expression += '.*';
      }
    } else if (character === '*') {
      expression += '[^/]*';
    } else {
      expression += character.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
    }
  }
  expression += '$';
  return new RegExp(expression, process.platform === 'win32' ? 'i' : undefined);
}

function hasDirectoryEntry(target: string): boolean {
  try {
    fs.lstatSync(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function safeSegment(value: string): boolean {
  return Boolean(value) && value !== '.' && value !== '..' && !value.includes('\0')
    && !value.includes('/') && !value.includes('\\') && !path.isAbsolute(value);
}

function normalizedHost(value: string): string {
  return value.trim().toLocaleLowerCase().replace(/\.$/, '');
}

export class WorkspaceGuard {
  readonly rootDir: string;
  readonly workspaceRoot: string;
  readonly egressPolicy: WorkspaceEgressPolicy;

  private readonly executionId: string;
  private readonly tenantId: string;
  private readonly principalId: string;
  private readonly correlationId: string;
  private readonly allowedPaths: string[];
  private readonly allowedPathMatchers: RegExp[];
  private readonly egressAllowlist: string[];
  private readonly realRootDir: string;

  constructor(options: WorkspaceGuardOptions) {
    this.executionId = options.executionId;
    this.tenantId = options.tenantId;
    this.principalId = options.principalId;
    this.correlationId = options.correlationId;
    this.allowedPaths = [...options.allowedPaths];
    this.allowedPathMatchers = options.allowedPaths
      .map(normalizePattern)
      .filter((pattern): pattern is string => pattern !== null)
      .map(globExpression);
    const requestedAllowlist = options.egressAllowlist
      || options.egressPolicy?.allowlist
      || options.egressPolicy?.allowedDestinations
      || [];
    const policyMode = options.egressPolicy?.mode
      || (requestedAllowlist.length ? 'allowlist' : 'deny');
    this.egressAllowlist = policyMode === 'allowlist' ? requestedAllowlist.map(normalizedHost).filter(Boolean) : [];
    this.egressPolicy = { mode: this.egressAllowlist.length ? 'allowlist' : 'deny', allowlist: [...this.egressAllowlist] };

    const dataRoot = path.resolve(options.dataDir || config.dataDir);
    const workspaceBase = path.join(dataRoot, 'workspaces');
    this.rootDir = path.resolve(workspaceBase, options.tenantId, options.executionId);
    this.workspaceRoot = this.rootDir;
    if (!safeSegment(options.tenantId) || !safeSegment(options.executionId) || !isWithin(workspaceBase, this.rootDir)) {
      this.realRootDir = this.rootDir;
      this.denyBoundary(this.rootDir, 'Workspace tenant and execution identifiers must be safe path segments.');
    }

    fs.mkdirSync(dataRoot, { recursive: true });
    const realDataRoot = fs.realpathSync(dataRoot);
    fs.mkdirSync(workspaceBase, { recursive: true });
    const realWorkspaceBase = fs.realpathSync(workspaceBase);
    if (!isWithin(realDataRoot, realWorkspaceBase)) {
      this.realRootDir = this.rootDir;
      this.denyBoundary(workspaceBase, 'The workspace directory resolves outside the configured data directory.');
    }
    const tenantDir = path.join(workspaceBase, options.tenantId);
    fs.mkdirSync(tenantDir, { recursive: true });
    const realTenantDir = fs.realpathSync(tenantDir);
    const expectedTenantDir = path.join(realWorkspaceBase, options.tenantId);
    if (!isWithin(realWorkspaceBase, realTenantDir) || path.relative(expectedTenantDir, realTenantDir) !== '') {
      this.realRootDir = realTenantDir;
      this.denyBoundary(tenantDir, 'The workspace tenant directory resolves outside the workspace data directory.');
    }

    if (hasDirectoryEntry(this.rootDir)) {
      let existingRoot: string;
      try {
        existingRoot = fs.realpathSync(this.rootDir);
      } catch {
        this.realRootDir = this.rootDir;
        this.denyBoundary(this.rootDir, 'The workspace root is an invalid symbolic link.');
      }
      const expectedRoot = path.join(realTenantDir, options.executionId);
      if (!isWithin(realTenantDir, existingRoot) || path.relative(expectedRoot, existingRoot) !== '') {
        this.realRootDir = existingRoot;
        this.denyBoundary(this.rootDir, 'The workspace root resolves outside its isolated execution directory.');
      }
    } else {
      fs.mkdirSync(this.rootDir, { recursive: true });
    }

    this.realRootDir = fs.realpathSync(this.rootDir);
    if (!isWithin(realWorkspaceBase, this.realRootDir)) {
      this.denyBoundary(this.rootDir, 'The workspace root resolves outside the workspace data directory.');
    }
  }

  resolvePath(target: string): string {
    if (typeof target !== 'string' || target.includes('\0')) {
      this.denyBoundary(String(target), 'Workspace paths must be valid strings.');
    }
    const absoluteTarget = path.isAbsolute(target) ? path.resolve(target) : path.resolve(this.rootDir, target);
    if (!isWithin(this.rootDir, absoluteTarget)) {
      this.denyBoundary(target, 'The requested path resolves outside the workspace root.');
    }

    const logicalPath = toPolicyPath(path.relative(this.rootDir, absoluteTarget));
    if (!this.pathAllowed(logicalPath)) {
      this.denyBoundary(target, 'The requested path is not included in the workspace allowed-paths policy.');
    }

    let existingAncestor = absoluteTarget;
    const missingSegments: string[] = [];
    while (!hasDirectoryEntry(existingAncestor)) {
      const parent = path.dirname(existingAncestor);
      if (parent === existingAncestor || !isWithin(this.rootDir, parent)) {
        this.denyBoundary(target, 'The requested path has no safe ancestor inside the workspace root.');
      }
      missingSegments.unshift(path.basename(existingAncestor));
      existingAncestor = parent;
    }

    let realAncestor: string;
    try {
      realAncestor = fs.realpathSync(existingAncestor);
    } catch {
      this.denyBoundary(target, 'The requested path traverses an invalid symbolic link.');
    }
    const effectiveTarget = path.resolve(realAncestor, ...missingSegments);
    if (!isWithin(this.realRootDir, effectiveTarget)) {
      this.denyBoundary(target, 'The requested path escapes the workspace through a symbolic link.');
    }
    const effectivePolicyPath = toPolicyPath(path.relative(this.realRootDir, effectiveTarget));
    if (!this.pathAllowed(effectivePolicyPath)) {
      this.denyBoundary(target, 'The requested path escapes the allowed-paths policy through a symbolic link.');
    }
    return absoluteTarget;
  }

  readFile(target: string, encoding: BufferEncoding = 'utf8'): string {
    const resolved = this.resolvePath(target);
    const content = fs.readFileSync(resolved, encoding);
    this.audit('workspace.read', 'allow', {
      path: toPolicyPath(path.relative(this.rootDir, resolved)),
      content_hash: sha256(content),
    });
    return content;
  }

  writeFile(target: string, content: string | Buffer, encoding: BufferEncoding = 'utf8'): string {
    let resolved = this.resolvePath(target);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    resolved = this.resolvePath(target);
    if (typeof content === 'string') fs.writeFileSync(resolved, content, encoding);
    else fs.writeFileSync(resolved, content);
    this.audit('workspace.write', 'allow', {
      path: toPolicyPath(path.relative(this.rootDir, resolved)),
      content_hash: sha256(content),
    });
    return resolved;
  }

  checkEgress(value: string): true {
    let destination: URL;
    try {
      destination = new URL(value);
    } catch {
      this.denyEgress(value, null, 'The outbound destination is not a valid URL.');
    }
    const host = normalizedHost(destination.hostname);
    const protocolAllowed = destination.protocol === 'https:' || destination.protocol === 'http:';
    const hostAllowed = this.egressAllowlist.some((pattern) => this.hostMatches(host, pattern));
    if (!protocolAllowed || !host || !hostAllowed) {
      this.denyEgress(value, host || null, 'The outbound destination is not included in the workspace egress allowlist.');
    }
    this.audit('workspace.egress.allowed', 'allow', { url: value, host, protocol: destination.protocol });
    return true;
  }

  private pathAllowed(policyPath: string): boolean {
    return this.allowedPathMatchers.some((matcher) => matcher.test(policyPath));
  }

  private hostMatches(host: string, pattern: string): boolean {
    if (pattern.startsWith('*.') && pattern.length > 2) {
      const suffix = pattern.slice(2);
      return host.length > suffix.length && host.endsWith(`.${suffix}`);
    }
    return host === pattern;
  }

  private audit(action: string, decision: 'allow' | 'deny', details: Record<string, unknown>): void {
    appendAudit({
      tenantId: this.tenantId,
      principalId: this.principalId,
      action,
      resourceType: 'workspace',
      resourceId: this.executionId,
      decision,
      correlationId: this.correlationId,
      details,
    });
  }

  private denyBoundary(target: string, message: string): never {
    this.audit('workspace.boundary.denied', 'deny', {
      code: 'WORKSPACE_BOUNDARY_VIOLATION',
      target,
      allowed_paths: this.allowedPaths,
    });
    throw new WorkspaceGuardError('WORKSPACE_BOUNDARY_VIOLATION', message);
  }

  private denyEgress(url: string, host: string | null, message: string): never {
    this.audit('workspace.egress.denied', 'deny', {
      code: 'EGRESS_DENIED',
      url,
      host,
      allowlist: this.egressAllowlist,
    });
    throw new WorkspaceGuardError('EGRESS_DENIED', message);
  }
}
