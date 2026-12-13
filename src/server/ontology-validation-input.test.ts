import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from './app.js';

const app = createApp();

async function validate(args: Record<string, unknown>) {
  const { body } = await request(app).post('/mcp').send({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'ontology.validate', arguments: args },
  }).expect(200);
  return body;
}

describe('ontology.validate', () => {
  it.each([{}, { payload: null }, { payload: [] }])('requires a payload object for %j', async (args) => {
    const response = await validate(args);
    expect(response.error?.data).toMatchObject({ code: 'INVALID_ARGUMENT', detail: expect.stringContaining('payload') });
  });

  it.each([
    {},
    { type: 'Missing' },
    { schema: {} },
    { entity: { type: 'Person', name: 'Kim' }, relation: null },
    { entity: { type: 'Person', name: 'Kim' }, statement: {} },
    { entity: { type: 'Person', name: 'Kim' }, schema: {} },
  ])('requires exactly one supported target in %j', async (payload) => {
    const response = await validate({ payload });
    expect(response.result.structuredContent.data).toMatchObject({
      valid: false,
      errors: [expect.stringMatching(/exactly one.*entity.*relation.*statement/i)],
    });
  });

  it.each([
    { entity: null },
    { relation: [] },
    { statement: false },
    { entity: '' },
    { relation: 0 },
  ])('rejects a non-object target in %j', async (payload) => {
    const response = await validate({ payload });
    expect(response.result.structuredContent.data).toMatchObject({
      valid: false,
      errors: [expect.stringMatching(/must be an object/i)],
    });
  });

  it.each([
    { entity: { type: 'Person', name: 'Kim' } },
    { relation: { type: 'OWNED_BY', source_id: 'prj_atlas', target_id: 'per_minseo' } },
    { statement: { predicate: 'status', object_text: 'active', source_run_id: 'run_1', artifact_ids: ['artifact_1'] } },
  ])('preserves the validation result for a single valid target in %j', async (payload) => {
    const response = await validate({ payload });
    expect(response.result.structuredContent).toMatchObject({ status: 'succeeded', data: { valid: true, errors: [] } });
  });

  it('advertises the three supported payload targets to MCP clients', async () => {
    const { body } = await request(app).post('/mcp').send({ jsonrpc: '2.0', id: 2, method: 'tools/list' }).expect(200);
    const tool = body.result.tools.find(({ name }: { name: string }) => name === 'ontology.validate');
    expect(tool.inputSchema.properties.payload.description).toMatch(/exactly one.*entity.*relation.*statement/i);
  });
});
