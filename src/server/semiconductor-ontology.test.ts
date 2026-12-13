import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { getDb } from './db.js';
import { id, nowIso } from './id.js';
import { applyOntologyPackImport, validateOntologyPayload } from './ontology.js';

function fixture() {
  const pack = JSON.parse(readFileSync('packs/semiconductor-8-processes/ontology-pack.json', 'utf8'));
  const tenant = id('tenant'), packageId = id('pack');
  applyOntologyPackImport(tenant, 'curator', packageId, pack.collection_id, pack.state, true);
  const validate = (type: string, properties: Record<string, unknown>) =>
    validateOntologyPayload(tenant, { entity: { type, name: '표본', properties } }, packageId);
  function endpoint(type: string, name: string) {
    const key = id('entity');
    getDb().prepare('INSERT INTO entities(id,tenant_id,type,name,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)')
      .run(key, tenant, type, name, 'draft', nowIso(), nowIso());
    return key;
  }
  const relation = (type: string, source_id: string, target_id: string) =>
    validateOntologyPayload(tenant, { relation: { type, source_id, target_id } }, packageId);
  return { validate, endpoint, relation };
}

it('keeps a CD-SEM reading together with its unit and nonnegative uncertainty', () => {
  const { validate } = fixture();
  const reading = { measurement_value: 12.5, measurement_unit: 'nm' };
  expect(validate('MetrologyResult', { ...reading, measurement_uncertainty: 0.2 })).toEqual({ valid: true, errors: [] });
  for (const invalid of [
    { measurement_value: 12.5 }, { measurement_unit: 'nm' }, { measurement_uncertainty: 0.2 },
    { ...reading, measurement_value: '12.5' }, { ...reading, measurement_unit: ' ' },
    { ...reading, measurement_uncertainty: -0.2 },
  ]) {
    expect(validate('MetrologyResult', invalid).valid, JSON.stringify(invalid)).toBe(false);
  }
});

it('checks thickness and electrical readings against compatible units', () => {
  const { validate } = fixture();
  const thickness = { measurand: 'film_thickness', measurement_value: 10, measurement_unit: 'nm' };
  const leakage = { measurand: 'leakage_current', measurement_value: -2, measurement_unit: 'nA' };
  for (const reading of [thickness, leakage]) {
    expect(validate('MetrologyResult', reading)).toEqual({ valid: true, errors: [] });
  }
  expect(validate('MetrologyResult', { ...leakage, measurement_unit: 'nm' }).valid).toBe(false);
  expect(validate('MetrologyResult', { ...thickness, measurement_value: -1 }).valid).toBe(false);
});

it('accepts wafer-sort yield as an inclusive fraction and rejects percentage numbers', () => {
  const { validate } = fixture();
  for (const yield_fraction of [0, 0.95, 1]) {
    expect(validate('YieldMetric', { yield_fraction }).valid).toBe(true);
  }
  for (const yield_fraction of [-0.01, 1.01, 95, '95%']) {
    expect(validate('YieldMetric', { yield_fraction }).valid).toBe(false);
  }
});

it('distinguishes what EDS can detect from a specific test result and a documented defect', () => {
  const { endpoint, relation } = fixture();
  const method = endpoint('TestMethod', 'EDS');
  const result = endpoint('TestResult', 'fail bin');
  const category = endpoint('ProcessDefect', '브리지 결함');
  const defect = endpoint('ObservedDefect', '단면에서 확인한 브리지');
  expect(relation('DETECTS_DEFECT', method, category).valid).toBe(true);
  expect(relation('PRODUCES_TEST_RESULT', method, result).valid).toBe(true);
  expect(relation('OBSERVED_DEFECT', result, defect).valid).toBe(true);
  expect(relation('DEFECT_OF_TYPE', defect, category).valid).toBe(true);
  expect(relation('OBSERVED_DEFECT', method, defect).valid).toBe(false);
  expect(relation('OBSERVED_DEFECT', result, category).valid).toBe(false);
  expect(relation('DETECTS_DEFECT', method, defect).valid).toBe(false);
});

it('keeps repeated production operations separate from the eight teaching categories', () => {
  const { validate, endpoint, relation } = fixture();
  const photo = endpoint('RouteOperation', '포토 작업');
  const etch = endpoint('RouteOperation', '식각 작업');
  const family = endpoint('ProcessStage', '식각 공정군');
  expect(validate('RouteOperation', { stage_order: 4 }).valid).toBe(false);
  expect(relation('HAS_STAGE', etch, family).valid).toBe(true);
  expect(relation('NEXT_OPERATION', photo, etch).valid).toBe(true);
  expect(relation('NEXT_OPERATION', photo, family).valid).toBe(false);
  expect(relation('NEXT_OPERATION', photo, photo).valid).toBe(false);
});
