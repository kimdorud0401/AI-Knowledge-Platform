import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import JSZip from 'jszip';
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

function makeTextPdf(text: string): Buffer {
  const escaped = text.replaceAll('\\', '\\\\').replaceAll('(', '\\(').replaceAll(')', '\\)');
  const stream = `BT\n/F1 12 Tf\n72 720 Td\n(${escaped}) Tj\nET\n`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`,
  ];
  let body = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((object, index) => { offsets.push(Buffer.byteLength(body)); body += `${index + 1} 0 obj\n${object}\nendobj\n`; });
  const xrefOffset = Buffer.byteLength(body);
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  body += offsets.slice(1).map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(body, 'ascii');
}

async function officeFixtures(markers: { docx: string; pptx: string; xlsx: string }) {
  const docx = new JSZip();
  docx.file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  docx.folder('_rels')?.file('.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  docx.folder('word')?.file('document.xml', `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${markers.docx}</w:t></w:r></w:p><w:sectPr/></w:body></w:document>`);

  const pptx = new JSZip();
  pptx.folder('ppt/slides')?.file('slide1.xml', `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><a:p><a:r><a:t>${markers.pptx}</a:t></a:r></a:p></p:spTree></p:cSld></p:sld>`);

  const xlsx = new JSZip();
  xlsx.file('xl/workbook.xml', '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>');
  xlsx.file('xl/_rels/workbook.xml.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>');
  xlsx.file('xl/worksheets/sheet1.xml', `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${markers.xlsx}</t></is></c></row></sheetData></worksheet>`);

  return {
    docx: await docx.generateAsync({ type: 'nodebuffer' }),
    pptx: await pptx.generateAsync({ type: 'nodebuffer' }),
    xlsx: await xlsx.generateAsync({ type: 'nodebuffer' }),
  };
}

describe('Document Wiki bulk import', () => {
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

  it('extracts PDF, Word, PowerPoint, and Excel text into searchable evidence-linked Wiki drafts', async () => {
    const markers = {
      pdf: `pdfBulk${token}`,
      docx: `wordBulk${token}`,
      pptx: `slidesBulk${token}`,
      xlsx: `sheetBulk${token}`,
    };
    const fixtures = await officeFixtures(markers);
    const response = await request(app).post('/api/v1/page-management/import-documents').set(headers)
      .field('collection_id', 'col_product').field('security_label', 'internal')
      .attach('files', makeTextPdf(markers.pdf), { filename: `guide-${token}.pdf`, contentType: 'application/pdf' })
      .attach('files', fixtures.docx, { filename: `guide-${token}.docx`, contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' })
      .attach('files', fixtures.pptx, { filename: `brief-${token}.pptx`, contentType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' })
      .attach('files', fixtures.xlsx, { filename: `metrics-${token}.xlsx`, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
      .expect(202);

    expect(response.body).toMatchObject({ total: 4, created: 4, duplicates: 0, failed: 0 });
    const scope = AuthorizationService.resolveScope(curator);
    const filenames = {
      pdf: `guide-${token}.pdf`, docx: `guide-${token}.docx`,
      pptx: `brief-${token}.pptx`, xlsx: `metrics-${token}.xlsx`,
    };
    for (const [extension, marker] of Object.entries(markers)) {
      const result = response.body.results.find((item: { filename: string }) => item.filename === filenames[extension as keyof typeof filenames]);
      expect(result?.status).toBe('imported');
      const version = getDb().prepare('SELECT normalized_content FROM document_versions WHERE tenant_id = ? AND document_id = ? ORDER BY version DESC LIMIT 1')
        .get(curator.tenantId, result.document_id) as { normalized_content: string };
      expect(version.normalized_content).toContain(marker);
      const page = getDb().prepare('SELECT body_json, evidence_ids_json FROM materialized_pages WHERE tenant_id = ? AND id = ?')
        .get(curator.tenantId, result.page_id) as { body_json: string; evidence_ids_json: string };
      expect(JSON.parse(page.body_json).sections.join('')).toContain(marker);
      expect(JSON.parse(page.evidence_ids_json).length).toBeGreaterThan(0);
      const search = searchKnowledge(marker, scope, { type: 'fragment', noCache: true });
      expect(search.results.some((item) => item.documentId === result.document_id && item.evidence?.documentId === result.document_id)).toBe(true);
    }
  });
});
