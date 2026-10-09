/** Bounded, deterministic line merge. A text merge does not establish factual support. */
export interface MergeChunk {
  kind: 'unchanged' | 'current' | 'available' | 'both' | 'conflict';
  base: string;
  current: string;
  available: string;
  value?: string;
  id?: string;
}
export interface TextMerge { chunks: MergeChunk[]; conflicts: number; merged: string | null; coarse: boolean }
export type MergeResolution = { choice: 'current' | 'available' } | { choice: 'manual'; text: string };
interface Edit { start: number; end: number; lines: string[]; side: 'current' | 'available' }
const lines = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/gu) || [];
const MAX_CELLS = 2_000_000;

function edits(base: string[], next: string[], side: Edit['side']): { edits: Edit[]; coarse: boolean } {
  let prefix = 0, suffix = 0;
  while (prefix < base.length && prefix < next.length && base[prefix] === next[prefix]) prefix++;
  while (suffix < base.length - prefix && suffix < next.length - prefix && base[base.length - suffix - 1] === next[next.length - suffix - 1]) suffix++;
  const a = base.slice(prefix, base.length - suffix), b = next.slice(prefix, next.length - suffix);
  if (!a.length && !b.length) return { edits: [], coarse: false };
  if (!a.length || !b.length || (a.length + 1) * (b.length + 1) > MAX_CELLS) {
    return { edits: [{ start: prefix, end: base.length - suffix, lines: b, side }], coarse: Boolean(a.length && b.length) };
  }
  const width = b.length + 1, table = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) {
    table[i * width + j] = a[i] === b[j] ? table[(i + 1) * width + j + 1] + 1 : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
  }
  const result: Edit[] = [];
  let i = 0, j = 0, edit: Edit | undefined;
  const flush = () => { if (edit) result.push(edit); edit = undefined; };
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { flush(); i++; j++; continue; }
    edit ||= { start: prefix + i, end: prefix + i, lines: [], side };
    if (j < b.length && (i === a.length || table[i * width + j + 1] > table[(i + 1) * width + j])) edit.lines.push(b[j++]);
    else { i++; edit.end = prefix + i; }
  }
  flush(); return { edits: result, coarse: false };
}

export function threeWayMerge(baseText: string, currentText: string, availableText: string, namespace = 'text'): TextMerge {
  const same = (kind: MergeChunk['kind'], value: string): TextMerge => ({ chunks: [{ kind, base: baseText, current: currentText, available: availableText, value }], conflicts: 0, merged: value, coarse: false });
  if (currentText === availableText) return same(currentText === baseText ? 'unchanged' : 'both', currentText);
  if (currentText === baseText) return same('available', availableText);
  if (availableText === baseText) return same('current', currentText);
  const base = lines(baseText), left = edits(base, lines(currentText), 'current'), right = edits(base, lines(availableText), 'available');
  const pending = [...left.edits, ...right.edits].sort((a, b) => a.start - b.start || a.end - b.end || a.side.localeCompare(b.side));
  const chunks: MergeChunk[] = [];
  let cursor = 0, conflicts = 0;
  const unchanged = (end: number) => { if (end > cursor) { const value = base.slice(cursor, end).join(''); chunks.push({ kind: 'unchanged', base: value, current: value, available: value, value }); } };
  const render = (start: number, end: number, changes: Edit[]) => {
    let position = start; const result: string[] = [];
    for (const edit of changes) { result.push(...base.slice(position, edit.start), ...edit.lines); position = edit.end; }
    result.push(...base.slice(position, end)); return result.join('');
  };
  for (let index = 0; index < pending.length;) {
    const group = [pending[index++]], start = group[0].start;
    let end = group[0].end;
    // Adjacent replacements are independent. An insertion touching an edited boundary
    // is deliberately reviewed: its intended ordering cannot be inferred safely.
    while (index < pending.length) {
      const next = pending[index];
      if (!(next.start < end || next.start === start || next.start === end && (next.start === next.end || group.some(edit => edit.start === edit.end && edit.start === end)))) break;
      group.push(next); index++; end = Math.max(end, next.end);
    }
    unchanged(start);
    const original = base.slice(start, end).join(''), a = group.filter(edit => edit.side === 'current'), b = group.filter(edit => edit.side === 'available');
    const current = render(start, end, a), available = render(start, end, b);
    if (!a.length || !b.length || current === available) {
      chunks.push({ kind: !a.length ? 'available' : !b.length ? 'current' : 'both', base: original, current, available, value: a.length ? current : available });
    } else chunks.push({ kind: 'conflict', id: `${namespace}-${++conflicts}`, base: original, current, available });
    cursor = end;
  }
  unchanged(base.length);
  return { chunks, conflicts, merged: conflicts ? null : chunks.map(chunk => chunk.value).join(''), coarse: left.coarse || right.coarse };
}

/** Undefined denotes an unresolved conflict; an explicitly chosen empty manual text denotes deletion. */
export function resolveTextMerge(merge: TextMerge, resolutions: Record<string, MergeResolution>): string | undefined {
  const result: string[] = [];
  for (const chunk of merge.chunks) {
    if (chunk.kind !== 'conflict') { result.push(chunk.value!); continue; }
    const choice = resolutions[chunk.id!];
    if (!choice) return;
    result.push(choice.choice === 'manual' ? choice.text : chunk[choice.choice]);
  }
  return result.join('');
}
