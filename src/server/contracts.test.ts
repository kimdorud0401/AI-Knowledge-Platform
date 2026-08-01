import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Ajv2020 } from 'ajv/dist/2020.js';
import SwaggerParser from '@apidevtools/swagger-parser';
import { config } from './config.js';
import { getDb } from './db.js';
import { validateContextPack } from './context-pack.js';

describe('v1.1 source-of-contract artifacts', () => {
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
