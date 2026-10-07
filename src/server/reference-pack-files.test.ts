import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateDocumentPack } from './document-packs.js';
import { assertOntologyState } from './ontology.js';
import { config } from './config.js';

describe('checked-in reference pack assets', () => {
  it.each([
    ['world-classics', 'document-pack.json', 100],
    ['world-history', 'document-pack.json', 100],
    ['ancient-philosophy', 'document-pack.json', 50],
    ['semiconductor-8-processes', 'document-pack.json', 15],
    ['semiconductor-8-processes', 'advanced-document-pack.json', 14],
  ])('validates %s/%s against its Markdown sources and local links', (folder, file, count) => {
    const packPath = path.resolve(config.rootDir, 'packs', String(folder), String(file));
    const pack = validateDocumentPack(JSON.parse(fs.readFileSync(packPath, 'utf8')));
    expect(pack.mode).toBe('import');
    expect(pack.documents).toHaveLength(Number(count));
    const sourceDir = path.resolve(config.rootDir, 'docs/wiki', String(folder));
    for (const doc of pack.documents) {
      const source = fs.readFileSync(path.join(sourceDir, `${doc.key}.md`), 'utf8');
      expect(doc.markdown?.trim().replaceAll('\r\n', '\n'), doc.key)
        .toBe(source.trim().replaceAll('\r\n', '\n'));
      expect(source, `${doc.key}: source citation`).toMatch(/https:\/\//u);
      for (const match of source.matchAll(/\]\(\.\/([^\s)#]+)(?:#[^\s)]*)?\)/gu)) {
        const target = path.resolve(sourceDir, match[1]);
        expect(target.startsWith(`${sourceDir}${path.sep}`), `${doc.key}: ${match[1]}`).toBe(true);
        expect(fs.existsSync(target), `${doc.key}: ${match[1]}`).toBe(true);
      }
    }
  });

  it('validates the semiconductor ontology definitions before import', () => {
    const pack = JSON.parse(fs.readFileSync(path.resolve(config.rootDir,
      'packs/semiconductor-8-processes/ontology-pack.json'), 'utf8'));
    expect(pack.format).toBe('ontology-definition-pack@1');
    expect(() => assertOntologyState(pack.state)).not.toThrow();
  });
});
