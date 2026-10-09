import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Ajv2020 } from 'ajv/dist/2020.js';
import SwaggerParser from '@apidevtools/swagger-parser';
import { config } from './config.js';
import { getDb } from './db.js';
import { validateContextPack } from './context-pack.js';
import { createApp } from './app.js';
import { validateWorkflowDefinition } from './workflows.js';

describe('v1.1 source-of-contract artifacts', () => {
  it('documents every registered API route including aliases and local authentication', () => {
    const spec = JSON.parse(fs.readFileSync(config.openApiPath, 'utf8'));
    const stack = (createApp().router as unknown as { stack: Array<{ route?: { path: string | string[]; methods: Record<string, boolean> } }> }).stack;
    const actual = new Set<string>();
    for (const layer of stack) {
      if (!layer.route) continue;
      for (const path of [layer.route.path].flat()) {
        if (!/^\/(api\/v1\/|auth\/|\.well-known\/|mcp$|healthz$)/.test(path)) continue;
        const key = path.replace(/:([A-Za-z_][\w]*)/g, '{$1}');
        for (const method of Object.keys(layer.route.methods)) actual.add(`${method} ${key}`);
      }
    }
    const documented = new Set<string>();
    for (const [path, item] of Object.entries(spec.paths) as Array<[string, any]>) {
      const prefix = item.servers?.[0]?.url === '/' ? '' : '/api/v1';
      for (const method of ['get', 'post', 'put', 'patch', 'delete']) if (item[method]) documented.add(`${method} ${prefix}${path}`);
    }
    expect([...actual].filter((key) => !documented.has(key))).toEqual([]);
    expect([...documented].filter((key) => !actual.has(key))).toEqual([]);
    expect(spec.components.securitySchemes.localSession.name).toBe('paikp_session');
  });
  it('keeps the requirement baseline complete and uniquely identified', () => {
    const catalog = JSON.parse(fs.readFileSync('spec/v1.1/requirements_catalog.json', 'utf8')) as { count: number; requirements: Array<{ id: string; milestone?: string }> };
    expect(catalog.count).toBe(182);
    expect(new Set(catalog.requirements.map((item) => item.id)).size).toBe(182);
    expect(catalog.requirements.filter((item) => item.milestone === 'M1')).toHaveLength(41);
    expect(catalog.requirements.filter((item) => item.milestone === 'M2')).toHaveLength(43);
    expect(catalog.requirements.filter((item) => item.milestone === 'M3')).toHaveLength(24);
  });

  it('publishes all 84 uniquely named MCP tools with structured schemas', () => {
    const catalog = JSON.parse(fs.readFileSync(config.toolCatalogPath, 'utf8')) as { tool_count: number; tools: Array<{ name: string; inputSchema: object; outputSchema: object }> };
    expect(catalog.tool_count).toBe(84);
    expect(new Set(catalog.tools.map((tool) => tool.name)).size).toBe(84);
    expect(catalog.tools.every((tool) => tool.inputSchema && tool.outputSchema)).toBe(true);
  });

  it('validates the seeded Workflow against the constrained DSL schema', () => {
    const schema = JSON.parse(fs.readFileSync(config.workflowSchemaPath, 'utf8'));
    const validate = new Ajv2020({ strict: false, validateFormats: false }).compile(schema);
    const row = getDb().prepare('SELECT definition_json FROM workflows WHERE id = ?').get('wf_corrective_action') as { definition_json: string };
    const workflow = JSON.parse(row.definition_json);
    expect(validate(workflow), JSON.stringify(validate.errors)).toBe(true);
  });

  it('keeps the documented Workflow examples valid against the DSL and executable definition checks', () => {
    const schema = JSON.parse(fs.readFileSync(config.workflowSchemaPath, 'utf8'));
    const validate = new Ajv2020({ strict: false, validateFormats: false }).compile(schema);
    const guide = fs.readFileSync('docs/AGENT_INTEGRATION.md', 'utf8');
    const examples = [...guide.matchAll(/```json\r?\n([\s\S]*?)\r?\n```/gu)].map((match) => JSON.parse(match[1]))
      .filter((value) => value.workflow_id && value.steps);
    expect(examples.length).toBeGreaterThanOrEqual(2);
    for (const example of examples) {
      expect(validate(example), JSON.stringify(validate.errors)).toBe(true);
      expect(validateWorkflowDefinition(example)).toEqual({ valid: true, errors: [] });
    }
    const repeated = structuredClone(examples.find(example => example.steps.some((step: Record<string, unknown>) => step.type === 'map')));
    expect(repeated).toBeTruthy();
    const map = repeated.steps.find((step: Record<string, unknown>) => step.type === 'map');
    map.items = ['첫 항목', '둘째 항목'];
    expect(validate(repeated), JSON.stringify(validate.errors)).toBe(true);
    expect(validateWorkflowDefinition(repeated).valid).toBe(true);
    map.items = Array(1025).fill('항목');
    expect(validate(repeated)).toBe(false);
    expect(validateWorkflowDefinition(repeated).valid).toBe(false);
    const retried = structuredClone(examples.find(example => example.steps.some((step: Record<string, unknown>) => step.retry)));
    expect(retried).toBeTruthy();
    const agent = retried.steps.find((step: Record<string, unknown>) => step.retry);
    for (const retry of [{ max_attempts: 10, backoff_seconds: 86400 }, { max_attempts: 2, retryable_errors: ['AGENT_REPORTED_FAILURE'] }, { max_attempts: 2, retryable_errors: [] }]) {
      agent.retry = retry; expect(validate(retried), JSON.stringify(validate.errors)).toBe(true); expect(validateWorkflowDefinition(retried).valid).toBe(true);
    }
    for (const retry of [{ max_attempts: 11 }, { backoff_seconds: 86401 }, { retryable_errors: ['TASK_CANCELLED'] }]) {
      agent.retry = retry; expect(validate(retried)).toBe(false); expect(validateWorkflowDefinition(retried).valid).toBe(false);
    }
    agent.retry = { max_attempts: 2 }; agent.mode = 'external_action'; agent.executor_id = 'executor'; agent.executor_revision = 'revision';
    expect(validate(retried)).toBe(false); expect(validateWorkflowDefinition(retried).valid).toBe(false);
  });

  it('rejects a Context Pack without the ACL binding contract', () => {
    const invalid = { schema_version: '1.1.0' };
    const result = validateContextPack(invalid);
    expect(result.valid).toBe(false);
    expect(result.errors.some((error) => error.includes('acl_fingerprint'))).toBe(true);
  });

  it('publishes a valid OpenAPI 3.1.1 contract with unique operation IDs', async () => {
    const document = await SwaggerParser.validate(config.openApiPath) as unknown as { openapi: string; paths: Record<string, Record<string, { operationId?: string }>> };
    expect(document.openapi).toBe('3.1.1');
    const operationIds = Object.values(document.paths).flatMap((pathItem) => Object.values(pathItem).map((operation) => operation.operationId).filter(Boolean));
    expect(operationIds.length).toBeGreaterThan(10);
    expect(new Set(operationIds).size).toBe(operationIds.length);
  });
});
