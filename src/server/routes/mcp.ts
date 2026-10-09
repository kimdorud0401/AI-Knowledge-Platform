import type { Express } from 'express';
import { config } from '../config.js';
import { context, featureFlagScope, problem } from '../http/context.js';
import { getDb } from '../db.js';
import { resolveToolInvocation } from '../mcp.js';
import { getWorkflowDefinition } from '../workflows.js';
import { appendAudit } from '../audit.js';
import { adapterRegistry } from '../adapters.js';
import { isEnabled, MCP_SYSTEM_HEALTH_FLAG } from '../flags.js';
import { sanitizeToolCallResult } from '../secrets.js';

type JsonRecord = Record<string, unknown>;

export function registerMcpRoutes(app: Express): void {
  // Stateless Streamable HTTP: JSON replies, no server-initiated SSE channel.
  app.use('/mcp', (req, res, next) => {
    const origin = req.header('origin');
    if (origin) {
      let valid = false;
      try {
        const url = new URL(origin);
        valid = ['http:', 'https:'].includes(url.protocol) && url.origin === origin && config.mcpAllowedOrigins.includes(origin);
      } catch { /* Malformed origins are rejected below. */ }
      if (!valid) { res.status(403).json({ error: 'MCP origin is not allowed.' }); return; }
    }
    const version = req.header('mcp-protocol-version');
    if (version && version !== '2025-11-25') {
      res.status(400).json({ error: 'Unsupported MCP protocol version. Use 2025-11-25.' }); return;
    }
    next();
  });
  app.get('/mcp', (_req, res) => { res.setHeader('Allow', 'POST'); res.status(405).end(); });
  app.delete('/mcp', (_req, res) => { res.setHeader('Allow', 'POST'); res.status(405).end(); });
  app.post('/mcp', async (req, res) => {
    const { principal, scope, correlationId } = context(res);
    const body = (req.body || {}) as JsonRecord;
    const validId = typeof body.id === 'string' || (typeof body.id === 'number' && Number.isFinite(body.id));
    if (Array.isArray(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string'
      || ('id' in body && !validId)
      || (body.params !== undefined && (!body.params || typeof body.params !== 'object' || Array.isArray(body.params)))) {
      res.status(400).json({ jsonrpc: '2.0', id: validId ? body.id : null, error: { code: -32600, message: 'Invalid Request' } }); return;
    }
    if (!('id' in body)) {
      // Notifications must never execute tool calls or receive JSON-RPC replies.
      if (!body.method.startsWith('notifications/')) { res.status(400).end(); return; }
      res.status(202).end(); return;
    }
    const params = body.params && typeof body.params === 'object' && !Array.isArray(body.params)
      ? body.params as JsonRecord
      : {};
    const requestedToolName = String(params.name || '');
    const requestedToolArguments = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
      ? params.arguments as JsonRecord : {};
    const requestedSessionId = requestedToolArguments.session_id == null ? null : String(requestedToolArguments.session_id);
    let resolvedInvocation: ReturnType<typeof resolveToolInvocation> = null;
    if (String(body.method || '') === 'tools/call') {
      try {
        resolvedInvocation = resolveToolInvocation(
          principal, requestedToolName, requestedToolArguments, requestedSessionId,
        );
      } catch {
        // The MCP runtime owns session/profile errors and returns them inside the
        // JSON-RPC envelope; app-level policy preflight must not change HTTP transport semantics.
      }
    }
    const governedToolName = resolvedInvocation?.coreToolName || requestedToolName;
    const governedToolArguments = resolvedInvocation?.arguments || requestedToolArguments;
    if (String(body.method || '') === 'tools/call' && governedToolName === 'workflow.start') {
      const toolArguments = governedToolArguments;
      let workflow: JsonRecord | null = null;
      try { workflow = getWorkflowDefinition(scope.tenantId, String(toolArguments.workflow_id || ''),
        { tenantId:scope.tenantId,principalId:scope.principalId,correlationId,principal }); }
      catch { /* The tool runtime returns inaccessible-resource errors in the JSON-RPC envelope. */ }
      if (workflow && String(workflow.workflow_type ?? workflow.type ?? '').toLocaleLowerCase() === 'deployment') {
        appendAudit({
          tenantId: scope.tenantId,
          principalId: scope.principalId,
          action: 'deployment.channel.denied',
          resourceType: 'workflow',
          resourceId: String(workflow.id),
          decision: 'deny',
          correlationId,
          details: { code: 'DEPLOYMENT_CHANNEL_REQUIRED', channel: 'mcp.workflow.start' },
        });
        const denied = problem(409, 'DEPLOYMENT_CHANNEL_REQUIRED', 'Deployment channel required',
          'Deployment workflows can only be executed through POST /api/v1/deployments.', correlationId);
        res.json({
          jsonrpc: '2.0',
          id: body.id ?? null,
          error: { code: -32009, message: String(denied.detail), data: denied },
        });
        return;
      }
    }
    const systemHealthEnabled = isEnabled(MCP_SYSTEM_HEALTH_FLAG, featureFlagScope(req, res));
    if (!systemHealthEnabled && String(body.method || '') === 'tools/call' && governedToolName === 'system.health') {
      appendAudit({
        tenantId: scope.tenantId,
        principalId: scope.principalId,
        action: 'feature_flag.enforce',
        resourceType: 'feature_flag',
        resourceId: MCP_SYSTEM_HEALTH_FLAG,
        decision: 'deny',
        correlationId,
        details: { flag: MCP_SYSTEM_HEALTH_FLAG, operation: 'mcp.tool.system.health' },
      });
      const disabled = problem(
        403, 'FEATURE_DISABLED', 'Feature disabled',
        'The system.health MCP tool is disabled for this environment and profile.', correlationId,
      );
      res.json({
        jsonrpc: '2.0',
        id: body.id ?? null,
        error: { code: -32001, message: String(disabled.detail), data: disabled },
      });
      return;
    }
    const response = await adapterRegistry.resolve('agentRuntime').handleMcp(body, principal, scope);
    if (!systemHealthEnabled && String(body.method || '') === 'tools/list') {
      const result = response.result;
      if (result && typeof result === 'object' && !Array.isArray(result)) {
        const tools = (result as JsonRecord).tools;
        if (Array.isArray(tools)) {
          const listSessionId = params.session_id == null ? null : String(params.session_id);
          (result as JsonRecord).tools = tools.filter((tool) => !tool || typeof tool !== 'object'
            || Array.isArray(tool) || resolveToolInvocation(
              principal, String((tool as JsonRecord).name || ''), {}, listSessionId,
            )?.coreToolName !== 'system.health');
        }
      }
    }
    const safeResponse = sanitizeToolCallResult(scope.tenantId, response);
    if (String(body.method || '') === 'tools/call') {
      const result = safeResponse.result && typeof safeResponse.result === 'object' && !Array.isArray(safeResponse.result)
        ? safeResponse.result as JsonRecord : {};
      const structured = result.structuredContent && typeof result.structuredContent === 'object'
        && !Array.isArray(result.structuredContent) ? result.structuredContent as JsonRecord : {};
      const invocationId = typeof structured.invocation_id === 'string' ? structured.invocation_id : '';
      if (invocationId) {
        getDb().prepare('UPDATE tool_calls SET result_json = ? WHERE tenant_id = ? AND id = ?')
          .run(JSON.stringify(structured), scope.tenantId, invocationId);
      }
    }
    res.json(safeResponse);
  });

}
