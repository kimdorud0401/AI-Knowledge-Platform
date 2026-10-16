import {searchKnowledge} from './search.js';
import {getDb} from './db.js';

process.on('disconnect', () => process.exit(0));
process.on('message', ({query, scope, options}: any) => {
  try {
    const at = new Date().toISOString();
    const boundary = getDb().prepare(`SELECT min(value) AS value FROM (
      SELECT min(published_at) AS value FROM source_provenance WHERE tenant_id=? AND published_at>?
      UNION ALL SELECT min(valid_from) FROM source_provenance WHERE tenant_id=? AND valid_from>?
      UNION ALL SELECT min(valid_to) FROM source_provenance WHERE tenant_id=? AND valid_to>?
      UNION ALL SELECT min(valid_from) FROM relations WHERE tenant_id=? AND valid_from>?
      UNION ALL SELECT min(valid_to) FROM relations WHERE tenant_id=? AND valid_to>?)`)
      .get(scope.tenantId,at,scope.tenantId,at,scope.tenantId,at,scope.tenantId,at,scope.tenantId,at)?.value;
    const response = searchKnowledge(query, scope, options);
    process.send!({response, expiresAt: boundary ? Date.parse(String(boundary)) : null, rss: process.memoryUsage().rss});
  } catch (error) {
    const value = error as {code?: string; status?: number};
    process.send!({error: {code: value.code || 'SEARCH_UNAVAILABLE', status: value.status || 503}});
  }
});
