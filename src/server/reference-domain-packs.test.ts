import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { referenceCollectionId, referenceOntologyState, referencePacks } from '../shared/reference-packs.js';
import { ensureAutomaticOntology } from './automatic-knowledge.js';
import { AuthorizationService } from './authz.js';
import { ingestDocument } from './ingest.js';
import { inferRelations } from './ontology-inference.js';
import { config } from './config.js';
import { getDb } from './db.js';
import { id, nowIso } from './id.js';
import { getEffectiveOntology, validateOntologyPayload } from './ontology.js';

describe.each([
  ['knowledge-organization', 'ClassificationScheme', 'scheme_version', '2026.1', 2026, 'INCLUDES_CATEGORY', 'ClassificationCategory'],
  ['economics-industry', 'EconomicIndicator', 'base_year', 2020, 2020.5, 'TRACKS_SECTOR', 'IndustrySector'],
  ['human-psychology', 'PsychologicalScale', 'item_count', 12, '12', 'MEASURES_CONSTRUCT', 'PsychologicalConstruct'],
  ['modern-philosophy', 'PhilosophicalArgument', 'premises', ['모든 사람은 죽는다'], '결론', 'ARGUES_FOR_THESIS', 'PhilosophicalThesis'],
  ['korean-history', 'KoreanHistoricalReform', 'promulgation_year', 1894, '갑오년', 'AMENDS_INSTITUTION', 'KoreanHistoricalInstitution'],
] as const)('%s', (key, type, property, valid, invalid, predicate, targetType) => {
  const tenant = id('tenant'), collection = referenceCollectionId(key);
  const pack = referencePacks.find(item => item.key === key)!;
  let packId: string;

  beforeAll(() => {
    getDb().prepare('INSERT INTO collections (id,tenant_id,name,updated_at) VALUES (?,?,?,?)')
      .run(collection, tenant, pack.name, nowIso());
    packId = ensureAutomaticOntology(tenant, collection)!;
  });

  it('activates the published domain definitions and checks typed subtype properties', () => {
    const published = JSON.parse(readFileSync(join(config.rootDir, 'packs', key, 'ontology-pack.json'), 'utf8'));
    expect(published.collection_id).toBe(collection);
    expect(published.state).toEqual(referenceOntologyState(pack));
    const active = getEffectiveOntology(tenant, packId);
    for (const kind of ['classes', 'properties', 'relation_types'] as const) {
      expect(active[kind]).toEqual(expect.arrayContaining(published.state[kind]));
    }
    expect(active.classes).toContainEqual(expect.objectContaining({ name: type, subClassOf: pack.concept }));
    const validate = (value: unknown) => validateOntologyPayload(tenant,
      { entity: { type, name: '예시', properties: { [property]: value } } }, packId);
    expect(validate(valid)).toEqual({ valid: true, errors: [] });
    expect(validate(invalid).valid).toBe(false);
  });

  it(`checks which ${targetType} a ${type} links to and requires an evidence reference`, () => {
    const entity = (kind: string) => {
      const key = id('ent');
      getDb().prepare('INSERT INTO entities (id,tenant_id,type,name,security_label,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
        .run(key, tenant, kind, kind, 'public', nowIso(), nowIso());
      return key;
    };
    const source = entity(type), target = entity(targetType);
    const check = (source_id: string, target_id: string, evidence_id?: string) => validateOntologyPayload(tenant,
      { relation: { type: predicate, source_id, target_id, evidence_id } }, packId);
    expect(check(source, target, 'evidence-1').valid).toBe(true);
    expect(check(target, source, 'evidence-1').valid).toBe(false);
    expect(check(source, target).valid).toBe(false);
    expect(check(source, target, '  ').valid).toBe(false);
  });

  it('infers strict inclusion and mutual contrast without propagating prerequisites or causation', async () => {
    const scope = AuthorizationService.resolveScope({ tenantId: tenant, principalId: 'reader', displayName: 'Reader',
      roles: ['employee'], collectionIds: [collection], projectIds: [], clearance: 'internal', locale: 'en' });
    const doc = await ingestDocument({ tenantId: tenant, principalId: 'reader', collectionId: collection,
      filename: 'concepts.md', mimeType: 'text/markdown', title: '분류 예시',
      buffer: Buffer.from('A는 B의 하위 개념이며 B는 C의 하위 개념이다. A는 B를, B는 C를 전제로 한다. D는 A와 대조된다.') });
    const db = getDb();
    const evidence = String(db.prepare('SELECT id FROM evidence WHERE document_id=?').get(doc.documentId)!.id);
    const [a,b,c,d] = ['A','B','C','D'].map(name => {
      const key = id('ent');
      db.prepare(`INSERT INTO entities (id,tenant_id,type,name,evidence_id,security_label,created_at,updated_at)
        VALUES (?,?,?,?,?,'internal',?,?)`).run(key, tenant, type, name, evidence, nowIso(), nowIso());
      return key;
    });
    function link(from: string, to: string, relation: string) {
      db.prepare(`INSERT INTO relations (id,tenant_id,source_id,target_id,type,label,confidence,status,extractor_version,evidence_id,created_at)
        VALUES (?,?,?,?,?,?,1,'approved','manual',?,?)`).run(id('rel'), tenant, from, to, relation, relation, evidence, nowIso());
    }
    for (const relation of ['NARROWER_THAN_CONCEPT', 'REQUIRES_CONCEPT']) {
      link(a,b,relation);
      link(b,c,relation);
    }
    link(d,a,'CONTRASTS_WITH_CONCEPT');
    const inferred = inferRelations(scope, a, packId).items.filter(item => item.rule !== 'direct');
    expect(inferred).toHaveLength(2);
    expect(inferred).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'NARROWER_THAN_CONCEPT', rule: 'transitive', target_id: c }),
      expect.objectContaining({ type: 'CONTRASTS_WITH_CONCEPT', rule: 'symmetric', target_id: d }),
    ]));
  });
});
