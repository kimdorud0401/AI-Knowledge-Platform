import fs from 'node:fs/promises';
import path from 'node:path';
import { createWorker } from 'tesseract.js';

const [inputPath, languageDirectory, languages] = process.argv.slice(2);
if (!inputPath || !path.isAbsolute(languageDirectory || '') || !/^[a-z]{3}(?:_[a-z]+)?(?:\+[a-z]{3}(?:_[a-z]+)?){0,3}$/u.test(languages || '')) throw new Error('OCR_ARGUMENT_INVALID');
// Only a local absolute language directory is accepted; no CDN or working-directory cache.
await Promise.all(languages.split('+').map(code => fs.access(path.join(languageDirectory, `${code}.traineddata`))));
const worker = await createWorker(languages, 1, { langPath: languageDirectory, cacheMethod: 'none', gzip: false, logger: () => {} });
try {
  const { data } = await worker.recognize(await fs.readFile(inputPath), {}, { text: true, tsv: true });
  const regions = [];
  for (const line of (data.tsv || '').split('\n').slice(1)) {
    const columns = line.split('\t');
    if (columns[0] !== '5' || columns.length < 12) continue;
    const confidence = Number(columns[10]) / 100, text = columns.slice(11).join('\t').trim();
    const box = columns.slice(6, 10).map(Number);
    if (!text || !Number.isFinite(confidence) || confidence < 0 || confidence > 1 || box.some(value => !Number.isFinite(value) || value < 0)) continue;
    regions.push({ text, confidence, page: 1, boundingBox: box });
  }
  process.stdout.write(JSON.stringify({ text: data.text, regions }));
} finally { await worker.terminate(); }
