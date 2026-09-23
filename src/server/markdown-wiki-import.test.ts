import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { AuthorizationService } from './authz.js';
import { getDb } from './db.js';
import { seedIfEmpty } from './seed.js';
import { searchKnowledge } from './search.js';
import type { Principal } from '../shared/types.js';

const app = createApp();
const token = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
const curator: Principal = {
  tenantId: 'acme', principalId: `markdown_curator_${token}`, displayName: 'Markdown curator',
  roles: ['employee', 'knowledge-curator'], collectionIds: ['col_product'],
  projectIds: ['prj_atlas'], clearance: 'restricted', locale: 'ko-KR',
};
const headers = {
  'x-tenant-id': curator.tenantId, 'x-principal-id': curator.principalId,
  'x-principal-name': encodeURIComponent(curator.displayName), 'x-roles': curator.roles.join(','),
  'x-collections': curator.collectionIds.join(','), 'x-projects': curator.projectIds.join(','),
  'x-clearance': curator.clearance,
};

beforeAll(async () => { await seedIfEmpty(); });

describe('Markdown Wiki bulk import', () => {
  it('indexes each Markdown source and creates an evidence-linked Wiki draft without duplicating a retry', async () => {
    const marker = `markdownBulk${token}`;
    const prefix = `# Bulk Wiki ${token}\n\n${marker} gives operators a traceable recovery procedure.\n\n## Steps\n\n1. Confirm the service state.\n2. Record the recovery result.\n\n## Unicode boundary\n\n`;
    const markdown = `${prefix}${'x'.repeat(19999 - prefix.length)}😀tail`;
    const upload = () => request(app).post('/api/v1/page-management/import-markdown').set(headers)
      .field('collection_id', 'col_product').field('security_label', 'internal')
      .attach('files', Buffer.from(markdown), `bulk-${token}.md`);

    const first = await upload().expect(202);
    expect(first.body).toMatchObject({ total: 1, created: 1, duplicates: 0, failed: 0 });
    const pageId = String(first.body.results[0].page_id);
    const documentId = String(first.body.results[0].document_id);
    const page = getDb().prepare('SELECT * FROM materialized_pages WHERE tenant_id = ? AND id = ?')
      .get(curator.tenantId, pageId) as Record<string, string>;
    expect(page).toMatchObject({ title: `Bulk Wiki ${token}`, page_type: 'wiki', status: 'draft' });
    const evidenceIds = JSON.parse(page.evidence_ids_json) as string[];
    expect(evidenceIds.length).toBeGreaterThan(0);
    expect((JSON.parse(page.body_json) as { sections: string[] }).sections.join('')).toBe(markdown);
    expect(getDb().prepare('SELECT count(*) AS count FROM fragments WHERE tenant_id = ? AND document_id = ?')
      .get(curator.tenantId, documentId)?.count).toBeGreaterThan(0);

    const scope = AuthorizationService.resolveScope(curator);
    const search = searchKnowledge(marker, scope, { type: 'fragment', noCache: true });
    expect(search.results.some((result) => result.documentId === documentId && result.evidence?.documentId === documentId)).toBe(true);
    expect(searchKnowledge(marker, scope, { type: 'wiki', noCache: true }).results).toEqual([]);

    const retry = await upload().expect(202);
    expect(retry.body).toMatchObject({ total: 1, created: 0, duplicates: 1, failed: 0 });
    expect(retry.body.results[0].page_id).toBe(pageId);
    expect(getDb().prepare("SELECT count(*) AS count FROM materialized_pages WHERE tenant_id = ? AND title = ?")
      .get(curator.tenantId, `Bulk Wiki ${token}`)?.count).toBe(1);
  });

  it('refuses a collection outside the caller access scope', async () => {
    await request(app).post('/api/v1/page-management/import-markdown').set(headers)
      .field('collection_id', 'col_security').attach('files', Buffer.from('# Out of scope\n\nNo access.'), `outside-${token}.md`)
      .expect(403);
  });
});
