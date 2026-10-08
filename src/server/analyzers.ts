import { config } from './config.js';
import { localTesseractOcrAdapter } from './ocr-provider.js';

const koreanParticles = /(으로부터|에게서|에서는|으로는|까지는|이라면|이라도|부터|에게|에서|으로|로서|처럼|보다|까지|부터|은|는|이|가|을|를|의|에|와|과|도|만)$/u;

export interface TextAnalyzer {
  analyzerId: string;
  version: string;
  capabilities: { languages: string[]; offsets: boolean; compoundDecomposition: boolean };
  analyze(text: string, locale?: string): string[];
}

export interface OcrRegion {
  text: string;
  confidence: number;
  page?: number;
  boundingBox?: [number, number, number, number];
}

export interface OcrResult {
  text: string;
  regions: OcrRegion[];
}

export interface OcrAdapter {
  adapterId: string;
  version: string;
  recognize(input: { filename: string; mimeType: string; buffer: Buffer }): Promise<OcrResult>;
}

let builtinOcrInvocationCount = 0;

/** OCR must be installed explicitly; image bytes are never treated as evidence. */
export const builtinOcrAdapter: OcrAdapter = {
  adapterId: 'ocr-unconfigured',
  version: '1.0.0',
  async recognize() {
    builtinOcrInvocationCount += 1;
    throw new Error('OCR engine is not configured. Install a real OCR adapter before ingesting scanned documents.');
  },
};

export function getBuiltinOcrInvocationCount(): number {
  return builtinOcrInvocationCount;
}

let selectedOcrAdapter: OcrAdapter | undefined;
export function getOcrAdapter(): OcrAdapter { return selectedOcrAdapter || (config.ocr.adapter === 'tesseract' ? localTesseractOcrAdapter : builtinOcrAdapter); }
/** Trusted application startup integration; never accepts an HTTP-supplied adapter. */
export function selectOcrAdapter(adapter: OcrAdapter): () => void {
  const previous = selectedOcrAdapter;
  selectedOcrAdapter = adapter;
  return () => { if (selectedOcrAdapter === adapter) selectedOcrAdapter = previous; };
}

export function resetBuiltinOcrInvocationCount(): void {
  builtinOcrInvocationCount = 0;
}

export function normalizeText(text: string): string {
  return text
    .normalize('NFKC')
    .toLocaleLowerCase()
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[^\p{L}\p{N}._-]+/gu, ' ')
    .trim();
}

export const morphAnalyzer: TextAnalyzer = {
  analyzerId: 'paikp-ko-morph-lite',
  version: '1.0.0',
  capabilities: { languages: ['ko', 'en'], offsets: false, compoundDecomposition: true },
  analyze(text) {
    const words = normalizeText(text).split(/\s+/).filter(Boolean);
    const tokens = new Set<string>();
    for (const word of words) {
      tokens.add(word);
      const stem = word.replace(koreanParticles, '');
      if (stem.length > 1 && stem !== word) tokens.add(stem);
      if (/^[가-힣]{5,}$/u.test(stem)) {
        for (let size = 2; size <= 3; size += 1) {
          for (let i = 0; i <= stem.length - size; i += 1) tokens.add(stem.slice(i, i + size));
        }
      }
    }
    return [...tokens];
  },
};

export const ngramAnalyzer: TextAnalyzer = {
  analyzerId: 'paikp-ngram-23',
  version: '1.0.0',
  capabilities: { languages: ['*'], offsets: false, compoundDecomposition: false },
  analyze(text) {
    const compact = normalizeText(text).replace(/\s+/g, '');
    const tokens = new Set<string>();
    for (let size = 2; size <= 3; size += 1) {
      for (let i = 0; i <= compact.length - size; i += 1) tokens.add(compact.slice(i, i + size));
    }
    return [...tokens];
  },
};

export const analyzers = new Map<string, TextAnalyzer>([
  [morphAnalyzer.analyzerId, morphAnalyzer],
  [ngramAnalyzer.analyzerId, ngramAnalyzer],
]);

export function buildVector(text: string, dimensions = 192): number[] {
  const vector = new Array<number>(dimensions).fill(0);
  const tokens = [...morphAnalyzer.analyze(text), ...ngramAnalyzer.analyze(text).filter((_, index) => index % 3 === 0)];
  for (const token of tokens) {
    let hash = 2166136261;
    for (let i = 0; i < token.length; i += 1) {
      hash ^= token.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    const index = Math.abs(hash) % dimensions;
    vector[index] += hash % 2 === 0 ? 1 : -1;
  }
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0)) || 1;
  return vector.map((value) => Number((value / norm).toFixed(6)));
}

export function cosine(a: number[], b: number[]): number {
  const length = Math.min(a.length, b.length);
  let dot = 0;
  let aa = 0;
  let bb = 0;
  for (let i = 0; i < length; i += 1) {
    dot += a[i] * b[i];
    aa += a[i] * a[i];
    bb += b[i] * b[i];
  }
  return aa && bb ? dot / Math.sqrt(aa * bb) : 0;
}

export function ftsQuery(tokens: string[]): string {
  return tokens
    .filter((token) => token.length > 0)
    .slice(0, 16)
    .map((token) => `"${token.replaceAll('"', '""')}"`)
    .join(' OR ');
}
