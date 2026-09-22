import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { seedIfEmpty } from './seed.js';

const app = createApp();
const employee = {
  'x-principal-id': 'user_search_filter_test',
  'x-clearance': 'confidential',
  'x-collections': 'col_policies,col_projects,col_product',
  'x-projects': 'prj_atlas,prj_portable',
  'x-roles': 'employee',
};

beforeAll(async () => { await seedIfEmpty(); });

describe('search filters across retrieval routes', () => {
  it.each(['fragment', 'project', 'wiki', 'faq', 'person'])('keeps %s results and counts consistent, including alias matches', async (type) => {
    const response = await request(app).get('/api/v1/search').set(employee)
      .query({ q: 'Atlas', type, limit: 100 }).expect(200);
    expect(response.body.results.every((item: { type: string }) => item.type === type)).toBe(true);
    expect(response.body.total).toBeGreaterThanOrEqual(response.body.results.length);
    if (['fragment', 'project', 'wiki'].includes(type)) expect(response.body.total).toBeGreaterThan(0);
    if (type === 'faq') expect(response.body.total).toBe(0);
  });

  it('keeps entity subtypes while excluding fragments and pages', async () => {
    const response = await request(app).get('/api/v1/search').set(employee).query({ q: 'Atlas', type: 'entity' }).expect(200);
    expect(response.body.total).toBeGreaterThan(0);
    expect(response.body.results.every((item: { type: string }) => ['entity', 'person', 'project', 'process'].includes(item.type))).toBe(true);
  });

  it('paginates the filtered set without skipped or repeated matches', async () => {
    const all = await request(app).get('/api/v1/search').set(employee).query({ q: 'Atlas', type: 'fragment', limit: 100 }).expect(200);
    const ids: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await request(app).get('/api/v1/search').set(employee)
        .query({ q: 'Atlas', type: 'fragment', limit: 2, ...(cursor ? { cursor } : {}) }).expect(200);
      expect(page.body.total).toBe(all.body.total);
      ids.push(...page.body.results.map((item: { id: string }) => item.id));
      cursor = page.body.cursor;
      expect(ids.length).toBeLessThanOrEqual(all.body.total);
    } while (cursor);
    expect(ids).toHaveLength(all.body.total);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.slice(0, all.body.results.length)).toEqual(all.body.results.map((item: { id: string }) => item.id));
  });

  it('does not reuse a cached plan from another requested locale', async () => {
    for (const locale of ['ko-KR', 'en-US', 'en-US']) {
      const response = await request(app).get('/api/v1/search').set(employee).query({ q: 'Atlas', locale }).expect(200);
      expect(response.body.plan.locale).toBe(locale);
    }
  });
});
