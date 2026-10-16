import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { config } from './config.js';
import { getDb } from './db.js';
import { assertOntologyState, validateOntologyPayload } from './ontology.js';
import { validateDocumentPack } from './document-packs.js';
import { seedReferenceWiki } from './reference-wiki-seed.js';
import { referenceCollectionId, referencePacks } from '../shared/reference-packs.js';
import { stableId } from './id.js';
import { detectSensitivityFindings } from './ingest.js';

const app = createApp();
const collections = referencePacks.map(pack => referenceCollectionId(pack.key));
const headers = { 'x-principal-id': 'reference-reviewer', 'x-clearance': 'public',
  'x-collections': collections.join(','), 'x-projects': '', 'x-roles': 'knowledge-curator' };
const marks = collections.map(() => '?').join(',');

describe('reference Wiki packs', () => {
  // The complete 685-document fixture is also built under coverage; throughput has a separate benchmark gate.
  beforeAll(async () => { await seedReferenceWiki(); }, 600000);

  it('ships 685 complete source-mapped pages and importable ontology definitions', () => {
    expect(referencePacks).toHaveLength(27);
    expect(referencePacks.reduce((sum, pack) => sum + pack.count, 0)).toBe(685);
    for (const pack of referencePacks) {
      const directory = path.join(config.rootDir, 'packs', pack.key);
      const manifest = validateDocumentPack(JSON.parse(fs.readFileSync(path.join(directory, 'document-pack.json'), 'utf8')));
      const ontology = JSON.parse(fs.readFileSync(path.join(directory, 'ontology-pack.json'), 'utf8'));
      expect(manifest.documents).toHaveLength(pack.count);
      expect(ontology.format).toBe('ontology-definition-pack@1');
      expect(ontology.collection_id).toBe(manifest.collection_id);
      expect(() => assertOntologyState(ontology.state)).not.toThrow();
      for (const doc of manifest.documents) {
        const source = fs.readFileSync(path.join(config.rootDir, 'docs/wiki', pack.key, `${doc.key}.md`), 'utf8');
        expect(doc.markdown?.trim().replaceAll('\r\n', '\n')).toBe(source.trim().replaceAll('\r\n', '\n'));
        expect(doc.markdown).toContain('## 핵심 설명');
        expect(doc.markdown).toContain('## 예시와 적용');
        expect(doc.markdown).toContain('## 적용 조건과 쟁점');
        expect(doc.markdown).toMatch(/\]\(https:\/\//);
        expect(doc.markdown).toMatch(/\]\(\.\/[a-z0-9-]+\.md\)/);
        expect(detectSensitivityFindings(doc.markdown || '').filter(item => item.category === 'secret'), doc.title).toEqual([]);
      }
    }
  });

  it('validates common context quantities without inventing events from examples', () => {
    const db = getDb();
    const pack = db.prepare('SELECT id,state_json FROM ontology_packs WHERE tenant_id=? AND collection_id=?')
      .get(config.defaultTenant, referenceCollectionId('everyday-context'))!;
    const state = JSON.parse(String(pack.state_json));
    expect(state.classes.map((item: { name: string }) => item.name)).toEqual(expect.arrayContaining([
      'TemporalInstant', 'TemporalInterval', 'GeographicPlace', 'MeasuredQuantity', 'MeasurementUnit',
    ]));
    const validate = (value: unknown) => validateOntologyPayload(config.defaultTenant,
      { entity: { type: 'MeasuredQuantity', name: '예시 수량', properties: { numeric_value: value } } }, String(pack.id));
    expect(validate(2).valid).toBe(true);
    expect(validate('2').valid).toBe(false);
    expect(state.relation_types).toContainEqual(expect.objectContaining({ name: 'USES_MEASUREMENT_UNIT',
      domain: ['MeasuredQuantity'], range: ['MeasurementUnit'] }));
    expect(db.prepare(`SELECT count(*) AS n FROM entities e JOIN evidence v ON v.id=e.evidence_id
      JOIN documents d ON d.id=v.document_id WHERE d.collection_id=? AND e.type IN
      ('Event','TemporalInstant','MeasuredQuantity')`).get(referenceCollectionId('everyday-context'))?.n).toBe(0);
  });

  it('ships attributed scholar coverage and resolves its ten foundation links with document evidence', () => {
    const catalog = JSON.parse(fs.readFileSync(path.join(config.rootDir, 'docs/wiki/scholarly-thinking/catalog.json'), 'utf8'));
    const scholars = catalog.entries.filter((entry: { scholar?: string }) => entry.scholar);
    expect(new Set(scholars.map((entry: { scholar: string }) => entry.scholar)).size).toBe(30);
    expect(new Set(scholars.map((entry: { field: string }) => entry.field)).size).toBe(10);
    expect(scholars.filter((entry: { scholar: string }) => entry.scholar === '리처드 파인만')).toHaveLength(8);
    const db = getDb();
    let links = 0;
    for (const entry of catalog.entries) {
      expect(entry.example).toMatch(/^편집자의 적용 예시\(가상\):/);
      for (const step of entry.readingPath || []) {
        const id = stableId('doc', `${config.defaultTenant}:scholarly-thinking:${entry.key}`);
        const target = stableId('doc', `${config.defaultTenant}:${step.pack}:${step.key}`);
        const page = db.prepare('SELECT body_json FROM materialized_pages WHERE tenant_id=? AND id=?')
          .get(config.defaultTenant, stableId('page', `${config.defaultTenant}:scholarly-thinking:${entry.key}`))!;
        expect(page.body_json).toContain(`pkp://wiki/${stableId('page', `${config.defaultTenant}:${step.pack}:${step.key}`)}`);
        expect(page.body_json).not.toMatch(/\]\(\.\.\//);
        const reference = db.prepare(`SELECT f.content FROM relations r
          JOIN evidence e ON e.id=r.evidence_id AND e.tenant_id=r.tenant_id
          JOIN fragments f ON f.id=e.fragment_id AND f.tenant_id=e.tenant_id
          JOIN entities t ON t.id=r.target_id AND t.tenant_id=r.tenant_id
          WHERE r.tenant_id=? AND e.document_id=? AND t.external_id=? AND r.type='REFERENCES' AND r.status='approved'`)
          .get(config.defaultTenant, id, target);
        expect(reference?.content).toContain(`pkp://document/${target}`);
        links++;
      }
    }
    expect(links).toBe(10);
  });

  it('installs searchable Wiki, source-backed graphs and ACL-scoped pack records', async () => {
    const db = getDb();
    for (const pack of referencePacks) {
      const collection = referenceCollectionId(pack.key);
      const pages = db.prepare(`SELECT p.id,p.body_json,p.evidence_ids_json FROM materialized_pages p
        WHERE p.tenant_id=? AND p.generator_version=? AND p.status='published'`)
        .all(config.defaultTenant, `${pack.key}-pack@1`);
      expect(pages).toHaveLength(pack.count);
      for (const page of pages) {
        expect(JSON.parse(String(page.evidence_ids_json)).length).toBeGreaterThan(0);
        expect(page.body_json).toContain('pkp://wiki/');
        expect(page.body_json).not.toMatch(/\]\(\.\//);
      }
      const ontology = db.prepare('SELECT state_json FROM ontology_packs WHERE tenant_id=? AND collection_id=?')
        .get(config.defaultTenant, collection)!;
      expect(JSON.parse(String(ontology.state_json)).classes).toContainEqual(expect.objectContaining({ name: pack.topic }));
      const edges = db.prepare(`SELECT n.name,e.quote,r.type FROM relations r
        JOIN entities n ON n.id=r.target_id AND n.tenant_id=r.tenant_id
        JOIN evidence e ON e.id=r.evidence_id AND e.tenant_id=r.tenant_id
        JOIN documents d ON d.id=e.document_id AND d.tenant_id=e.tenant_id
        WHERE d.tenant_id=? AND d.collection_id=? AND r.status='approved'
          AND r.type IN ('DISCUSSES_REFERENCE_CONCEPT','CITES_REFERENCE_SOURCE')`)
        .all(config.defaultTenant, collection);
      expect(edges.length).toBeGreaterThanOrEqual(pack.count * 2);
      expect(edges.every(edge => String(edge.quote).includes(String(edge.name)))).toBe(true);
      const manifest = JSON.parse(fs.readFileSync(path.join(config.rootDir, 'packs', pack.key, 'document-pack.json'), 'utf8'));
      const found = await request(app).get('/api/v1/search').set(headers)
        .query({ q: manifest.documents[0].title, type: 'fragment', collection }).expect(200);
      expect(found.body.results.some((result: { documentTitle?: string; title?: string }) =>
        `${result.documentTitle || ''} ${result.title || ''}`.includes(manifest.documents[0].title)), pack.key).toBe(true);
    }
    const packs = (await request(app).get('/api/v1/document-packs').set(headers).expect(200)).body.packs;
    expect(packs).toHaveLength(referencePacks.length);
    for (const pack of referencePacks) expect(packs.find((item: { collection_id: string }) =>
      item.collection_id === referenceCollectionId(pack.key))?.total, pack.key).toBe(pack.count);
    expect(packs.reduce((sum: number, pack: { total: number }) => sum + pack.total, 0)).toBe(685);
    await request(app).get(`/api/v1/document-packs/${packs[0].id}`)
      .set({ ...headers, 'x-collections': 'col_product' }).expect(404);
  });

  it('distinguishes research from application and grounds all 175 newer reading links', () => {
    const db = getDb();
    let pages = 0, links = 0;
    for (const pack of referencePacks.slice(21)) {
      const catalog = JSON.parse(fs.readFileSync(path.join(config.rootDir, 'docs/wiki', pack.key, 'catalog.json'), 'utf8'));
      for (const entry of catalog.entries) {
        expect(['foundation', 'recent-study', 'current-guidance', 'editorial-application']).toContain(entry.basis);
        expect(entry.example).toMatch(/^편집자의 적용 예시\(가상\):/);
        if (pack.key === 'youtube-production') expect(entry.readingPath).toHaveLength(2);
        if (pack.key === 'human-emotion' || pack.key === 'investment-strategy') {
          expect(entry.readingPath).toHaveLength(1);
          expect(entry.arguments.some((argument: string) => argument.startsWith('생각해 볼 질문:'))).toBe(true);
        }
        if (pack.key === 'investment-strategy') {
          for (const label of ['연구와 근거:', '분석 절차(편집자의 정리):', '확인할 지표·계산:', '실패 조건과 반증:']) {
            expect(entry.arguments.some((argument: string) => argument.startsWith(label)), entry.key).toBe(true);
          }
          expect(entry.caution).toContain('개인별 매수·매도·비중 권고가 아니다');
        }
        const page = db.prepare('SELECT body_json FROM materialized_pages WHERE tenant_id=? AND id=?')
          .get(config.defaultTenant, stableId('page', `${config.defaultTenant}:${pack.key}:${entry.key}`))!;
        expect(page.body_json).not.toMatch(/\]\(\.\.\//);
        for (const step of entry.readingPath || []) {
          const target = stableId('doc', `${config.defaultTenant}:${step.pack}:${step.key}`);
          expect(page.body_json).toContain(`pkp://wiki/${stableId('page', `${config.defaultTenant}:${step.pack}:${step.key}`)}`);
          const evidence = db.prepare(`SELECT f.content FROM relations r
            JOIN evidence e ON e.id=r.evidence_id AND e.tenant_id=r.tenant_id
            JOIN fragments f ON f.id=e.fragment_id AND f.tenant_id=e.tenant_id
            JOIN entities t ON t.id=r.target_id AND t.tenant_id=r.tenant_id
            WHERE r.tenant_id=? AND e.document_id=? AND t.external_id=? AND r.type='REFERENCES' AND r.status='approved'`)
            .get(config.defaultTenant, stableId('doc', `${config.defaultTenant}:${pack.key}:${entry.key}`), target);
          expect(evidence?.content).toContain(`pkp://document/${target}`);
          links++;
        }
        pages++;
      }
    }
    expect(pages).toBe(210); expect(links).toBe(175);
  });

  it('resolves cross-pack reading paths to existing pages and keeps collection access checks', async () => {
    const db = getDb();
    const guides = db.prepare("SELECT body_json FROM materialized_pages WHERE tenant_id=? AND generator_version='connected-reading-pack@1'")
      .all(config.defaultTenant);
    expect(guides).toHaveLength(10);
    for (const guide of guides) {
      expect(guide.body_json).toContain('## 추천 읽기 순서');
      expect(guide.body_json).toContain('필수 선수 관계나 인과 관계를 뜻하지 않는다');
      expect(guide.body_json).not.toMatch(/\]\(\.\.\//);
      for (const match of String(guide.body_json).matchAll(/pkp:\/\/wiki\/(page_[a-f0-9]+)/g)) {
        expect(db.prepare("SELECT status FROM materialized_pages WHERE tenant_id=? AND id=?").get(config.defaultTenant, match[1])?.status).toBe('published');
      }
    }
    const target = stableId('page', `${config.defaultTenant}:basic-mathematics:vectors`);
    const visible = await request(app).get('/api/v1/pages').query({ category_id: 'cat_basic_mathematics' }).set(headers).expect(200);
    expect(visible.body.pages.some((page: { id: string }) => page.id === target)).toBe(true);
    const hidden = await request(app).get('/api/v1/pages').query({ category_id: 'cat_basic_mathematics' })
      .set({ ...headers, 'x-collections': referenceCollectionId('connected-reading') }).expect(200);
    expect(hidden.body.pages).toEqual([]);
    const linkedDocument = db.prepare('SELECT id,current_version FROM documents WHERE tenant_id=? AND id=?')
      .get(config.defaultTenant, stableId('doc', `${config.defaultTenant}:connected-reading:ai-reading`))!;
    const fragments = db.prepare('SELECT content FROM fragments WHERE tenant_id=? AND document_id=?')
      .all(config.defaultTenant, linkedDocument.id);
    expect(fragments.map(row => row.content).join('\n')).toContain(`pkp://document/${stableId('doc', `${config.defaultTenant}:basic-mathematics:vectors`)}`);
    expect(db.prepare(`SELECT count(*) AS n FROM relations r JOIN evidence e ON e.id=r.evidence_id AND e.tenant_id=r.tenant_id
      JOIN documents d ON d.id=e.document_id AND d.tenant_id=e.tenant_id WHERE d.tenant_id=? AND d.collection_id=?
      AND r.type NOT IN ('REFERENCE_DOCUMENTED_BY','DISCUSSES_REFERENCE_CONCEPT','CITES_REFERENCE_SOURCE','HAS_SECTION','HAS_KEYWORD','REFERENCES')`)
      .get(config.defaultTenant, referenceCollectionId('connected-reading'))?.n).toBe(0);
    const crossEdges = db.prepare(`SELECT f.content,t.external_id FROM relations r
      JOIN evidence e ON e.id=r.evidence_id AND e.tenant_id=r.tenant_id
      JOIN fragments f ON f.id=e.fragment_id AND f.tenant_id=e.tenant_id
      JOIN documents d ON d.id=e.document_id AND d.tenant_id=e.tenant_id
      JOIN entities t ON t.id=r.target_id AND t.tenant_id=r.tenant_id
      JOIN documents target ON target.id=t.external_id AND target.tenant_id=t.tenant_id
      WHERE d.tenant_id=? AND d.collection_id=? AND target.collection_id<>d.collection_id
      AND r.type='REFERENCES' AND r.status='approved'`).all(config.defaultTenant, referenceCollectionId('connected-reading'));
    expect(crossEdges).toHaveLength(40);
    expect(crossEdges.every(edge => String(edge.content).includes(`pkp://document/${edge.external_id}`))).toBe(true);
  });

  // Rechecking 685 reference pages takes over a minute on slower hosts.
  it('does not duplicate versions, revisions or relations on repeated synchronization', async () => {
    const counts = () => getDb().prepare(`SELECT
      (SELECT count(*) FROM document_versions WHERE document_id IN
        (SELECT id FROM documents WHERE collection_id IN (${marks}))) AS versions,
      (SELECT count(*) FROM page_revisions WHERE page_id IN
        (SELECT id FROM materialized_pages WHERE generator_version LIKE '%-pack@1'
          AND category_id IN (${marks}))) AS revisions,
      (SELECT count(*) FROM relations r JOIN evidence e ON e.id=r.evidence_id
        JOIN documents d ON d.id=e.document_id WHERE d.collection_id IN (${marks})) AS relations`)
      .get(...collections, ...referencePacks.map(pack => `cat_${pack.key.replaceAll('-', '_')}`), ...collections);
    const before = counts();
    await seedReferenceWiki();
    expect(counts()).toEqual(before);
  }, 90000);

  it('preserves a user-edited Wiki and an explicitly deleted source on startup', async () => {
    const db = getDb();
    const entries = db.prepare('SELECT document_id,page_id FROM bundled_seed_entries WHERE tenant_id=? AND pack_key=? ORDER BY entry_key LIMIT 2')
      .all(config.defaultTenant, referencePacks[0].key);
    db.prepare('UPDATE materialized_pages SET title=? WHERE tenant_id=? AND id=?')
      .run('검수자가 수정한 제목', config.defaultTenant, entries[0].page_id);
    db.prepare("UPDATE documents SET status='deleted' WHERE tenant_id=? AND id=?")
      .run(config.defaultTenant, entries[1].document_id);
    await seedReferenceWiki();
    expect(db.prepare('SELECT title FROM materialized_pages WHERE id=?').get(entries[0].page_id)?.title).toBe('검수자가 수정한 제목');
    expect(db.prepare('SELECT status FROM documents WHERE id=?').get(entries[1].document_id)?.status).toBe('deleted');
  }, 90000);
});
