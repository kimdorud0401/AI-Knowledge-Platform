export function normalizeOntologyPhrase(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase().replace(/[_.\-/]+/gu, ' ').replace(/\s+/gu, ' ').trim();
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

export const particle = '(?:으로부터|에게서|에서는|으로는|까지는|이라면|이라도|부터|에게|에서|으로|로서|처럼|보다|까지|은|는|이|가|을|를|의|에|와|과|도|만|로)';

export function phrasePattern(term: string): RegExp | undefined {
  const cleaned = normalizeOntologyPhrase(term);
  if (cleaned.length < 2 || cleaned.length > 200) return undefined;
  const body = cleaned.split(' ').map(escapeRegex).join('[\\s._/-]+');
  const hangul = /[\p{Script=Hangul}]/u.test(cleaned);
  const end = hangul
    ? `${particle}?(?=$|[^\\p{L}\\p{N}])`
    : '(?![\\p{L}\\p{N}_])';
  try { return new RegExp(`(?<![\\p{L}\\p{N}_])${body}${end}`, 'iu'); } catch { return undefined; }
}
