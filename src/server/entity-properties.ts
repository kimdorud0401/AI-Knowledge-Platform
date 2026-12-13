import {isDeepStrictEqual} from 'node:util';

type Row = Record<string, unknown>;

// Entity columns and their package aliases are separate from extension properties.
const entityFields = new Set([
  'id', 'tenant_id', 'type', 'name', 'aliases_json', 'aliases', 'external_id', 'status', 'summary',
  'project_id', 'security_label', 'evidence_id', 'created_at', 'updated_at', 'properties', 'properties_json',
]);

function decodeProperties({properties, properties_json}: Row): Row {
  if (properties_json !== undefined) {
    let stored: unknown;
    try { stored = JSON.parse(String(properties_json)); }
    catch { throw new Error('Entity.properties_json must contain a JSON object.'); }
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) throw new Error('Entity.properties_json must contain a JSON object.');
    if (properties !== undefined && !isDeepStrictEqual(properties, stored)) throw new Error('Entity.properties conflicts with properties_json.');
    return stored as Row;
  }
  if (properties === undefined) return {};
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) throw new Error('Entity.properties must be an object.');
  return properties as Row;
}

/** Decode persisted properties without dropping or coercing invalid legacy values. */
export function entityWithProperties(entity: Row, declared: ReadonlySet<string>): Row & {properties: Row} {
  const nested = decodeProperties(entity);
  for (const [name,value] of Object.entries(nested)) {
    if (Object.hasOwn(entity,name) && entity[name] !== undefined && !isDeepStrictEqual(entity[name],value))
      throw new Error(`${entity.type}.${name} has conflicting top-level and properties values.`);
  }
  const custom = Object.entries(entity).filter(([name,value]) =>
    value !== undefined && name !== 'properties' && name !== 'properties_json'
    && (!entityFields.has(name) || declared.has(name)));
  const properties = {...nested, ...Object.fromEntries(custom)};
  // Legacy entity schemas can refer to a property directly. Nested metadata must
  // never supply the entity's identity, tenant, access controls or evidence.
  const aliases = Object.entries(properties).filter(([name]) =>
    !entityFields.has(name) || (name === 'summary' && declared.has(name)));
  const {properties_json, ...fields} = entity;
  return {...fields, ...Object.fromEntries(aliases), properties};
}

/** A closed schema sees only the representation it declares. Extra custom
 * keys still reach the schema, either at the root or inside properties. */
export function entitySchemaView(entity: Row, schema: Row): Row {
  if (schema.additionalProperties !== false && schema.unevaluatedProperties !== false) return entity;
  const declared = schema.properties || {};
  const nested = Object.hasOwn(declared, 'properties');
  return Object.fromEntries(Object.entries(entity).filter(([key]) => {
    if (Object.hasOwn(declared, key) || key === 'type' || key === 'name') return true;
    // Storage adds metadata such as id, tenant_id and timestamps. Keep custom
    // fields at the root only for flat schemas to catch undeclared extensions.
    return !nested && !entityFields.has(key);
  }));
}
