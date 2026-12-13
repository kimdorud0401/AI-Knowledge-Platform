import { expect, it } from 'vitest';
import type { Principal } from '../shared/types.js';
import { id } from './id.js';
import { applyOntologyPackImport, proposeOntologyExtension } from './ontology.js';

function fixture() {
  const tenantId = id('tenant'), collectionId = id('col'), pack = id('pack');
  const principal: Principal = {
    tenantId, principalId: 'author', displayName: 'Author', roles: ['employee', 'knowledge-curator'],
    collectionIds: [collectionId], projectIds: [], clearance: 'internal', locale: 'en',
  };
  return {
    propose: (changes: object) => proposeOntologyExtension(tenantId, principal, {
      scope_type: 'tenant', description: 'Update ontology rules', ...changes,
    }, id('trace')),
    save: (changes: object) => applyOntologyPackImport(tenantId, principal.principalId, pack, collectionId, changes, true),
  };
}

it('rejects a pack subclass inheriting disjoint tenant classes through separate branches', () => {
  const { propose, save } = fixture();
  propose({ classes: [{ name: 'Device', disjointWith: ['Person', 'Organization'] }, { name: 'Sensor', subClassOf: 'Device' }] });
  save({ classes: [{ name: 'Employee', subClassOf: 'Person' }] });
  expect(() => save({ classes: [{ name: 'Hybrid', subClassOf: ['Employee', 'Sensor'] }] }))
    .toThrow(/Hybrid.*disjoint/u);
});

it.each(['Missing', '', null, [], ['Person', 7], 'Device', 'Entity'].map(disjointWith => ({ disjointWith })))(
  'rejects an invalid disjointWith declaration %j before tenant approval', ({ disjointWith }) => {
    const { propose } = fixture();
    expect(() => propose({ classes: [{ name: 'Device', disjointWith }], change_kind: 'narrowing' }))
      .toThrow(/Device.*disjointWith/u);
  },
);

it.each([
  { minCount: -1 }, { maxCount: 0.5 }, { minCount: '1' }, { maxCount: null },
  { maxCount: Number.MAX_SAFE_INTEGER + 1 }, { minCount: 1, maxCount: 0 }, { acyclic: 'true' },
])('rejects an invalid relation rule %j during pack import', rule => {
  const { save } = fixture();
  expect(() => save({ relation_types: [{ name: 'MONITORS', ...rule }] })).toThrow(/MONITORS.*(minCount|maxCount|acyclic)/u);
});

it.each(['Missing', '', null, [], ['USES', 7], 'blocks'].map(conflictsWith => ({ conflictsWith })))(
  'rejects invalid conflictsWith %j before tenant approval', ({ conflictsWith }) => {
    const { propose } = fixture();
    expect(() => propose({ relation_types: [{ name: 'BLOCKS', conflictsWith }], change_kind: 'narrowing' }))
      .toThrow(/BLOCKS.*conflictsWith/u);
  },
);

it('preserves pack predicate conflicts when a tenant proposes removing the referenced relation', () => {
  const { propose, save } = fixture();
  propose({ relation_types: [{ name: 'ALLOWS', minCount: 0, maxCount: 0, acyclic: false }] });
  save({ relation_types: [{ name: 'BLOCKS', conflictsWith: ['allows', 'USES'] }] });
  expect(() => propose({ relation_types: ['ALLOWS'], change_kind: 'removal' })).toThrow(/BLOCKS.*conflictsWith.*ALLOWS/u);
});
