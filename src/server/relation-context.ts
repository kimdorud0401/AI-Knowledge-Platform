import {getDb} from './db.js';

export const RELATION_CONTEXT_POLICY = 'relation-context@1.1.0';
const normalize = (text: string) => text.normalize('NFKC').replace(/\s+/gu, ' ').trim();
const assertionKey = (text: string) => normalize(text).replace(/[.。]$/u, '');

// These complete labels only identify the kind of record. Unknown or expanded
// titles require semantic review even if the body is an exact assertion.
const recordLabels = new Set(['source','inventory','dependencies','topology','restricted topology','separate collection topology',
  '원문','검증 원문','운영 원문']);

export function qualifiedSourceTitle(title: string): boolean {
  const label = normalize(title);
  return !recordLabels.has(label.toLowerCase()) && !/^(?:독립된 )?(?:첫|두|세|네|다섯|\d+) 번째 기록$/u.test(label);
}

function independentTitle(tenantId: string, versionId: string, title: string, claimKey: string): boolean {
  if (assertionKey(title) === claimKey || !qualifiedSourceTitle(title)) return true;
  // A platform ID after a record label must identify the actual uploader of this version.
  const tagged = /^(.+) ([a-z][a-z0-9_]*_[a-f0-9]{20})$/u.exec(title);
  return !!tagged && recordLabels.has(tagged[1].toLowerCase()) && !!getDb().prepare(
    'SELECT 1 FROM source_provenance WHERE tenant_id=? AND version_id=? AND ingested_by=?'
  ).get(tenantId,versionId,tagged[2]);
}

// Topology labels can use identifiers from this exact pair of endpoints. Every
// variable part must match a complete identifier or component, never free prose.
function endpointTitle(title: string, subject: string, object: string): boolean {
  if (title === subject || title === object) return true;
  const from = subject.split(' ').at(-1)!, to = object.split(' ').at(-1)!;
  if (/^[A-Z]-[A-Z]$/u.test(title)) return title === `${from}-${to}`;
  const component = (id: string) => id.split(/(?=[A-Z])/u)[0];
  const dependency = /^([A-Z][a-z0-9]+) (?:application |compute )?dependency$/u.exec(title);
  if (dependency) return component(from) === dependency[1] && component(to) === dependency[1];
  const endpoint = /^([A-Z][a-z0-9]+) endpoint in ([a-z0-9]+)$/u.exec(title);
  return !!endpoint && from === endpoint[1] && component(to).toLowerCase() === endpoint[2];
}

/**
 * Exact extraction can prove only a document made entirely of independent assertions.
 * Any unconsumed heading, paragraph or fragment needs whole-source semantic review.
 * Other assertions must be literal renderings of the same reviewed rule and known
 * entity names; candidates alone are never treated as facts.
 */
export function relationContextIndependent(tenantId: string, versionId: string, text: string, title: string,
  claim: string, template?: string): boolean {
  const label = normalize(title), key = assertionKey(claim);
  let titleChecked = independentTitle(tenantId,versionId,label,key);
  const assertions = new Set([key]);
  if (template) {
    const peers = getDb().prepare(`SELECT s.name AS subject,t.name AS object FROM ontology_relation_candidates c
      JOIN relations r ON r.tenant_id=c.tenant_id AND r.id=c.relation_id
      JOIN entities s ON s.tenant_id=r.tenant_id AND s.id=r.source_id
      JOIN entities t ON t.tenant_id=r.tenant_id AND t.id=r.target_id
      WHERE c.tenant_id=? AND c.version_id=? AND c.state<>'retired' LIMIT 501`).all(tenantId,versionId);
    if (peers.length > 500) return false;
    for (const peer of peers) {
      const subject = String(peer.subject), object = String(peer.object);
      const assertion = assertionKey(template.replace('{subject}',()=>subject).replace('{object}',()=>object));
      assertions.add(assertion);
      if (!titleChecked && assertion === key) titleChecked = endpointTitle(label,subject,object);
    }
  }
  if (!titleChecked) return false;
  const parts = text.split(/\n+|(?<=[.!?。])\s+/u).map(assertionKey).filter(Boolean);
  return parts.length > 0 && parts.every(part => assertions.has(part));
}
