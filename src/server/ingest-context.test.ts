import JSZip from 'jszip';
import {expect, it} from 'vitest';
import {parseDocument} from './ingest.js';

it('keeps the HTML title and quoted text distinct from assertions and discards deleted text', async () => {
  const html = `<title>Rejected &amp; obsolete
    claims</title><body><p>Current <strong>record</strong>.</p><del>Deleted.</del><strike>Old.</strike><s>Wrong.</s>
    <blockquote>Server uses Storage.</blockquote><p>See <q>A &amp; B</q>.</p><!-- private --></body>`;
  const result = await parseDocument('source.htm', 'text/html', Buffer.from(html));
  expect(result.text.replace(/\s+/gu, ' ')).toBe('# Rejected & obsolete claims Current record. “Server uses Storage.” See “A & B”.');
});

async function officeFile(path: string, content: string) {
  const zip = new JSZip();
  zip.file('docProps/core.xml', '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Rejected &amp; obsolete claims</dc:title></cp:coreProperties>');
  zip.file(path, content);
  return zip.generateAsync({type: 'nodebuffer'});
}

it('retains Word quotation styles and title, excluding deleted and struck runs', async () => {
  const file = await officeFile('word/document.xml', `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
    <w:body><w:p><w:r><w:rPr><w:strike w:val="0"/></w:rPr><w:t>Current record.</w:t></w:r>
    <w:del><w:r><w:delText>Deleted.</w:delText></w:r></w:del>
    <w:r><w:rPr><w:strike/></w:rPr><w:t>Old.</w:t></w:r>
    <w:r><w:rPr><w:dstrike/></w:rPr><w:t>Wrong.</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Quote"/></w:pPr><w:r><w:t>Server uses Storage.</w:t></w:r></w:p>
    </w:body></w:document>`);
  const result = await parseDocument('source.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', file);
  expect(result.text).toBe('# Rejected & obsolete claims\n\nCurrent record.\n\n“Server uses Storage.”');
});

it('excludes PowerPoint strikethrough and preserves literal quotes and the title', async () => {
  const file = await officeFile('ppt/slides/slide1.xml', `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
    xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody>
    <a:p><a:r><a:rPr strike="sngStrike"/><a:t>Old.</a:t></a:r><a:r><a:rPr strike="dblStrike"/><a:t>Wrong.</a:t></a:r></a:p>
    <a:p><a:r><a:rPr strike="noStrike"/><a:t>Current record.</a:t></a:r><a:br/><a:r><a:t>&quot;Server uses Storage.&quot;</a:t></a:r></a:p>
    </p:txBody></p:sp></p:spTree></p:cSld></p:sld>`);
  const result = await parseDocument('source.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation', file);
  expect(result.text).toBe('# Rejected & obsolete claims\n\n# 슬라이드 1\nCurrent record.\n"Server uses Storage."');
});
