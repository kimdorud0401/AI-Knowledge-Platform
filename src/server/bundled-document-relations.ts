import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { DocumentPackManifest } from '../shared/document-packs.js';
import { referenceCollectionId, referencePacks } from '../shared/reference-packs.js';
import { rewriteBundledLinks } from './bundled-links.js';
import { config } from './config.js';

type Endpoint = { type: string; name: string };
interface Declaration { source: Endpoint; type: string; target: Endpoint; quote: string }
interface Entry { title: string; text: string; relations: Declaration[] }
export const SEMICONDUCTOR_COLLECTION_ID = 'col_semiconductor_processes';
const packKeys = new Map<string, string>(referencePacks.map(pack => [referenceCollectionId(pack.key), pack.key]));
packKeys.set(SEMICONDUCTOR_COLLECTION_ID, 'semiconductor-8-processes');
const cache = new Map<string, Entry[]>();

// Only bundled files maintained alongside the application can declare domain facts.
// A document or user-supplied import manifest cannot introduce a new declaration.
function entries(pack: string, collectionId: string): Entry[] {
  const directory = path.join(config.rootDir, 'packs', pack);
  const file = path.join(directory, 'document-relations.json');
  if (!existsSync(file)) return [];
  const declarations: Record<string, Declaration[]> = JSON.parse(readFileSync(file, 'utf8'));
  const manifest: DocumentPackManifest = JSON.parse(readFileSync(path.join(directory, 'document-pack.json'), 'utf8'));
  if (manifest.collection_id !== collectionId || manifest.mode !== 'import') return [];
  return manifest.documents.flatMap(doc => {
    const relations = declarations[doc.key];
    if (!doc.markdown || !Array.isArray(relations)) return [];
    const text = doc.markdown.trim();
    const body = text.replace(/^---\s*\n[\s\S]*?\n---\s*\n/u, '');
    return [{ title: doc.title, text, relations: relations.filter(item => {
      const { source, target, quote, type } = item || {};
      return typeof type === 'string' && typeof quote === 'string' && body.includes(quote)
        && [source, target].every(endpoint => endpoint?.type && endpoint.name && quote.includes(endpoint.name));
    }) }];
  });
}

export function bundledDocumentRelations(tenantId: string, doc: {
  collection_id: string; text: string; title: string; status: string;
}): Declaration[] {
  const pack = packKeys.get(doc.collection_id);
  if (!pack || !['published', 'approved', 'validated'].includes(doc.status)) return [];
  if (!cache.has(doc.collection_id)) cache.set(doc.collection_id, entries(pack, doc.collection_id));
  const entry = cache.get(doc.collection_id)!.find(item => item.title === doc.title &&
    (item.text === doc.text || rewriteBundledLinks(item.text, tenantId, pack, 'document') === doc.text));
  return entry?.relations || [];
}
