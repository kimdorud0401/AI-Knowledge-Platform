import {getDb} from './db.js';

export const RELATION_CONTEXT_POLICY = 'relation-context@1.0.0';
const normalize = (text: string) => text.normalize('NFKC').replace(/\s+/gu, ' ').trim();
const assertionKey = (text: string) => normalize(text).replace(/[.。]$/u, '');

/** A title is part of the source, even when the parser does not put it in a fragment. */
// shortcut: title qualifiers use finite EN/KO patterns; broader title interpretation needs a semantic verifier.
export function qualifiedSourceTitle(title: string): boolean {
  return /[?？"“”「」『』]|\b(?:reject\w*|incorrect|false|obsolete|discontinued|retired|deprecated|draft|proposal|hypothetical|example|conditional|if|unless|only|never|not|previously|formerly|alleged\w*)\b|(?:기각|폐기|폐지|중단|오류|틀린|거짓|부정|가정|예시|조건|한해서|한정|초안|제안|과거|이전|아니다)/iu.test(title);
}

/**
 * Exact extraction can prove only a document made entirely of independent assertions.
 * Any unconsumed heading, paragraph or fragment needs whole-source semantic review.
 * Other assertions must be literal renderings of the same reviewed rule and known
 * entity names; candidates alone are never treated as facts.
 */
export function relationContextIndependent(tenantId: string, versionId: string, text: string, title: string,
  claim: string, template?: string): boolean {
  if (qualifiedSourceTitle(title)) return false;
  const assertions = new Set([assertionKey(claim)]);
  if (template) {
    const peers = getDb().prepare(`SELECT s.name AS subject,t.name AS object FROM ontology_relation_candidates c
      JOIN relations r ON r.tenant_id=c.tenant_id AND r.id=c.relation_id
      JOIN entities s ON s.tenant_id=r.tenant_id AND s.id=r.source_id
      JOIN entities t ON t.tenant_id=r.tenant_id AND t.id=r.target_id
      WHERE c.tenant_id=? AND c.version_id=? AND c.state<>'retired' LIMIT 501`).all(tenantId,versionId);
    if (peers.length > 500) return false;
    for (const peer of peers) assertions.add(assertionKey(template.replace('{subject}',()=>String(peer.subject)).replace('{object}',()=>String(peer.object))));
  }
  const parts = text.split(/\n+|(?<=[.!?。])\s+/u).map(assertionKey).filter(Boolean);
  return parts.length > 0 && parts.every(part => assertions.has(part));
}
