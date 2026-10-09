import {isDeepStrictEqual} from 'node:util';

type Row=Record<string,unknown>;
/** Decode persisted properties without dropping or coercing invalid legacy values. */
export function entityWithProperties(entity:Row):Row {
  if(entity.properties_json===undefined) return entity;
  let stored:unknown;
  try {stored=JSON.parse(String(entity.properties_json));} catch {throw new Error('Entity.properties_json must contain a JSON object.');}
  if(!stored || typeof stored!=='object' || Array.isArray(stored)) throw new Error('Entity.properties_json must contain a JSON object.');
  if(entity.properties!==undefined && !isDeepStrictEqual(entity.properties,stored)) throw new Error('Entity.properties conflicts with properties_json.');
  return {...entity,properties:stored};
}
