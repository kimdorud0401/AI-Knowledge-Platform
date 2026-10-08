import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'addons', 'ocr');
const manifest = JSON.parse(await fs.readFile(path.join(root, 'languages.json'), 'utf8'));
const destination = path.join(root, 'tessdata');
await fs.mkdir(destination, { recursive: true });
for (const [filename, expected] of Object.entries(manifest.files)) {
  const target = path.join(destination, filename);
  const digest = value => createHash('sha256').update(value).digest('hex');
  const existing = await fs.readFile(target).catch(() => null);
  if (existing && digest(existing) === expected) { console.log(`${filename}: verified`); continue; }
  const response = await fetch(`https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/${manifest.revision}/${filename}`, { signal: AbortSignal.timeout(60000) });
  if (!response.ok) throw new Error(`OCR_LANGUAGE_DOWNLOAD_FAILED: ${filename}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (digest(bytes) !== expected) throw new Error(`OCR_LANGUAGE_HASH_MISMATCH: ${filename}`);
  const temporary = `${target}.${process.pid}.tmp`;
  await fs.writeFile(temporary, bytes, { flag: 'wx' });
  await fs.rename(temporary, target);
  console.log(`${filename}: downloaded and verified`);
}
