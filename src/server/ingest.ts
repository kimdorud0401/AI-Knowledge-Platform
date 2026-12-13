import { assertTenantActive } from './tenant-access.js';
import { assertAgentActive } from './agent-auth.js';
import type { Principal } from '../shared/types.js';
import { recordSourceProvenance, type ProvenanceInput } from './source-provenance.js';
import { invalidateVerifiedSources } from './source-lineage.js';
import { structuredEvidenceIds } from './structured-knowledge.js';
import path from 'node:path';
import * as cheerio from 'cheerio';
import mammoth from 'mammoth';
import pdf from 'pdf-parse';
import JSZip from 'jszip';
import WordExtractor from 'word-extractor';
import { config } from './config.js';
import {scanUpload, MalwareScanError} from './malware-scan.js';
import { getDb, relativeObjectPath, transaction } from './db.js';
import { buildVector, getOcrAdapter, morphAnalyzer, ngramAnalyzer, type OcrRegion } from './analyzers.js';
import { appendAudit } from './audit.js';
import { id, nowIso, sha256, stableId } from './id.js';
import { acquireJobLane } from './quota.js';
import { invalidateSearchCache } from './search.js';
import { emitSubscriptionNotifications } from './subscriptions.js';
import {
  getActiveLegalHold, recordLegalHoldBlock, sweepAuditArtifactRetention,
  sweepConversationRetention, tenantRetentionPolicy,
} from './enterprise.js';
import { AuthorizationService } from './authz.js';
import { assertOntologyEntity } from './ontology.js';
import { reconcileDocumentOntologyRelations, refreshAutoEntityEvidence } from './ontology-relations.js';
import { indexDocumentLinks } from './document-links.js';
import { syncCollectionKnowledgePack, syncDocumentKnowledge } from './automatic-knowledge.js';
import type { EffectiveScope, SecurityLabel } from '../shared/types.js';

export const CURRENT_PARSER_VERSION = '1.0.0';
export const CURRENT_EMBEDDING_VERSION = 'builtin-hash-192@1.0.0';

export interface IngestInput {
  tenantId: string;
  principalId: string;
  /** Internal stable identity for versioned baseline documents. */
  documentId?: string;
  /** Required by user-facing replacement APIs; checked again after parsing. */
  expectedVersion?: number;
  title: string;
  filename: string;
  mimeType: string;
  buffer: Buffer;
  collectionId: string;
  projectId?: string;
  securityLabel?: SecurityLabel;
  author?: string;
  language?: string;
  bulk?: boolean;
  /** Internal: the caller already owns the batch semaphore for this cycle. */
  batchLeaseHeld?: boolean;
  /** Internal: a bundled corpus assembles its collection pack after the batch. */
  deferKnowledgePackSync?: boolean;
  accessScope?: EffectiveScope;
  actingPrincipal?: Principal;
  provenance?: Pick<ProvenanceInput, 'actorKind' | 'contentOrigin' | 'originalUrl' | 'derivedFrom'>;
  allowRestore?: boolean;
  /** Trusted compound changes require a new immutable provenance version even for identical bytes. */
  forceVersion?: boolean;
  /** Verified compound changes may repair a stale derived target while retaining its live proof ACLs. */
  reviewTarget?: boolean;
  /** Internal synchronous hooks: validate and record a compound change in the ingest transaction. */
  commit?: { check: () => void; record: (result: IngestResult) => void };
}

export interface IngestResult {
  documentId: string;
  versionId: string;
  jobId: string;
  status: 'indexed' | 'duplicate';
  fragmentCount: number;
  contentHash: string;
}

const supportedExtensions = new Set([
  '.pdf', '.doc', '.docx', '.xlsx', '.pptx', '.html', '.htm', '.md', '.markdown', '.txt', '.eml', '.json', '.csv', '.png', '.jpg', '.jpeg', '.webp',
]);

const ocrExtensions = new Set(['.pdf', '.png', '.jpg', '.jpeg', '.webp']);

export function assertSafeUpload(filename: string, mimeType: string, buffer: Buffer): void {
  const extension = path.extname(filename).toLowerCase();
  if (!supportedExtensions.has(extension)) throw new IngestError('UNSUPPORTED_MEDIA_TYPE', `지원하지 않는 파일 형식입니다: ${extension || mimeType}`, 415);
  if (buffer.byteLength === 0) throw new IngestError('EMPTY_FILE', '빈 파일은 수집할 수 없습니다.', 400);
  if (buffer.byteLength > config.maxUploadBytes) throw new IngestError('PAYLOAD_TOO_LARGE', `파일은 ${Math.round(config.maxUploadBytes / 1024 / 1024)}MB를 넘을 수 없습니다.`, 413);
  if (buffer.includes(Buffer.from('EICAR-STANDARD-ANTIVIRUS-TEST-FILE'))) {
    throw new IngestError('MALWARE_DETECTED', '보안 검사에서 차단된 파일입니다.', 422);
  }
  if (extension === '.pdf' && !buffer.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new IngestError('FILE_SIGNATURE_MISMATCH', 'PDF 파일 서명이 확장자와 일치하지 않습니다.', 422);
  if (extension === '.doc' && !buffer.subarray(0, 8).equals(Buffer.from([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]))) throw new IngestError('FILE_SIGNATURE_MISMATCH', 'DOC 파일 서명이 확장자와 일치하지 않습니다.', 422);
  if (['.docx', '.xlsx', '.pptx'].includes(extension) && !buffer.subarray(0, 2).equals(Buffer.from('PK'))) throw new IngestError('FILE_SIGNATURE_MISMATCH', 'OOXML 파일 서명이 확장자와 일치하지 않습니다.', 422);
}

async function assertSafeArchive(filename: string, buffer: Buffer): Promise<void> {
  const extension = path.extname(filename).toLowerCase();
  if (!['.docx', '.xlsx', '.pptx'].includes(extension)) return;
  let zip: JSZip;
  try { zip = await JSZip.loadAsync(buffer); } catch { throw new IngestError('MALFORMED_ARCHIVE', '압축 문서 구조를 읽을 수 없습니다.', 422); }
  const entries = Object.values(zip.files);
  if (entries.length > 20_000) throw new IngestError('ARCHIVE_BOMB_SUSPECTED', '압축 문서의 항목 수가 안전 한도를 넘습니다.', 422);
  const expandedBytes = entries.reduce((total, entry) => total + Number((entry as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize || 0), 0);
  const expansionLimit = Math.min(250_000_000, Math.max(10_000_000, buffer.byteLength * 40));
  if (expandedBytes > expansionLimit) throw new IngestError('ARCHIVE_BOMB_SUSPECTED', '압축 문서의 확장 크기가 안전 한도를 넘습니다.', 422);
}

// Keep the file's own title in whole-source context without extracting it as a body assertion.
function withSourceTitle(title: string, body: string): string {
  const heading = title.replace(/\s+/gu, ' ').trim();
  return heading ? `# ${heading}\n\n${body}` : body;
}

async function officeTitle(zip: JSZip): Promise<string> {
  const xml = await zip.file('docProps/core.xml')?.async('text');
  return xml ? cheerio.load(xml, {xml: true})('dc\\:title').first().text() : '';
}

async function parseDocx(buffer: Buffer): Promise<string> {
  const zip = await JSZip.loadAsync(buffer);
  const document = await zip.file('word/document.xml')?.async('text');
  if (document && /<w:(?:d?strike|pStyle)\b/.test(document)) {
    // Preserve Mammoth's raw-text handling of tracked changes, tabs and paragraphs.
    // Only rewrite explicit strikethrough and the built-in quotation styles it flattens.
    const $ = cheerio.load(document, {xml: true});
    const strikes = $('w\\:r > w\\:rPr > :is(w\\:strike, w\\:dstrike)')
      .filter((_, el) => !/^(?:0|false|off)$/i.test($(el).attr('w:val') || ''));
    const quotes = $('w\\:p > w\\:pPr > w\\:pStyle')
      .filter((_, el) => /^(?:Intense)?Quote$/i.test($(el).attr('w:val') || ''));
    if (strikes.length || quotes.length) {
      strikes.parent().parent().remove();
      quotes.each((_, el) => {
        const properties = $(el).parent();
        properties.after('<w:r><w:t>“</w:t></w:r>');
        properties.parent().append('<w:r><w:t>”</w:t></w:r>');
      });
      zip.file('word/document.xml', $.xml());
      buffer = await zip.generateAsync({type: 'nodebuffer', compression: 'DEFLATE'});
    }
  }
  const parsed = await mammoth.extractRawText({buffer});
  return withSourceTitle(await officeTitle(zip), parsed.value);
}

function slideText(xml: string): string {
  const $ = cheerio.load(xml, {xml: true});
  return $('a\\:p').toArray().map(paragraph => {
    const defaultStrike = $(paragraph).find('a\\:pPr > a\\:defRPr').attr('strike');
    return $(paragraph).find('a\\:t, a\\:br').toArray().map(part => {
      if (part.name === 'a:br') return '\n';
      const strike = $(part).parent().children('a\\:rPr').attr('strike') ?? defaultStrike;
      return strike === 'sngStrike' || strike === 'dblStrike' ? '' : $(part).text();
    }).join('');
  }).join('\n').trim();
}

async function parsePptx(buffer: Buffer): Promise<string> {
  const zip = await JSZip.loadAsync(buffer);
  const slides = Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .sort((a, b) => Number(a.match(/\d+/)?.[0]) - Number(b.match(/\d+/)?.[0]));
  const content: string[] = [];
  for (const [index, name] of slides.entries()) {
    const xml = await zip.file(name)?.async('text');
    if (xml) content.push(`# 슬라이드 ${index + 1}\n${slideText(xml)}`);
  }
  return withSourceTitle(await officeTitle(zip), content.join('\n\n'));
}

async function parseXlsx(buffer: Buffer): Promise<string> {
  const zip = await JSZip.loadAsync(buffer);
  const shared = cheerio.load(await zip.file('xl/sharedStrings.xml')?.async('text') || '', {xml: true});
  const sharedStrings = shared('si').toArray().map(cell => shared(cell).find('t').text());
  const workbook = cheerio.load(await zip.file('xl/workbook.xml')?.async('text') || '', {xml: true});
  const relationships = cheerio.load(await zip.file('xl/_rels/workbook.xml.rels')?.async('text') || '', {xml: true});
  const relationTargets = new Map(relationships('Relationship').toArray()
    .filter(item => relationships(item).attr('TargetMode') !== 'External')
    .map(item => [relationships(item).attr('Id'), relationships(item).attr('Target')]));
  const output: string[] = [];
  let characters = 0;
  for (const sheet of workbook('sheet').toArray()) {
    const reference = relationTargets.get(workbook(sheet).attr('r:id'));
    if (!reference) throw new IngestError('XLSX_SHEET_INVALID', '엑셀 시트 연결이 없거나 외부 자료입니다. 원본 파일을 확인하세요.', 422);
    const target = reference.startsWith('/') ? reference.slice(1) : path.posix.normalize(`xl/${reference}`);
    const xml = await zip.file(target)?.async('text');
    if (!xml) throw new IngestError('XLSX_SHEET_INVALID', '엑셀 시트 원문이 누락되었습니다. 원본 파일을 확인하세요.', 422);
    const worksheet = cheerio.load(xml, {xml: true});
    const rows: string[] = [];
    for (const row of worksheet('sheetData > row').toArray()) {
      const cells: string[] = [];
      for (const element of worksheet(row).children('c').toArray()) {
        const cell = worksheet(element), address = cell.attr('r');
        if (address && !/^[A-Z]{1,3}[1-9]\d{0,6}$/.test(address)) throw new IngestError('XLSX_CELL_INVALID', '엑셀 셀 주소가 잘못되었습니다.', 422);
        const column = address ? [...address.replace(/\d/g, '')].reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 64, 0) - 1 : cells.length;
        if (column >= 16384 || Object.hasOwn(cells, column)) throw new IngestError('XLSX_CELL_INVALID', '엑셀 열 범위 또는 중복 셀을 확인하세요.', 422);
        const type = cell.attr('t'), raw = cell.children('v').text();
        if (cell.children('f').length && !cell.children('v').length) throw new IngestError('XLSX_FORMULA_UNCALCULATED', '수식 결과가 없습니다. 엑셀에서 계산 후 저장한 파일을 업로드하세요.', 422);
        if (type === 's' && (!/^\d+$/.test(raw) || !Object.hasOwn(sharedStrings, Number(raw)))) throw new IngestError('XLSX_CELL_INVALID', '엑셀 공유 문자열을 찾지 못했습니다.', 422);
        cells[column] = type === 's' ? sharedStrings[Number(raw)] : type === 'inlineStr' ? cell.find('t').text() : raw;
      }
      const text = Array.from(cells, cell => /[,"\r\n]/.test(cell || '') ? `"${cell.replaceAll('"', '""')}"` : cell || '').join(',');
      characters += text.length + 1;
      if (characters > 2_000_000) throw new IngestError('XLSX_TEXT_TOO_LARGE', '추출한 표가 너무 큽니다. 시트 또는 파일을 나누어 업로드하세요.', 422);
      rows.push(text);
    }
    output.push(`# 시트: ${workbook(sheet).attr('name') || ''}\n${rows.join('\n')}`);
  }
  return output.join('\n\n');
}

export async function parseDocument(filename: string, mimeType: string, buffer: Buffer): Promise<{ text: string; parserId: string; language: string }> {
  const extension = path.extname(filename).toLowerCase();
  let text = '';
  let parserId = `plain-text@1.0.0`;
  if (extension === '.pdf') {
    // pdfjs rejects Node's Buffer subclass on newer runtimes; a plain
    // Uint8Array preserves the bytes without triggering that guard.
    const parsed = await pdf(new Uint8Array(buffer) as unknown as Buffer);
    text = parsed.text;
    parserId = 'pdf-parse@1.1.1';
  } else if (extension === '.doc') {
    const parsed = await new WordExtractor().extract(buffer);
    text = parsed.getBody();
    parserId = 'word-extractor@1.0.4';
  } else if (extension === '.docx') {
    text = await parseDocx(buffer);
    parserId = 'mammoth@1.9.0';
  } else if (extension === '.xlsx') {
    text = await parseXlsx(buffer);
    parserId = 'paikp-ooxml-xlsx@1.1.0';
  } else if (extension === '.pptx') {
    text = await parsePptx(buffer);
    parserId = 'pptx-xml@1.0.0';
  } else if (extension === '.html' || extension === '.htm') {
    const $ = cheerio.load(buffer.toString('utf8'));
    $('script,style,noscript,del,s,strike').remove();
    $('blockquote:not(:empty),q:not(:empty)').prepend('“').append('”');
    $('blockquote').before('\n').after('\n');
    $('h1,h2,h3,h4,h5,h6,p,li,td,th').each((_, element) => { $(element).append('\n'); });
    text = withSourceTitle($('head > title').first().text(), $('body').text());
    parserId = 'cheerio@1.1.0';
  } else if (extension === '.json') {
    const value = JSON.parse(buffer.toString('utf8'));
    text = JSON.stringify(value, null, 2);
    parserId = 'json@native';
  } else if (['.png', '.jpg', '.jpeg', '.webp'].includes(extension)) {
    text = `[이미지 문서] ${filename}\n텍스트가 없는 이미지입니다. OCR Adapter를 연결하면 영역별 텍스트와 신뢰도를 기록할 수 있습니다.`;
    text = '';
    parserId = 'image-metadata@1.0.0';
  } else {
    text = buffer.toString('utf8');
    parserId = `${extension.slice(1) || mimeType}@native`;
  }
  text = text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  const koreanChars = (text.match(/[가-힣]/g) || []).length;
  const latinChars = (text.match(/[A-Za-z]/g) || []).length;
  const language = koreanChars > latinChars * 0.3 ? (latinChars > koreanChars * 0.2 ? 'ko-en' : 'ko') : 'en';
  return { text, parserId, language };
}

interface ParsedForIngest {
  text: string;
  parserId: string;
  language: string;
  ocrConfidence: number | null;
  ocrRegions: OcrRegion[];
}

async function parseWithSelectiveOcr(filename: string, mimeType: string, buffer: Buffer): Promise<ParsedForIngest> {
  const parsed = await parseDocument(filename, mimeType, buffer);
  const extension = path.extname(filename).toLowerCase();
  if (parsed.text || (!ocrExtensions.has(extension) && !/^image\//i.test(mimeType) && mimeType !== 'application/pdf')) {
    return { ...parsed, ocrConfidence: null, ocrRegions: [] };
  }
  let ocr;
  const adapter = getOcrAdapter();
  try { ocr = await adapter.recognize({ filename, mimeType, buffer }); }
  catch (error) { throw new IngestError('OCR_UNAVAILABLE', error instanceof Error ? error.message : 'OCR unavailable', 503); }
  if (!ocr.text.trim() || !ocr.regions.length || ocr.regions.some((region) => !Number.isFinite(region.confidence) || region.confidence < 0 || region.confidence > 1)) {
    throw new IngestError('OCR_RESULT_INVALID', 'OCR 결과에 텍스트와 유효한 영역 신뢰도가 필요합니다.', 422);
  }
  const text = ocr.text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  const regions = ocr.regions.map((region) => ({
    ...region,
    confidence: Math.max(0, Math.min(1, Number(region.confidence))),
  }));
  const ocrConfidence = regions.length
    ? Number((regions.reduce((total, region) => total + region.confidence, 0) / regions.length).toFixed(4))
    : null;
  const koreanChars = (text.match(/[\uAC00-\uD7A3]/g) || []).length;
  const latinChars = (text.match(/[A-Za-z]/g) || []).length;
  const language = koreanChars > latinChars * 0.3 ? (latinChars > koreanChars * 0.2 ? 'ko-en' : 'ko') : 'en';
  return {
    text,
    parserId: `${parsed.parserId}+${adapter.adapterId}@${adapter.version}`,
    language,
    ocrConfidence,
    ocrRegions: regions,
  };
}

interface Chunk {
  heading: string;
  content: string;
  ordinal: number;
  location: string;
}

export type SensitivityCategory = 'pii' | 'secret' | 'regulated';

export interface DetectedSensitivityFinding {
  category: SensitivityCategory;
  patternName: string;
  maskedSample: string;
}

const sensitivityDetectors: Array<{ category: SensitivityCategory; patternName: string; regex: RegExp }> = [
  { category: 'regulated', patternName: 'korean_resident_registration_number', regex: /(?<!\d)\d{6}[- ]?[1-8]\d{6}(?!\d)/g },
  { category: 'pii', patternName: 'phone_number', regex: /(?<!\d)(?:\+?82[-.\s]?)?(?:0?1[016789]|0?2|0?[3-6][1-5])[-.\s]?\d{3,4}[-.\s]?\d{4}(?!\d)/g },
  { category: 'pii', patternName: 'email_address', regex: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi },
  { category: 'regulated', patternName: 'credit_card_number', regex: /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g },
  { category: 'secret', patternName: 'aws_access_key', regex: /\bAKIA[0-9A-Z]{12,20}\b/g },
  { category: 'secret', patternName: 'sk_api_key', regex: /\bsk-[A-Za-z0-9_-]{8,}\b/g },
  { category: 'secret', patternName: 'password_value', regex: /비밀번호\s*(?:[:=]\s*)?["']?[^\s"',;]{2,}["']?/gu },
];

function maskSensitiveSample(sample: string): string {
  const value = sample.trim().slice(0, 96);
  if (value.length <= 4) return '*'.repeat(Math.max(4, value.length));
  return `${value.slice(0, 2)}${'*'.repeat(Math.min(24, Math.max(4, value.length - 4)))}${value.slice(-2)}`;
}

export function detectSensitivityFindings(text: string): DetectedSensitivityFinding[] {
  const findings: DetectedSensitivityFinding[] = [];
  for (const detector of sensitivityDetectors) {
    const regex = new RegExp(detector.regex.source, detector.regex.flags);
    for (const match of text.matchAll(regex)) {
      findings.push({
        category: detector.category,
        patternName: detector.patternName,
        maskedSample: maskSensitiveSample(match[0]),
      });
    }
  }
  return findings;
}

function sensitivitySummary(findings: DetectedSensitivityFinding[]): Record<string, unknown> {
  const categories: Record<SensitivityCategory, number> = { pii: 0, secret: 0, regulated: 0 };
  const patterns: Record<string, number> = {};
  for (const finding of findings) {
    categories[finding.category] += 1;
    patterns[finding.patternName] = (patterns[finding.patternName] || 0) + 1;
  }
  return {
    total: findings.length,
    categories,
    patterns,
    has_secret: categories.secret > 0,
  };
}

export function chunkDocument(text: string, targetWords = 520, overlapWords = 70): Chunk[] {
  const blocks = text.split(/\n{2,}/).map((value) => value.trim()).filter(Boolean);
  const chunks: Chunk[] = [];
  let heading = '';
  let words: string[] = [];
  const flush = () => {
    if (!words.length) return;
    const ordinal = chunks.length;
    chunks.push({ heading, content: words.join(' '), ordinal, location: heading ? `${heading} · 단락 ${ordinal + 1}` : `단락 ${ordinal + 1}` });
    words = words.slice(Math.max(0, words.length - overlapWords));
  };
  for (const block of blocks) {
    if (/^#{1,6}\s+/.test(block) || (block.length < 80 && !/[.!?。]$/.test(block))) {
      if (words.length > targetWords * 0.45) flush();
      heading = block.replace(/^#{1,6}\s+/, '').slice(0, 120);
    }
    const blockWords = block.split(/\s+/).filter(Boolean);
    if (words.length + blockWords.length > targetWords && words.length > 0) flush();
    words.push(...blockWords);
    while (words.length > targetWords * 1.55) flush();
  }
  if (words.length) {
    const ordinal = chunks.length;
    chunks.push({ heading, content: words.join(' '), ordinal, location: heading ? `${heading} · 단락 ${ordinal + 1}` : `단락 ${ordinal + 1}` });
  }
  return chunks.length ? chunks : [{ heading: '', content: text, ordinal: 0, location: '단락 1' }];
}

function summaryOf(text: string): string {
  const first = text.split(/(?<=[.!?。])\s+/u).filter(Boolean).slice(0, 2).join(' ');
  return (first || text).slice(0, 280);
}

async function objectStore() { return (await import('./adapters.js')).adapterRegistry.resolve('objectStore'); }

function assertIngestAccess(input: IngestInput): void {
  assertTenantActive(input.tenantId);
  const collection = getDb().prepare('SELECT tenant_id FROM collections WHERE id = ?').get(input.collectionId) as { tenant_id: string } | undefined;
  if (collection && collection.tenant_id !== input.tenantId) throw new IngestError('RESOURCE_NOT_FOUND', '요청한 리소스를 찾을 수 없습니다.', 404);
  if (input.accessScope && !AuthorizationService.canRead(input.accessScope, {
    tenantId: input.tenantId, collectionId: input.collectionId, projectId: input.projectId,
    securityLabel: input.securityLabel || 'internal',
  })) throw new IngestError('RESOURCE_NOT_FOUND', '요청한 리소스를 찾을 수 없습니다.', 404);
}

export async function ingestDocument(input: IngestInput): Promise<IngestResult> {
  assertIngestAccess(input);
  if ((input.forceVersion || input.reviewTarget) && !input.commit) throw new IngestError('CALLER_COMMIT_REQUIRED', '검토 대상 갱신에는 호출자의 저장 전 검사가 필요합니다.', 400);
  assertSafeUpload(input.filename, input.mimeType, input.buffer);
  if (input.documentId && !/^[A-Za-z0-9_-]{1,100}$/u.test(input.documentId)) throw new IngestError('INVALID_DOCUMENT_ID', '내부 문서 ID 형식이 올바르지 않습니다.', 400);
  await assertSafeArchive(input.filename, input.buffer);
  const db = getDb();
  const contentHash = sha256(input.buffer);
  type Existing = { id: string; current_version: number; content_hash: string; title: string; status: string; collection_id: string; project_id: string | null; security_label: SecurityLabel };
  const findExisting = () => db.prepare('SELECT * FROM documents WHERE tenant_id = ? AND content_hash = ?').get(input.tenantId, contentHash) as Existing | undefined;
  const assertExistingAccess = (row: Existing | undefined) => {
    if (!row) return;
    if (input.accessScope && !AuthorizationService.canRead(input.accessScope, {
      tenantId: input.tenantId, collectionId: row.collection_id, projectId: row.project_id,
      securityLabel: row.security_label, resourceId: row.id, resourceType: 'document',
    }, 0, Boolean(input.reviewTarget))) throw new IngestError('RESOURCE_NOT_FOUND', '요청한 리소스를 찾을 수 없습니다.', 404);
    if (row.status === 'deleted' && input.allowRestore === false) throw new IngestError('CURATOR_REQUIRED', '삭제 문서 복원은 지식 관리자만 할 수 있습니다.', 403);
  };
  const checkTarget = (): Existing | undefined => {
    if (input.actingPrincipal) assertAgentActive(input.actingPrincipal);
    if (input.expectedVersion !== undefined && (!input.documentId || !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1)) {
      throw new IngestError('DOCUMENT_VERSION_INVALID', 'base_version은 양의 정수여야 합니다.', 400);
    }
    if (!input.documentId) return;
    const target = db.prepare('SELECT * FROM documents WHERE id=?').get(input.documentId) as (Existing & { tenant_id: string }) | undefined;
    if (target && target.tenant_id !== input.tenantId || input.expectedVersion !== undefined && !target) {
      throw new IngestError('RESOURCE_NOT_FOUND', '요청한 문서를 찾을 수 없습니다.', 404);
    }
    assertExistingAccess(target);
    if (target && input.expectedVersion !== undefined && target.current_version !== input.expectedVersion) {
      // Retrying a successfully committed replacement is safe without creating another version.
      const alreadyApplied = target.current_version === input.expectedVersion + 1 && target.content_hash === contentHash && target.title === input.title;
      if (!alreadyApplied) throw new IngestError('DOCUMENT_VERSION_CONFLICT', '문서가 변경되었습니다. 최신 버전을 확인한 뒤 다시 갱신하세요.', 409);
    }
    return target;
  };
  checkTarget();
  const checkDuplicateTarget = (duplicate: Existing | undefined) => {
    if (input.documentId && duplicate && duplicate.id !== input.documentId) {
      throw new IngestError('DOCUMENT_CONTENT_CONFLICT', '이 내용은 다른 문서에 이미 등록되어 있습니다. 갱신할 문서를 확인하세요.', 409);
    }
  };
  const duplicate = findExisting();
  assertExistingAccess(duplicate);
  checkDuplicateTarget(duplicate);
  const unchanged = (row: Existing | undefined): row is Existing => Boolean(!input.forceVersion && row && row.status !== 'deleted' && (!input.documentId || row.title === input.title));
  const reuse = (row: Existing, jobId = ''): IngestResult => {
    const version = db.prepare('SELECT id FROM document_versions WHERE document_id = ? AND version = ?').get(row.id, row.current_version) as { id: string };
    const count = db.prepare('SELECT count(*) AS count FROM fragments WHERE document_id = ? AND version_id = ?').get(row.id,version.id) as { count: number };
    const result: IngestResult = {documentId:row.id,versionId:version.id,jobId,status:'duplicate',fragmentCount:count.count,contentHash};
    transaction(() => { input.commit?.check(); syncDocumentKnowledge(input.tenantId,row.id,!input.deferKnowledgePackSync); input.commit?.record(result); });
    invalidateSearchCache();
    return result;
  };
  if (unchanged(duplicate)) return reuse(duplicate);

  const jobId = id('job');
  const createdAt = nowIso();
  const extension = path.extname(input.filename).toLowerCase();
  const objectPath = relativeObjectPath(contentHash, extension || '.bin').replaceAll('\\', '/');
  const store = await objectStore();
  assertIngestAccess(input);
  const ingestCheckpoint = {
    callerManaged: Boolean(input.commit),
    contentHash, objectPath,
    input: {
      title: input.title, filename: input.filename, mimeType: input.mimeType, collectionId: input.collectionId,
      projectId: input.projectId || null, securityLabel: input.securityLabel || 'internal', author: input.author || input.principalId,
      language: input.language || null, bulk: Boolean(input.bulk), documentId: input.documentId || null,
      expectedVersion: input.expectedVersion ?? null,
      provenance: input.provenance || null,
    },
  };
  const lane = input.bulk ? 'batch' : 'interactive';
  const releaseLane = input.batchLeaseHeld ? () => undefined : await acquireJobLane(lane);
  try {
    assertIngestAccess(input);
    db.prepare(`INSERT INTO jobs (id, tenant_id, job_type, lane, status, stage, progress, attempts, checkpoint_json, created_at, updated_at)
      VALUES (?, ?, 'ingest', ?, 'running', 'security_scan', 0.05, 1, ?, ?, ?)`)
      .run(jobId, input.tenantId, lane, JSON.stringify(ingestCheckpoint), createdAt, createdAt);
    try {await scanUpload(input.buffer);}
    catch (error) {if (error instanceof MalwareScanError) throw new IngestError(error.code, error.message, error.status); throw error;}
    assertIngestAccess(input);
    if (!store.exists(objectPath)) store.write(objectPath, input.buffer, { overwrite: false });
    const parsed = await parseWithSelectiveOcr(input.filename, input.mimeType, input.buffer);
    assertIngestAccess(input);
    if (!parsed.text) throw new IngestError('PARSER_EMPTY', '문서에서 검색 가능한 텍스트를 추출하지 못했습니다.', 422);
    db.prepare("UPDATE jobs SET stage = 'chunk', progress = 0.35, checkpoint_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify({ ...ingestCheckpoint, parsedChars: parsed.text.length, parserId: parsed.parserId }), nowIso(), jobId);
    const chunks = chunkDocument(parsed.text);
    const chunkFindings = chunks.map((chunk) => detectSensitivityFindings(chunk.content));
    const allFindings = chunkFindings.flat();
    // Recheck after parsing awaits: another upload may already have published these bytes.
    const existingByHash = findExisting();
    assertExistingAccess(existingByHash);
    const existingById = checkTarget();
    checkDuplicateTarget(existingByHash);
    if (unchanged(existingByHash)) {
      const result = reuse(existingByHash,jobId);
      db.prepare("UPDATE jobs SET resource_id = ?, status = 'completed', stage = 'duplicate', progress = 1, updated_at = ? WHERE id = ?").run(existingByHash.id, nowIso(), jobId);
      return result;
    }
    const existing = existingById || existingByHash;
    if (existing) input = { ...input, collectionId: existing.collection_id, projectId: existing.project_id || undefined };
    const documentId = existing?.id || input.documentId || id('doc');
    const versionNumber = (existing?.current_version || 0) + 1;
    const versionId = id('ver');
    let securityLabel: SecurityLabel = allFindings.some((finding) => finding.category === 'secret')
      ? 'restricted'
      : input.securityLabel || 'internal';
    const labels: SecurityLabel[] = ['public', 'internal', 'confidential', 'restricted'];
    if (existing && labels.indexOf(existing.security_label) > labels.indexOf(securityLabel)) securityLabel = existing.security_label;
    const language = input.language || parsed.language;

    transaction((tx) => {
      input.commit?.check();
      checkTarget();
      if (existing) {
        invalidateVerifiedSources(input.tenantId, documentId, 'SOURCE_CHANGED');
        const previousEvidence = `SELECT e.id FROM evidence e JOIN fragments f ON f.tenant_id=e.tenant_id AND f.id=e.fragment_id
          WHERE e.tenant_id=? AND e.document_id=?`;
        tx.prepare(`UPDATE materialized_pages SET stale=1,updated_at=? WHERE tenant_id=? AND stale=0 AND EXISTS
          (SELECT 1 FROM json_each(materialized_pages.evidence_ids_json) WHERE value IN (${previousEvidence}))`)
          .run(createdAt, input.tenantId, input.tenantId, documentId);
        tx.prepare(`UPDATE statements SET knowledge_status='deprecated',deprecation_reason='source_updated',superseded=1,superseded_at=?
          WHERE tenant_id=? AND knowledge_status NOT IN ('deprecated','superseded') AND EXISTS
          (SELECT 1 FROM json_each(statements.evidence_ids_json) WHERE value IN (${previousEvidence}))`)
          .run(createdAt, input.tenantId, input.tenantId, documentId);
        tx.prepare(`UPDATE relations SET status='deprecated',superseded=1,superseded_at=?,valid_to=COALESCE(valid_to,?)
          WHERE tenant_id=? AND (evidence_id IN (${previousEvidence}) OR EXISTS
            (SELECT 1 FROM json_each(CASE WHEN json_valid(verification_json) THEN verification_json ELSE '{}' END,'$.sources') proof WHERE json_extract(proof.value,'$.document_id')=?))`)
          .run(createdAt, createdAt, input.tenantId, input.tenantId, documentId, documentId);
        tx.prepare(`UPDATE context_packs SET expires_at='1970-01-01T00:00:00.000Z' WHERE tenant_id=? AND EXISTS
          (SELECT 1 FROM json_tree(context_packs.payload_json) WHERE key='document_id' AND value=?)`).run(input.tenantId, documentId);
      }
      tx.prepare(`INSERT OR IGNORE INTO collections (id, tenant_id, name, description, updated_at)
        VALUES (?, ?, ?, '', ?)`)
        .run(input.collectionId, input.tenantId, input.collectionId, createdAt);
      tx.prepare(`INSERT INTO documents
        (id, tenant_id, collection_id, project_id, title, source_type, mime_type, status, security_label, author,
         language, content_hash, current_version, summary, sensitivity_summary, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'upload', ?, 'published', ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET status = 'published', current_version = excluded.current_version,
          content_hash = excluded.content_hash, mime_type = excluded.mime_type,
          security_label = excluded.security_label, title = excluded.title, summary = excluded.summary,
          sensitivity_summary = excluded.sensitivity_summary, updated_at = excluded.updated_at`)
        .run(documentId, input.tenantId, input.collectionId, input.projectId || null, input.title, input.mimeType,
          securityLabel, input.author || input.principalId, language, contentHash, versionNumber, summaryOf(parsed.text),
          JSON.stringify(sensitivitySummary(allFindings)), createdAt, createdAt);
      tx.prepare(`INSERT INTO document_versions
        (id, tenant_id, document_id, version, content_hash, object_path, parser_id, parser_version,
         normalized_content, ocr_confidence, ocr_regions, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(versionId, input.tenantId, documentId, versionNumber, contentHash, objectPath, parsed.parserId, CURRENT_PARSER_VERSION,
          parsed.text, parsed.ocrConfidence, JSON.stringify(parsed.ocrRegions), createdAt);
      recordSourceProvenance({ tenantId: input.tenantId, documentId, versionId, principalId: input.principalId,
        actorKind: input.actingPrincipal?.agent ? 'agent' : input.provenance?.actorKind ?? (input.actingPrincipal ? 'human' : 'system'),
        contentOrigin: input.provenance?.contentOrigin, originalUrl: input.provenance?.originalUrl, derivedFrom: input.provenance?.derivedFrom });

      for (const [chunkIndex, chunk] of chunks.entries()) {
        const fragmentId = id('frg');
        const evidenceId = id('evd');
        const analyzed = morphAnalyzer.analyze(`${input.title} ${chunk.heading} ${chunk.content}`);
        const ngrams = ngramAnalyzer.analyze(`${input.title} ${chunk.content}`);
        tx.prepare(`INSERT INTO fragments
          (id, tenant_id, document_id, version_id, collection_id, project_id, ordinal, heading, content, token_count,
           location, language, security_label, analyzer_id, analyzer_version, vector_json, embedding_version, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`) 
          .run(fragmentId, input.tenantId, documentId, versionId, input.collectionId, input.projectId || null,
            chunk.ordinal, chunk.heading, chunk.content, chunk.content.split(/\s+/).length, chunk.location, language,
            securityLabel, morphAnalyzer.analyzerId, morphAnalyzer.version, JSON.stringify(buildVector(chunk.content)),
            CURRENT_EMBEDDING_VERSION, createdAt);
        tx.prepare(`INSERT INTO fragment_fts_morph
          (fragment_id, tenant_id, collection_id, security_label, title, heading, analyzed) VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(fragmentId, input.tenantId, input.collectionId, securityLabel, input.title, chunk.heading, analyzed.join(' '));
        tx.prepare(`INSERT INTO fragment_fts_ngram
          (fragment_id, tenant_id, collection_id, security_label, title, ngrams) VALUES (?, ?, ?, ?, ?, ?)`)
          .run(fragmentId, input.tenantId, input.collectionId, securityLabel, input.title, ngrams.join(' '));
        tx.prepare(`INSERT INTO evidence
          (id, tenant_id, document_id, fragment_id, quote, location, confidence, security_label, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(evidenceId, input.tenantId, documentId, fragmentId, chunk.content.slice(0, 700), chunk.location, parsed.ocrConfidence ?? 1, securityLabel, createdAt);
        for (const finding of chunkFindings[chunkIndex]) {
          tx.prepare(`INSERT INTO sensitivity_findings
            (id, tenant_id, document_id, fragment_id, category, pattern_name, masked_sample, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`) 
            .run(id('sen'), input.tenantId, documentId, fragmentId, finding.category, finding.patternName,
              finding.maskedSample, createdAt);
        }
      }

      const documentEntityId = stableId('ent', `${input.tenantId}:Document:${documentId}`);
      assertOntologyEntity(input.tenantId, {
        type: 'Document', name: input.title,
        properties: { document_id: documentId, collection_id: input.collectionId, project_id: input.projectId || null },
      });
      tx.prepare(`INSERT INTO entities
        (id, tenant_id, type, name, aliases_json, external_id, status, summary, project_id, security_label, evidence_id, created_at, updated_at)
        VALUES (?, ?, 'Document', ?, '[]', ?, 'published', ?, ?, ?, (SELECT id FROM evidence WHERE document_id = ? LIMIT 1), ?, ?)
        ON CONFLICT(id) DO UPDATE SET status = 'published', name = excluded.name, summary = excluded.summary,
          security_label = excluded.security_label, evidence_id = excluded.evidence_id, updated_at = excluded.updated_at`)
        .run(documentEntityId, input.tenantId, input.title, documentId, summaryOf(parsed.text), input.projectId || null,
          securityLabel, documentId, createdAt, createdAt);
      for (const alias of new Set([input.title, input.filename])) {
        tx.prepare('INSERT OR IGNORE INTO entity_aliases (tenant_id, entity_id, alias, normalized_alias) VALUES (?, ?, ?, ?)')
          .run(input.tenantId, documentEntityId, alias, alias.normalize('NFKC').toLocaleLowerCase().replace(/\s+/g, ''));
      }
      syncDocumentKnowledge(input.tenantId, documentId, !input.deferKnowledgePackSync);
      indexDocumentLinks(tx, input.tenantId, documentId, createdAt);
      reconcileDocumentOntologyRelations({ tenantId: input.tenantId, documentId, db: tx, invalidateCache: false });
      tx.prepare(`INSERT INTO outbox (id, tenant_id, event_type, aggregate_id, payload_json, created_at)
        VALUES (?, ?, 'document.indexed', ?, ?, ?)`) 
        .run(id('evt'), input.tenantId, documentId, JSON.stringify({ versionId, fragmentCount: chunks.length }), createdAt);
      emitSubscriptionNotifications(tx, {
        tenantId: input.tenantId,
        changeType: 'document.version.created',
        targetType: 'document',
        targetId: documentId,
        referenceType: 'document_version',
        referenceId: versionId,
        referenceLink: `pkp://document/${documentId}`,
        topicText: `${input.title} ${parsed.text}`,
        details: { version: versionNumber },
      });
      tx.prepare(`UPDATE collections SET document_count = (
        SELECT count(*) FROM documents WHERE collection_id = ? AND tenant_id = ? AND status <> 'deleted'), updated_at = ? WHERE id = ?`)
        .run(input.collectionId, input.tenantId, nowIso(), input.collectionId);
      tx.prepare("UPDATE jobs SET resource_id = ?, status = 'completed', stage = 'published', progress = 1, checkpoint_json = ?, updated_at = ? WHERE id = ?")
        .run(documentId, JSON.stringify({ documentId, versionId, fragmentCount: chunks.length }), nowIso(), jobId);
      input.commit?.record({documentId,versionId,jobId,status:'indexed',fragmentCount:chunks.length,contentHash});
    });
    invalidateSearchCache();
    return { documentId, versionId, jobId, status: 'indexed', fragmentCount: chunks.length, contentHash };
  } catch (error) {
    db.prepare("UPDATE jobs SET status = 'failed', stage = 'dead_letter', error = ?, updated_at = ? WHERE id = ?")
      .run(error instanceof Error ? error.message : String(error), nowIso(), jobId);
    throw error;
  } finally {
    releaseLane();
  }
}

export async function retryIngestJob(jobId: string, tenantId: string, principalId: string, accessScope?: EffectiveScope): Promise<IngestResult> {
  const db = getDb();
  const row = db.prepare("SELECT * FROM jobs WHERE id = ? AND tenant_id = ? AND job_type = 'ingest' AND status = 'failed'")
    .get(jobId, tenantId) as { checkpoint_json: string; attempts: number } | undefined;
  if (!row) throw new IngestError('JOB_NOT_RETRYABLE', '실패 상태의 수집 Job을 찾을 수 없습니다.', 409);
  const checkpoint = JSON.parse(row.checkpoint_json) as { callerManaged?: boolean; objectPath?: string; input?: Record<string, unknown> };
  if (checkpoint.callerManaged) throw new IngestError('JOB_CALLER_RETRY_REQUIRED', '원래 기본 자료 변경 화면에서 최신 내용을 확인하고 재시도하세요.',409);
  if (!checkpoint.objectPath || !checkpoint.input) throw new IngestError('JOB_CHECKPOINT_INCOMPLETE', '재시도에 필요한 원본과 Checkpoint가 없습니다.', 409);
  assertTenantActive(tenantId);
  if (accessScope && !AuthorizationService.canRead(accessScope, {
    tenantId, collectionId: String(checkpoint.input.collectionId),
    projectId: checkpoint.input.projectId ? String(checkpoint.input.projectId) : null,
    securityLabel: String(checkpoint.input.securityLabel || 'internal'),
  })) throw new IngestError('RESOURCE_NOT_FOUND', '요청한 리소스를 찾을 수 없습니다.', 404);
  const store = await objectStore();
  if (!store.exists(checkpoint.objectPath)) throw new IngestError('JOB_SOURCE_MISSING', 'Checkpoint가 가리키는 불변 원본을 찾을 수 없습니다.', 409);
  db.prepare("UPDATE jobs SET stage = 'retrying', attempts = attempts + 1, updated_at = ? WHERE id = ?").run(nowIso(), jobId);
  try {
    const input = checkpoint.input;
    const result = await ingestDocument({
      tenantId, principalId, documentId: input.documentId ? String(input.documentId) : undefined,
      expectedVersion: input.expectedVersion == null ? undefined : Number(input.expectedVersion),
      provenance: input.provenance as IngestInput['provenance'] || undefined,
      title: String(input.title), filename: String(input.filename), mimeType: String(input.mimeType),
      buffer: store.read(checkpoint.objectPath), collectionId: String(input.collectionId), projectId: input.projectId ? String(input.projectId) : undefined, accessScope,
      securityLabel: String(input.securityLabel || 'internal') as SecurityLabel, author: String(input.author || principalId),
      language: input.language ? String(input.language) : undefined, bulk: Boolean(input.bulk),
    });
    db.prepare("UPDATE jobs SET status = 'retried', stage = 'superseded', resource_id = ?, checkpoint_json = ?, updated_at = ? WHERE id = ?")
      .run(result.documentId, JSON.stringify({ ...checkpoint, retryJobId: result.jobId, result }), nowIso(), jobId);
    return result;
  } catch (error) {
    db.prepare("UPDATE jobs SET status = 'failed', stage = 'dead_letter', error = ?, updated_at = ? WHERE id = ?")
      .run(error instanceof Error ? error.message : String(error), nowIso(), jobId);
    throw error;
  }
}

function parseIdList(value: string): string[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

export interface DeleteDocumentCascadeInput {
  tenantId: string;
  documentId: string;
  principalId: string;
  correlationId: string;
  reason?: 'manual' | 'retention_expired';
}

export interface DeleteDocumentCascadeResult {
  documentId: string;
  status: 'deleted';
  reason: 'manual' | 'retention_expired';
  counts: {
    fragments: number;
    evidence: number;
    sensitivityFindings: number;
    statementsDeprecated: number;
    statementsUpdated: number;
    relationsDeprecated: number;
    pagesStaled: number;
  };
}

/** Applies the same source-deletion policy for an API deletion and retention expiry. */
export function deleteDocumentCascade(input: DeleteDocumentCascadeInput): DeleteDocumentCascadeResult {
  const db = getDb();
  const document = db.prepare(`SELECT id, collection_id, title, summary FROM documents
    WHERE tenant_id = ? AND id = ? AND status <> 'deleted'`).get(input.tenantId, input.documentId) as {
      id: string;
      collection_id: string;
      title: string;
      summary: string;
    } | undefined;
  if (!document) throw new IngestError('DOCUMENT_NOT_FOUND', 'Document is unavailable or already deleted.', 404);
  const legalHold = getActiveLegalHold(input.tenantId, 'document', input.documentId);
  if (legalHold) {
    recordLegalHoldBlock({
      tenantId: input.tenantId,
      targetType: 'document',
      targetId: input.documentId,
      holdId: legalHold.id,
      principalId: input.principalId,
      correlationId: input.correlationId,
      operation: input.reason === 'retention_expired' ? 'retention_sweep' : 'document_delete',
    });
    throw new IngestError('LEGAL_HOLD_ACTIVE', 'The document cannot be deleted while an active legal hold applies.', 409);
  }
  const reason = input.reason || 'manual';
  const deletedAt = nowIso();

  const result = transaction((tx): DeleteDocumentCascadeResult => {
    invalidateVerifiedSources(input.tenantId, input.documentId, 'SOURCE_DELETED');
    const version = tx.prepare(`SELECT id, version, normalized_content FROM document_versions
      WHERE tenant_id = ? AND document_id = ? ORDER BY version DESC LIMIT 1`)
      .get(input.tenantId, input.documentId) as { id: string; version: number; normalized_content: string } | undefined;
    const fragmentCount = Number((tx.prepare('SELECT count(*) AS count FROM fragments WHERE tenant_id = ? AND document_id = ?')
      .get(input.tenantId, input.documentId) as { count: number }).count);
    const evidenceRows = tx.prepare('SELECT id FROM evidence WHERE tenant_id = ? AND document_id = ?')
      .all(input.tenantId, input.documentId) as Array<{ id: string }>;
    // Retain ACL metadata, never deleted source text, so a curator can repair stale pages.
    tx.prepare(`INSERT OR IGNORE INTO deleted_evidence_access(tenant_id,evidence_id,document_id,evidence_label,fragment_label,deleted_at,version_id)
      SELECT e.tenant_id,e.id,e.document_id,e.security_label,f.security_label,?,f.version_id FROM evidence e
      JOIN fragments f ON f.tenant_id=e.tenant_id AND f.id=e.fragment_id WHERE e.tenant_id=? AND e.document_id=?`)
      .run(deletedAt,input.tenantId,input.documentId);
    const deletedEvidenceIds = new Set(evidenceRows.map((row) => row.id));
    const affectedIds = new Set<string>([input.documentId, ...deletedEvidenceIds]);
    const entities = tx.prepare("SELECT id FROM entities WHERE tenant_id = ? AND type = 'Document' AND external_id = ?").all(input.tenantId, input.documentId) as Array<{ id: string }>;
    entities.forEach((entity) => affectedIds.add(entity.id));
    const relations = tx.prepare('SELECT id, source_id, target_id, evidence_id, verification_json FROM relations WHERE tenant_id = ?').all(input.tenantId) as Array<{ id: string; source_id: string; target_id: string; evidence_id: string; verification_json: string | null }>;
    for (const relation of relations) if (affectedIds.has(relation.source_id) || affectedIds.has(relation.target_id) || structuredEvidenceIds(relation).some(evidenceId => affectedIds.has(evidenceId))) affectedIds.add(relation.id);
    const referencesDeletedSource = (value: unknown): boolean => {
      if (typeof value === 'string') return affectedIds.has(value) || value === `pkp://document/${input.documentId}` || value.startsWith(`pkp://document/${input.documentId}/`);
      if (Array.isArray(value)) return value.some(referencesDeletedSource);
      return Boolean(value && typeof value === 'object' && Object.values(value).some(referencesDeletedSource));
    };
    const packs = tx.prepare('SELECT id, payload_json FROM context_packs WHERE tenant_id = ?').all(input.tenantId) as Array<{ id: string; payload_json: string }>;
    for (const pack of packs) {
      if (referencesDeletedSource(JSON.parse(pack.payload_json))) tx.prepare('UPDATE context_packs SET expires_at = ? WHERE tenant_id = ? AND id = ?').run('1970-01-01T00:00:00.000Z', input.tenantId, pack.id);
    }


    let statementsDeprecated = 0;
    let statementsUpdated = 0;
    if (deletedEvidenceIds.size > 0) {
      const statements = tx.prepare('SELECT id, knowledge_status, evidence_ids_json FROM statements WHERE tenant_id = ?')
        .all(input.tenantId) as Array<{ id: string; knowledge_status: string; evidence_ids_json: string }>;
      for (const statement of statements) {
        const evidenceIds = parseIdList(statement.evidence_ids_json);
        const remaining = evidenceIds.filter((evidenceId) => !deletedEvidenceIds.has(evidenceId));
        if (remaining.length === evidenceIds.length) continue;
        // Keep source IDs for provenance and ACL review. Removing the last reference
        // would turn private source text into an unscoped statement/timeline entry.
        tx.prepare(`UPDATE statements SET knowledge_status='deprecated',deprecation_reason='source_deleted',superseded=1,superseded_at=?
          WHERE tenant_id=? AND id=?`).run(deletedAt, input.tenantId, statement.id);
        statementsDeprecated += 1;
        if (remaining.length) statementsUpdated += 1;
      }
    }

    let pagesStaled = 0;
    if (deletedEvidenceIds.size > 0) {
      const pages = tx.prepare("SELECT id, evidence_ids_json, stale FROM materialized_pages WHERE tenant_id = ? AND page_type IN ('wiki', 'faq')")
        .all(input.tenantId) as Array<{ id: string; evidence_ids_json: string; stale: number }>;
      for (const page of pages) {
        if (page.stale === 1 || !parseIdList(page.evidence_ids_json).some((evidenceId) => deletedEvidenceIds.has(evidenceId))) continue;
        tx.prepare('UPDATE materialized_pages SET stale = 1, updated_at = ? WHERE tenant_id = ? AND id = ?')
          .run(deletedAt, input.tenantId, page.id);
        pagesStaled += 1;
      }
    }

    const relationsDeprecated = Number(tx.prepare(`UPDATE relations SET status = 'deprecated',
      evidence_id = CASE WHEN verification_json IS NULL AND evidence_id IN (SELECT id FROM evidence WHERE tenant_id = ? AND document_id = ?) THEN NULL ELSE evidence_id END
      WHERE tenant_id = ? AND (evidence_id IN (SELECT id FROM evidence WHERE tenant_id = ? AND document_id = ?)
        OR source_id IN (SELECT id FROM entities WHERE tenant_id = ? AND type = 'Document' AND external_id = ?)
        OR target_id IN (SELECT id FROM entities WHERE tenant_id = ? AND type = 'Document' AND external_id = ?)
        OR EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(verification_json) THEN verification_json ELSE '{}' END,'$.sources') proof WHERE json_extract(proof.value,'$.document_id')=?))`)
      .run(input.tenantId, input.documentId, input.tenantId, input.tenantId, input.documentId,
        input.tenantId, input.documentId, input.tenantId, input.documentId, input.documentId).changes);
    refreshAutoEntityEvidence(tx, input.tenantId, [...deletedEvidenceIds], deletedAt);
    tx.prepare(`UPDATE entities SET status = 'deprecated', evidence_id = NULL, updated_at = ?
      WHERE tenant_id = ? AND external_id LIKE 'document-knowledge:%'
        AND evidence_id IN (SELECT id FROM evidence WHERE tenant_id = ? AND document_id = ?)`)
      .run(deletedAt, input.tenantId, input.tenantId, input.documentId);
    tx.prepare(`UPDATE entities SET evidence_id = NULL, updated_at = ?
      WHERE tenant_id = ? AND evidence_id IN (SELECT id FROM evidence WHERE tenant_id = ? AND document_id = ?)`)
      .run(deletedAt, input.tenantId, input.tenantId, input.documentId);
    tx.prepare("UPDATE entities SET status = 'deleted', evidence_id = NULL, updated_at = ? WHERE tenant_id = ? AND type = 'Document' AND external_id = ?")
      .run(deletedAt, input.tenantId, input.documentId);

    tx.prepare(`DELETE FROM fragment_fts_morph
      WHERE fragment_id IN (SELECT id FROM fragments WHERE tenant_id = ? AND document_id = ?)`)
      .run(input.tenantId, input.documentId);
    tx.prepare(`DELETE FROM fragment_fts_ngram
      WHERE fragment_id IN (SELECT id FROM fragments WHERE tenant_id = ? AND document_id = ?)`)
      .run(input.tenantId, input.documentId);
    const sensitivityFindings = Number(tx.prepare('DELETE FROM sensitivity_findings WHERE tenant_id = ? AND document_id = ?')
      .run(input.tenantId, input.documentId).changes);
    const evidence = Number(tx.prepare('DELETE FROM evidence WHERE tenant_id = ? AND document_id = ?')
      .run(input.tenantId, input.documentId).changes);
    tx.prepare('DELETE FROM fragments WHERE tenant_id = ? AND document_id = ?').run(input.tenantId, input.documentId);
    tx.prepare("UPDATE documents SET status = 'deleted', updated_at = ? WHERE tenant_id = ? AND id = ?")
      .run(deletedAt, input.tenantId, input.documentId);
    syncCollectionKnowledgePack(input.tenantId, document.collection_id);
    tx.prepare(`UPDATE collections SET document_count = (
      SELECT count(*) FROM documents WHERE tenant_id = ? AND collection_id = ? AND status <> 'deleted'
    ), updated_at = ? WHERE tenant_id = ? AND id = ?`)
      .run(input.tenantId, document.collection_id, deletedAt, input.tenantId, document.collection_id);

    const counts = {
      fragments: fragmentCount,
      evidence,
      sensitivityFindings,
      statementsDeprecated,
      statementsUpdated,
      relationsDeprecated,
      pagesStaled,
    };
    emitSubscriptionNotifications(tx, {
      tenantId: input.tenantId,
      changeType: 'document.deleted',
      targetType: 'document',
      targetId: input.documentId,
      referenceType: version ? 'document_version' : 'document',
      referenceId: version?.id || input.documentId,
      referenceLink: `pkp://document/${input.documentId}`,
      topicText: `${document.title} ${document.summary} ${version?.normalized_content || ''}`,
      details: { reason, ...(version ? { version: version.version } : {}) },
    });
    tx.prepare(`INSERT INTO outbox (id, tenant_id, event_type, aggregate_id, payload_json, created_at)
      VALUES (?, ?, 'document.deleted', ?, ?, ?)`)
      .run(id('evt'), input.tenantId, input.documentId, JSON.stringify({
        documentId: input.documentId,
        reason,
        policy: 'source-deletion@1.0.0',
        counts,
      }), deletedAt);
    appendAudit({
      tenantId: input.tenantId,
      principalId: input.principalId,
      action: 'document.delete',
      resourceType: 'document',
      resourceId: input.documentId,
      correlationId: input.correlationId,
      policyId: 'source-deletion',
      policyVersion: '1.0.0',
      details: { reason, counts },
    });
    return { documentId: input.documentId, status: 'deleted', reason, counts };
  });
  invalidateSearchCache();
  return result;
}

export interface RetentionSweepOptions {
  asOf?: string;
  tenantId?: string;
  principalId?: string;
  correlationId?: string;
}

export interface RetentionSweepResult {
  sweptAt: string;
  deleted: number;
  deletedCount: number;
  documentIds: string[];
  held: number;
  heldDocumentIds: string[];
  conversationsDeleted: number;
  conversationIds: string[];
  auditArtifactsDeleted: number;
}

export function runRetentionSweep(asOfOrOptions: string | RetentionSweepOptions = nowIso()): RetentionSweepResult {
  const options = typeof asOfOrOptions === 'string' ? { asOf: asOfOrOptions } : asOfOrOptions;
  const asOf = options.asOf || nowIso();
  const params: string[] = [];
  let tenantClause = '';
  if (options.tenantId) {
    tenantClause = ' AND tenant_id = ?';
    params.push(options.tenantId);
  }
  const rows = getDb().prepare(`SELECT id, tenant_id, created_at, retention_until FROM documents
    WHERE status <> 'deleted'${tenantClause}
    ORDER BY COALESCE(retention_until, created_at), id`).all(...params) as Array<{
      id: string;
      tenant_id: string;
      created_at: string;
      retention_until: string | null;
    }>;
  const documentIds: string[] = [];
  const heldDocumentIds: string[] = [];
  for (const row of rows) {
    const policy = tenantRetentionPolicy(row.tenant_id);
    const policyCutoff = new Date(Date.parse(asOf) - policy.documents.days * 24 * 60 * 60 * 1_000).toISOString();
    const expired = row.retention_until ? row.retention_until <= asOf : row.created_at <= policyCutoff;
    if (!expired) continue;
    if (getActiveLegalHold(row.tenant_id, 'document', row.id)) {
      heldDocumentIds.push(row.id);
      continue;
    }
    deleteDocumentCascade({
      tenantId: row.tenant_id,
      documentId: row.id,
      principalId: options.principalId || 'system:retention',
      correlationId: options.correlationId || id('trc'),
      reason: 'retention_expired',
    });
    documentIds.push(row.id);
  }
  const tenantIds = options.tenantId
    ? [options.tenantId]
    : (getDb().prepare("SELECT id FROM tenants WHERE status = 'active' ORDER BY id").all() as Array<{ id: string }>).map((row) => row.id);
  const conversationIds: string[] = [];
  let auditArtifactsDeleted = 0;
  for (const tenantId of tenantIds) {
    const correlationId = options.correlationId || id('trc');
    const conversations = sweepConversationRetention({
      tenantId,
      asOf,
      principalId: options.principalId || 'system:retention',
      correlationId,
    });
    conversationIds.push(...conversations.conversationIds);
    const audit = sweepAuditArtifactRetention({
      tenantId,
      asOf,
      principalId: options.principalId || 'system:retention',
      correlationId,
    });
    auditArtifactsDeleted += audit.deleted;
  }
  return {
    sweptAt: asOf,
    deleted: documentIds.length,
    deletedCount: documentIds.length,
    documentIds,
    held: heldDocumentIds.length,
    heldDocumentIds,
    conversationsDeleted: conversationIds.length,
    conversationIds,
    auditArtifactsDeleted,
  };
}

export type ReprocessScope = 'parser' | 'embedding' | 'ontology';

export interface ReprocessResult {
  scope: ReprocessScope;
  version: string;
  processed: number;
  skipped: number;
  resourceIds: string[];
  relationsCreated?: number;
  relationsUpdated?: number;
  relationsDeprecated?: number;
}

export async function reprocessDocuments(input: {
  tenantId: string;
  scope: ReprocessScope;
  version: string;
  collectionId?: string;
}): Promise<ReprocessResult> {
  const db = getDb();
  if (input.scope === 'parser') {
    const total = Number((db.prepare(`SELECT count(*) AS count FROM document_versions dv
      JOIN documents d ON d.id = dv.document_id AND d.tenant_id = dv.tenant_id
      WHERE dv.tenant_id = ? AND d.status <> 'deleted'`).get(input.tenantId) as { count: number }).count);
    const rows = db.prepare(`SELECT dv.id, dv.object_path, d.mime_type FROM document_versions dv
      JOIN documents d ON d.id = dv.document_id AND d.tenant_id = dv.tenant_id
      WHERE dv.tenant_id = ? AND d.status <> 'deleted' AND COALESCE(dv.parser_version, '') <> ?`)
      .all(input.tenantId, input.version) as Array<{ id: string; object_path: string; mime_type: string }>;
    const updates: Array<{ id: string; parsed: ParsedForIngest }> = [];
    for (const row of rows) {
      assertTenantActive(input.tenantId);
      const store = await objectStore();
      if (!store.exists(row.object_path)) throw new IngestError('JOB_SOURCE_MISSING', `Stored source is missing for version ${row.id}.`, 409);
      const parsed = await parseWithSelectiveOcr(path.basename(row.object_path), row.mime_type, store.read(row.object_path));
      if (!parsed.text) throw new IngestError('PARSER_EMPTY', `Reprocessing produced no text for version ${row.id}.`, 422);
      updates.push({ id: row.id, parsed });
    }
    transaction((tx) => {
      for (const update of updates) {
        const previous = tx.prepare('SELECT document_id,normalized_content FROM document_versions WHERE tenant_id=? AND id=?').get(input.tenantId, update.id);
        if (previous && previous.normalized_content !== update.parsed.text) invalidateVerifiedSources(input.tenantId, String(previous.document_id), 'SOURCE_REPARSED');
        tx.prepare(`UPDATE document_versions SET parser_id = ?, parser_version = ?, normalized_content = ?,
          ocr_confidence = ?, ocr_regions = ? WHERE tenant_id = ? AND id = ? AND COALESCE(parser_version, '') <> ?`)
          .run(update.parsed.parserId, input.version, update.parsed.text, update.parsed.ocrConfidence,
            JSON.stringify(update.parsed.ocrRegions), input.tenantId, update.id, input.version);
      }
    });
    if (updates.length) invalidateSearchCache();
    return { scope: input.scope, version: input.version, processed: updates.length, skipped: total - updates.length, resourceIds: updates.map((row) => row.id) };
  }

  if (input.scope === 'embedding') {
    const total = Number((db.prepare(`SELECT count(*) AS count FROM fragments f JOIN documents d ON d.id = f.document_id
      WHERE f.tenant_id = ? AND d.status <> 'deleted'`).get(input.tenantId) as { count: number }).count);
    const rows = db.prepare(`SELECT f.id, f.content FROM fragments f JOIN documents d ON d.id = f.document_id
      WHERE f.tenant_id = ? AND d.status <> 'deleted' AND COALESCE(f.embedding_version, '') <> ?`)
      .all(input.tenantId, input.version) as Array<{ id: string; content: string }>;
    transaction((tx) => {
      for (const row of rows) {
        tx.prepare(`UPDATE fragments SET vector_json = ?, embedding_version = ?
          WHERE tenant_id = ? AND id = ? AND COALESCE(embedding_version, '') <> ?`)
          .run(JSON.stringify(buildVector(row.content)), input.version, input.tenantId, row.id, input.version);
      }
    });
    if (rows.length) invalidateSearchCache();
    return { scope: input.scope, version: input.version, processed: rows.length, skipped: total - rows.length, resourceIds: rows.map((row) => row.id) };
  }

  const collectionFilter = input.collectionId ? ' AND collection_id = ?' : '';
  const queryArgs = input.collectionId ? [input.tenantId, input.collectionId] : [input.tenantId];
  const total = Number((db.prepare(`SELECT count(*) AS count FROM documents WHERE tenant_id = ? AND status <> 'deleted'${collectionFilter}`)
    .get(...queryArgs) as { count: number }).count);
  const rows = db.prepare(`SELECT id FROM documents WHERE tenant_id = ? AND status <> 'deleted'${collectionFilter} ORDER BY id`)
    .all(...queryArgs) as Array<{ id: string }>;
  let relationsCreated = 0;
  let relationsUpdated = 0;
  let relationsDeprecated = 0;
  for (const [index, row] of rows.entries()) {
    const result = transaction((tx) => {
      syncDocumentKnowledge(input.tenantId, row.id, false);
      return reconcileDocumentOntologyRelations({
        tenantId: input.tenantId, documentId: row.id, extractorVersion: input.version, db: tx, invalidateCache: false,
      });
    });
    relationsCreated += result.relationsCreated;
    relationsUpdated += result.relationsUpdated;
    relationsDeprecated += result.relationsDeprecated;
    if ((index + 1) % 10 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
  }
  if (rows.length || relationsCreated || relationsUpdated || relationsDeprecated) invalidateSearchCache();
  return {
    scope: input.scope, version: input.version, processed: rows.length, skipped: total - rows.length,
    resourceIds: rows.map((row) => row.id), relationsCreated, relationsUpdated, relationsDeprecated,
  };
}

export class IngestError extends Error {
  constructor(public readonly code: string, message: string, public readonly status: number) {
    super(message);
  }
}
