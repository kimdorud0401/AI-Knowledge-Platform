import { getDb } from './db.js';

export type ModelKind = 'llm' | 'embedding';
export interface ModelSelection {
  mode: 'server' | 'builtin' | 'model'; model_id: string | null; revision: number;
  updated_by: string | null; updated_at: string | null;
}
export function modelSelection(tenantId: string, kind: ModelKind): ModelSelection {
  return getDb().prepare('SELECT mode,model_id,revision,updated_by,updated_at FROM model_selections WHERE tenant_id=? AND kind=?')
    .get(tenantId, kind) as unknown as ModelSelection
    || { mode: 'server', model_id: null, revision: 0, updated_by: null, updated_at: null };
}
