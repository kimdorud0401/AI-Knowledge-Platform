import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeAll, expect, it } from 'vitest';
import { config } from './config.js';
import { builtinOcrAdapter, getOcrAdapter } from './analyzers.js';
import { getOcrReadiness, localTesseractOcrAdapter } from './ocr-provider.js';
import { ingestDocument, parseDocument } from './ingest.js';
import { getDb } from './db.js';

const previous = { ...config.ocr };
const available = ['addons/ocr/node_modules/tesseract.js/package.json', 'addons/ocr/tessdata/eng.traineddata', 'addons/ocr/tessdata/kor.traineddata'].every(file => fs.existsSync(file));
const pdfAvailable = available && [config.ocr.pdfInfo, config.ocr.pdfRender].every(binary => spawnSync(binary, ['-v'], { timeout: 3000, windowsHide: true, stdio: 'ignore' }).status === 0);
const fixture = (filename: string) => fs.readFileSync(new URL(`./fixtures/ocr/${filename}`, import.meta.url));
const image = () => ({ filename: '../../untrusted-name.png', mimeType: 'image/png', buffer: fixture('page-1.png') });
const scan = () => ({ filename: 'scan.pdf', mimeType: 'application/pdf', buffer: fixture('scanned-two-pages.pdf') });
const configure = () => Object.assign(config.ocr, { ...previous, adapter: 'tesseract', languages: 'kor+eng', languageDirectory: path.resolve('addons/ocr/tessdata'), timeoutMs: 90000 });
beforeAll(() => { if (process.env.PAIKP_TEST_OCR_REQUIRED === 'true' && (!available || !pdfAvailable)) throw new Error('Install OCR, language data and Poppler before running verify:ocr.'); });
afterEach(() => Object.assign(config.ocr, previous));

it('reports unconfigured or missing language assets without substituting image bytes as text', async () => {
  config.ocr.adapter = 'unconfigured';
  expect(getOcrAdapter()).toBe(builtinOcrAdapter);
  expect(await getOcrReadiness()).toMatchObject({ images_available: false, scanned_pdf_available: false });
  config.ocr.adapter = 'tesseract'; config.ocr.languages = '../eng';
  expect(await getOcrReadiness()).toMatchObject({ images_available: false, languages: [] });
  await expect(localTesseractOcrAdapter.recognize(image())).rejects.toThrow('OCR_ENGINE_NOT_INSTALLED');
});

it.skipIf(!available)('extracts real Korean and English pixels through ingestion and stores confidence and geometry', async () => {
  configure();
  expect(getOcrAdapter()).toBe(localTesseractOcrAdapter);
  const result = await ingestDocument({ tenantId: 'acme', principalId: 'ocr-fixture', collectionId: `col_ocr_${crypto.randomUUID()}`,
    title: '문자 인식 검증 자료', filename: 'pixel-input.png', mimeType: 'image/png', securityLabel: 'public', buffer: image().buffer });
  const version = getDb().prepare('SELECT * FROM document_versions WHERE id=?').get(result.versionId)!;
  expect(version.normalized_content).toContain('문서 보존 기간은 7일입니다.');
  expect(version.normalized_content).toContain('Archive records for 7 days.');
  expect(version.parser_id).toContain('local-tesseract@6.0.1-kor+eng');
  const regions = JSON.parse(String(version.ocr_regions));
  expect(regions.length).toBeGreaterThan(5);
  expect(regions.every((region: any) => region.page === 1 && region.boundingBox.length === 4 && region.confidence >= 0 && region.confidence <= 1)).toBe(true);
  expect(Number(version.ocr_confidence)).toBeGreaterThan(0);
  expect(await getOcrReadiness()).toMatchObject({ images_available: true, last_success_at: expect.any(String) });
});

it.skipIf(!pdfAvailable)('reads both pages of an actual image-only PDF without losing page numbers', async () => {
  configure();
  expect((await parseDocument(scan().filename, scan().mimeType, scan().buffer)).text).toBe('');
  const result = await ingestDocument({ ...scan(), tenantId: 'acme', principalId: 'ocr-fixture', collectionId: `col_ocr_${crypto.randomUUID()}`,
    title: '스캔 문서 검증 자료', securityLabel: 'public' });
  const version = getDb().prepare('SELECT * FROM document_versions WHERE id=?').get(result.versionId)!;
  expect(version.normalized_content).toContain('7일');
  expect(version.normalized_content).toContain('연구 지원팀');
  expect(version.normalized_content).toContain('14 days');
  expect(new Set(JSON.parse(String(version.ocr_regions)).map((region: any) => region.page))).toEqual(new Set([1, 2]));
  expect(await getOcrReadiness()).toMatchObject({ scanned_pdf_available: true });
});

it.skipIf(!pdfAvailable)('rejects over-limit PDFs rather than indexing a silently truncated document', async () => {
  configure(); config.ocr.maxPages = 1;
  await expect(localTesseractOcrAdapter.recognize(scan())).rejects.toThrow('OCR_PAGE_LIMIT_EXCEEDED');
});

it.skipIf(!available)('cleans temporary files and releases its slot after a killed OCR process', async () => {
  configure();
  const existing = new Set(fs.readdirSync(os.tmpdir()).filter(name => name.startsWith('paikp-ocr-')));
  config.ocr.timeoutMs = 1;
  await expect(localTesseractOcrAdapter.recognize(image())).rejects.toThrow('OCR_TIMEOUT');
  expect(fs.readdirSync(os.tmpdir()).filter(name => name.startsWith('paikp-ocr-') && !existing.has(name))).toEqual([]);
  config.ocr.timeoutMs = 90000;
  expect((await localTesseractOcrAdapter.recognize(image())).text).toContain('7 days');
});
