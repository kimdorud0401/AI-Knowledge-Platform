import { createElement, type ReactNode } from 'react';
import type { ResourceTarget } from '../resource-drawer';

/** Render the reference Wiki's Markdown subset with React escaping and explicit link protocols. */
export function WikiMarkdown({ text, onOpen }: { text: string; onOpen: (target: ResourceTarget) => void }) {
  const inline = (value: string): ReactNode[] => value.split(/(\[[^\]\n]+\]\([^\s)]+\)|\*\*[^*\n]+\*\*)/gu).map((part, index) => {
    if (part.startsWith('**') && part.endsWith('**')) return <strong key={index}>{part.slice(2, -2)}</strong>;
    const link = /^\[([^\]]+)\]\(([^)]+)\)$/u.exec(part);
    if (!link) return part;
    const [, title, uri] = link;
    const internal = /^pkp:\/\/(wiki|document)\/([A-Za-z0-9_-]+)$/u.exec(uri);
    if (internal) return <button type="button" className="wiki-inline-link" key={index}
      onClick={() => onOpen({ type: internal[1] as 'wiki' | 'document', id: internal[2], title })}>{title}</button>;
    if (/^https?:\/\//iu.test(uri)) return <a key={index} href={uri} target="_blank" rel="noopener noreferrer">{title}</a>;
    return <span key={index}>{title}</span>;
  });
  const content = text.replace(/^---\s*\r?\n[\s\S]*?\r?\n---\s*(?:\r?\n|$)/u, '').trim();
  return <div className="wiki-article">{content.split(/\r?\n\s*\r?\n/u).map((block, index) => {
    const lines = block.split(/\r?\n/u);
    const heading = /^(#{1,6})\s+(.+)$/u.exec(block);
    if (heading) return createElement(`h${Math.min(6, heading[1].length + 1)}`, { key: index }, inline(heading[2]));
    if (lines.every((line) => /^[-*]\s+/u.test(line))) return <ul key={index}>{lines.map((line, i) => <li key={i}>{inline(line.replace(/^[-*]\s+/u, ''))}</li>)}</ul>;
    if (lines.every((line) => /^\d+\.\s+/u.test(line))) return <ol key={index}>{lines.map((line, i) => <li key={i}>{inline(line.replace(/^\d+\.\s+/u, ''))}</li>)}</ol>;
    return <p key={index}>{inline(block)}</p>;
  })}</div>;
}
