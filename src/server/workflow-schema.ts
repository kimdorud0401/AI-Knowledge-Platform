import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import { sha256 } from './id.js';

// Each user schema has its own namespace. Reusing a $id in another workflow must
// neither replace its schema nor fail after a database reload. Bound the cache
// because waiting runs are inspected repeatedly with freshly parsed definitions.
const validators = new Map<string, ValidateFunction>();
export function compileWorkflowSchema(schema: Record<string, unknown>): ValidateFunction {
  if (schema.$async) throw new Error('Asynchronous workflow schemas are unsupported.');
  const key = sha256(JSON.stringify(schema));
  const cached = validators.get(key);
  if (cached) return cached;
  const validate = new Ajv2020({ strict: false, validateFormats: false, allErrors: true }).compile(schema);
  if (validators.size >= 64) validators.delete(validators.keys().next().value!);
  validators.set(key, validate);
  return validate;
}
