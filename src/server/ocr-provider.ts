import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { config } from './config.js';
import type { OcrAdapter, OcrResult } from './analyzers.js';

let active = 0;
let lastSuccessAt: string | null = null;
const addonPath = () => path.join(config.rootDir, 'addons', 'ocr');
const languagesValid = () => /^[a-z]{3}(?:_[a-z]+)?(?:\+[a-z]{3}(?:_[a-z]+)?){0,3}$/u.test(config.ocr.languages);
const exists = (filename: string) => fs.stat(filename).then(stat => stat.isFile(), () => false);

function run(binary: string, args: string[], timeout: number): Promise<string> {
  if (timeout <= 0) return Promise.reject(new Error('OCR_TIMEOUT'));
  const environment: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'LANG']) {
    if (process.env[key]) environment[key] = process.env[key];
  }
  environment.LANG = 'C'; environment.LC_ALL = 'C';
  return new Promise((resolve, reject) => {
    execFile(binary, args, { timeout, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024, windowsHide: true, env: environment, encoding: 'utf8' }, (error, stdout) => {
      if (error) reject(new Error(error.killed ? 'OCR_TIMEOUT' : 'OCR_ENGINE_FAILED'));
      else resolve(stdout);
    });
  });
}

async function assetsAvailable(): Promise<boolean> {
  if (!languagesValid()) return false;
  const files = [path.join(addonPath(), 'recognize.mjs'), path.join(addonPath(), 'node_modules', 'tesseract.js', 'package.json'),
    ...config.ocr.languages.split('+').map(language => path.join(config.ocr.languageDirectory, `${language}.traineddata`))];
  return (await Promise.all(files.map(exists))).every(Boolean);
}

type Readiness = { adapter: string; languages: string[]; images_available: boolean; scanned_pdf_available: boolean; last_success_at: string | null; message: string };
let readinessCache: { key: string; at: number; result: Readiness } | undefined;
/** Installation readiness is separate from the last successful real OCR operation. */
export async function getOcrReadiness(): Promise<Readiness> {
  const key = JSON.stringify(config.ocr);
  if (readinessCache?.key === key && Date.now() - readinessCache.at < 30000) return { ...readinessCache.result, last_success_at: lastSuccessAt };
  const installed = config.ocr.adapter === 'tesseract' && await assetsAvailable();
  let pdfAvailable = false;
  if (installed) {
    try { await Promise.all([run(config.ocr.pdfInfo, ['-v'], 3000), run(config.ocr.pdfRender, ['-v'], 3000)]); pdfAvailable = true; } catch { /* Images remain available. */ }
  }
  const result: Readiness = { adapter: config.ocr.adapter, languages: languagesValid() ? config.ocr.languages.split('+') : [],
    images_available: installed, scanned_pdf_available: installed && pdfAvailable, last_success_at: lastSuccessAt,
    message: !installed ? 'OCR을 설치하고 언어 자료와 서버 설정을 확인하세요.' : !pdfAvailable ? '이미지 OCR 준비 완료. 스캔 PDF에는 Poppler가 필요합니다.' : '이미지와 스캔 PDF를 로컬에서 처리할 수 있습니다.' };
  readinessCache = { key, at: Date.now(), result };
  return result;
}

export const localTesseractOcrAdapter: OcrAdapter = {
  adapterId: 'local-tesseract',
  get version() { return `6.0.1-${config.ocr.languages}`; },
  async recognize(input): Promise<OcrResult> {
    if (!await assetsAvailable()) throw new Error('OCR_ENGINE_NOT_INSTALLED');
    if (active >= config.ocr.concurrency) throw new Error('OCR_BUSY');
    if (!input.buffer.length || input.buffer.length > config.maxUploadBytes) throw new Error('OCR_INPUT_TOO_LARGE');
    const temporaryParent = await fs.realpath(os.tmpdir());
    if (active >= config.ocr.concurrency) throw new Error('OCR_BUSY');
    active++;
    let directory: string | undefined;
    const deadline = Date.now() + config.ocr.timeoutMs;
    try {
      directory = await fs.mkdtemp(path.join(temporaryParent, 'paikp-ocr-'));
      const pdf = input.mimeType === 'application/pdf' || path.extname(input.filename).toLowerCase() === '.pdf';
      const original = path.join(directory, pdf ? 'input.pdf' : 'input.image');
      await fs.writeFile(original, input.buffer);
      let pages = 1;
      if (pdf) {
        const info = await run(config.ocr.pdfInfo, [original], deadline - Date.now());
        pages = Number(info.match(/^Pages:\s+(\d+)\s*$/mu)?.[1]);
        if (!Number.isSafeInteger(pages) || pages < 1) throw new Error('OCR_PDF_PAGE_COUNT_INVALID');
        if (pages > config.ocr.maxPages) throw new Error('OCR_PAGE_LIMIT_EXCEEDED');
      }
      const result: OcrResult = { text: '', regions: [] }, texts: string[] = [];
      for (let page = 1; page <= pages; page++) {
        let image = original;
        if (pdf) {
          const output = path.join(directory, `page-${page}`);
          await run(config.ocr.pdfRender, ['-f', String(page), '-l', String(page), '-singlefile', '-scale-to', '2400', '-png', original, output], deadline - Date.now());
          image = `${output}.png`;
        }
        const stdout = await run(process.execPath, ['--max-old-space-size=256', path.join(addonPath(), 'recognize.mjs'), image, config.ocr.languageDirectory, config.ocr.languages], deadline - Date.now());
        const recognized = JSON.parse(stdout) as OcrResult;
        if (typeof recognized.text !== 'string' || !Array.isArray(recognized.regions) || recognized.text.length > 500000
          || recognized.regions.length > 50000 || recognized.regions.some(region => typeof region.text !== 'string' || !Number.isFinite(region.confidence)
            || region.confidence < 0 || region.confidence > 1 || !Array.isArray(region.boundingBox) || region.boundingBox.length !== 4
            || region.boundingBox.some(coordinate => !Number.isFinite(coordinate) || coordinate < 0))) throw new Error('OCR_RESULT_INVALID');
        texts.push(recognized.text.trim());
        result.regions.push(...recognized.regions.map(region => ({ ...region, page })));
        if (texts.reduce((sum, text) => sum + text.length, 0) > 1000000 || result.regions.length > 100000) throw new Error('OCR_OUTPUT_TOO_LARGE');
        if (pdf) await fs.unlink(image);
      }
      result.text = texts.join('\n\n').trim();
      if (!result.text || !result.regions.length) throw new Error('OCR_TEXT_NOT_FOUND');
      lastSuccessAt = new Date().toISOString();
      return result;
    } finally {
      active--;
      if (directory) {
        const resolved = await fs.realpath(directory);
        if (path.dirname(resolved) === temporaryParent && path.basename(resolved).startsWith('paikp-ocr-')) await fs.rm(resolved, { recursive: true, force: true });
      }
    }
  },
};
