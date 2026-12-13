import { stableId } from './id.js';

/** Seed and compare against the exact same tenant-specific rendition of bundled Markdown. */
export function rewriteBundledLinks(markdown: string, tenantId: string, pack: string, kind: 'document' | 'wiki',
  check?: (packKey: string, key: string) => void): string {
  return markdown.replace(/\]\((?:\.\/|\.\.\/([a-z0-9-]+)\/)([a-z0-9-]+)\.md\)/gu,
    (_link, crossPack: string | undefined, key: string) => {
      const packKey = crossPack || pack;
      check?.(packKey, key);
      return `](pkp://${kind}/${stableId(kind === 'wiki' ? 'page' : 'doc', `${tenantId}:${packKey}:${key}`)})`;
    });
}
