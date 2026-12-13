import { expect, it } from 'vitest';
import type { Principal } from '../shared/types.js';
import { id } from './id.js';
import { applyOntologyPackImport, getEffectiveOntology, proposeOntologyExtension } from './ontology.js';

function fixture() {
  const tenantId = id('tenant'), collectionId = id('col'), pack = id('pack');
  const principal: Principal = {
    tenantId, principalId: 'author', displayName: 'Author', roles: ['employee', 'knowledge-curator'],
    collectionIds: [collectionId], projectIds: [], clearance: 'internal', locale: 'en',
  };
  return {
    relations: () => getEffectiveOntology(tenantId, pack).relation_types,
    propose: (changes: object) => proposeOntologyExtension(tenantId, principal, {
      scope_type: 'tenant', description: 'Update ontology rules', ...changes,
    }, id('trace')),
    save: (changes: object) => applyOntologyPackImport(tenantId, principal.principalId, pack, collectionId, changes, true),
  };
}

it.each([{ symmetric: 'false' }, { symmetric: null }, { transitive: 1 }, { transitive: [] }])(
  'rejects non-boolean inference flags %j before tenant approval', rule => {
    const { propose } = fixture();
    expect(() => propose({ relation_types: [{ name: 'LINKS', ...rule }], change_kind: 'narrowing' }))
      .toThrow(/LINKS.*(symmetric|transitive)/u);
  },
);

it.each(['Missing', ' ', null, ['USES'], 'linked_by'].map(inverseOf => ({ inverseOf })))(
  'requires a single distinct declared inverseOf predicate %j', ({ inverseOf }) => {
    const { propose } = fixture();
    expect(() => propose({ relation_types: [{ name: 'LINKED_BY', inverseOf }], change_kind: 'narrowing' }))
      .toThrow(/LINKED_BY.*inverseOf/u);
  },
);

it.each([
  null, 'USES', [], ['USES'], ['USES', 'USES', 'USES'], ['USES', 1], [' ', 'USES'],
  ['MISSING', 'USES'], ['USES', 'MISSING'],
].map(propertyChain => ({ propertyChain })))(
  'requires two declared propertyChain predicates %j during pack import', ({ propertyChain }) => {
    const { save } = fixture();
    expect(() => save({ relation_types: [{ name: 'LINKS', propertyChain }] })).toThrow(/LINKS.*propertyChain/u);
  },
);

it('preserves ordered and repeated chain steps and protects their tenant predicates from removal', () => {
  const { propose, save, relations } = fixture();
  propose({ relation_types: ['PARENT_OF'] });
  const rules = [
    { name: 'GRANDPARENT_OF', propertyChain: ['parent_of', 'parent_of'] },
    { name: 'RELATED_TO', propertyChain: ['parent_of', 'sibling_of'], symmetric: true, transitive: false },
    { name: 'SIBLING_OF', symmetric: true },
    { name: 'CHILD_OF', inverseOf: 'parent_of' },
  ];
  save({ relation_types: rules });
  expect(relations()).toEqual(expect.arrayContaining(rules));
  expect(() => propose({ relation_types: ['Parent_Of'], change_kind: 'removal' }))
    .toThrow(/GRANDPARENT_OF.*propertyChain.*PARENT_OF/u);
});
