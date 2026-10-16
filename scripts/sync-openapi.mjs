import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const verbs = new Set(['get', 'post', 'put', 'patch', 'delete']);
export function routeInventory() {
  const files = ['src/server/app.ts', 'src/server/portal-auth.ts', 'src/server/routes/knowledge-management.ts', 'src/server/routes/mcp.ts', 'src/server/document-packs.ts', 'src/server/routes/model-settings.ts'];
  const routes = new Map();
  for (const file of files) {
    const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const handlers = new Map();
    function collect(node) {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) handlers.set(node.name.text, node.initializer);
      ts.forEachChild(node, collect);
    }
    collect(source);
    function visit(node) {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
        && node.expression.expression.getText(source) === 'app' && verbs.has(node.expression.name.text)) {
        const arg = node.arguments[0];
        const paths = arg && ts.isArrayLiteralExpression(arg) ? arg.elements : [arg];
        const text = node.arguments.slice(1).map((handler) => (ts.isIdentifier(handler) ? handlers.get(handler.text) || handler : handler).getText(source)).join('\n');
        for (const literal of paths) {
          if (!literal || !ts.isStringLiteral(literal) || !/^\/(api\/v1\/|auth\/|mcp$|healthz$)/.test(literal.text)) continue;
          const route = literal.text.replace(/:([A-Za-z_][\w]*)/g, '{$1}');
          const method = node.expression.name.text;
          const key = `${method} ${route}`;
          if (!routes.has(key)) routes.set(key, { path: route, method, file, text });
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  return [...routes.values()];
}

export function syncOpenApi() {
  const filename = 'spec/v1.1/paikp_openapi_3.1.1.json';
  const spec = JSON.parse(fs.readFileSync(filename, 'utf8'));
  spec.components.securitySchemes.localSession = { type: 'apiKey', in: 'cookie', name: 'paikp_session', description: 'Local authentication; state-changing browser calls require a same-origin Origin header.' };
  spec.security ||= [{ oidc: [] }, { localSession: [] }];
  const appSource = fs.readFileSync('src/server/app.ts', 'utf8');
  const protectedBlock = appSource.match(/const protectedPaths = new Set\(\[([\s\S]*?)\]\)/)?.[1] || '';
  const protectedRoutes = new Set([...protectedBlock.matchAll(/'([^']+)'/g)].map((m) => m[1]));
  for (const route of routeInventory()) {
    const local = route.path.startsWith('/api/v1/');
    const key = local ? route.path.slice('/api/v1'.length) : route.path;
    const item = spec.paths[key] ||= {};
    const shape = (value) => value.replace(/\{[^}]+\}/g, '{}');
    const legacyKey = Object.keys(spec.paths).find((candidate) => candidate !== key && shape(candidate) === shape(key) && spec.paths[candidate][route.method]);
    if (legacyKey) {
      const legacy = spec.paths[legacyKey][route.method];
      const oldNames = [...legacyKey.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
      const newNames = [...key.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
      for (const parameter of legacy.parameters || []) if (parameter.in === 'path') parameter.name = newNames[oldNames.indexOf(parameter.name)] || parameter.name;
      item[route.method] = legacy;
      delete spec.paths[legacyKey][route.method];
      if (!Object.keys(spec.paths[legacyKey]).some((name) => verbs.has(name))) delete spec.paths[legacyKey];
    }
    if (!local) item.servers = [{ url: '/' }];
    const parameters = [...key.matchAll(/\{([^}]+)\}/g)].map((match) => ({ name: match[1], in: 'path', required: true, schema: { type: 'string' } }));
    for (const match of route.text.matchAll(/req\.query\.([\w]+)/g)) {
      if (!parameters.some((p) => p.in === 'query' && p.name === match[1])) parameters.push({ name: match[1], in: 'query', schema: { type: 'string' } });
    }
    const operation = item[route.method] ||= {
      operationId: `${route.method}_${route.path.replace(/[^\w]+/g, '_')}`,
      summary: `${route.method.toUpperCase()} ${route.path}`,
      'x-contract-detail': 'Route and input names checked against source. Dynamic response payloads remain extensible.',
      responses: { '200': { description: 'Successful response', content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } } } },
    };
    operation['x-source-route'] = route.file;
    operation.parameters ||= [];
    for (const parameter of parameters) if (!operation.parameters.some((p) => p.name === parameter.name && p.in === parameter.in)) operation.parameters.push(parameter);
    const routeKey = `${route.method.toUpperCase()} ${route.path}`;
    const requiresKey = protectedRoutes.has(routeKey)
      || /^PATCH \/api\/v1\/models\/\{[^}]+\}$/.test(routeKey)
      || /^POST \/api\/v1\/(jobs\/\{[^}]+\}\/retry|connectors\/\{[^}]+\}\/sync)$/.test(routeKey)
      || /^((POST|PATCH) \/api\/v1\/(page-management|relation-management)(\/|$)|(PATCH|DELETE) \/api\/v1\/wiki-categories\/)/.test(routeKey)
        && !/\/page-management\/import-(documents|markdown)$/.test(route.path);
    if (requiresKey && !operation.parameters.some((p) => p.in === 'header' && p.name.toLowerCase() === 'idempotency-key')) {
      operation.parameters.push({ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string', minLength: 8, maxLength: 160 } });
    }
    for (const match of route.text.matchAll(/\.status\((\d{3})\)/g)) operation.responses[match[1]] ||= { description: Number(match[1]) < 400 ? 'Successful response' : 'Request rejected' };
    operation.responses.default ||= { description: 'Problem Details error', content: { 'application/problem+json': { schema: { type: 'object', required: ['status', 'code'], properties: { status: { type: 'integer' }, code: { type: 'string' }, detail: { type: 'string' }, correlation_id: { type: 'string' } } } } } };
    const bodyNames = [...new Set([...route.text.matchAll(/req\.body(?:\?\.)?\.?(\w+)/g)].map((m) => m[1]))];
    if (route.method !== 'get' && bodyNames.length && !operation.requestBody) operation.requestBody = { content: { 'application/json': { schema: { type: 'object', properties: Object.fromEntries(bodyNames.map((name) => [name, {}])), additionalProperties: true } } } };
    const upload = route.text.match(/upload\.(single|array)\('([^']+)'/);
    if (upload) operation.requestBody = { required: true, content: { 'multipart/form-data': { schema: { type: 'object', required: [upload[2]], properties: {
      ...Object.fromEntries(bodyNames.map((name) => [name, { type: 'string' }])),
      [upload[2]]: upload[1] === 'single' ? { type: 'string', format: 'binary' } : { type: 'array', items: { type: 'string', format: 'binary' } },
    } } } } };
    if (/\/auth\/(config|local\/(login|register)|login|callback)$/.test(route.path) || route.path === '/healthz') operation.security = [];
  }
  spec.components.schemas.DocumentPackManifest = {
    type: 'object', required: ['format', 'name', 'mode', 'collection_id', 'security_label', 'documents'],
    properties: {
      format: { const: 'document-pack@1' }, name: { type: 'string', minLength: 1, maxLength: 200 },
      mode: { enum: ['import', 'generate'] }, collection_id: { type: 'string', minLength: 1, maxLength: 100 },
      category_id: { type: ['string', 'null'], maxLength: 100 },
      security_label: { enum: ['public', 'internal', 'confidential', 'restricted'] },
      topic: { type: 'string', minLength: 1, maxLength: 4000 },
      documents: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'object', required: ['key', 'title'], properties: {
        key: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,80}$' }, title: { type: 'string', minLength: 1, maxLength: 300 },
        markdown: { type: 'string', minLength: 1, maxLength: 100000 },
      } } },
    },
    allOf: [
      { if: { properties: { mode: { const: 'generate' } } }, then: { required: ['topic'], properties: { documents: { maxItems: 20, items: { not: { required: ['markdown'] } } } } } },
      { if: { properties: { mode: { const: 'import' } } }, then: { properties: { documents: { items: { required: ['markdown'] } } } } },
    ],
    description: 'UTF-8 normalized JSON up to 8 MB. Document keys must be unique. Generate uses original evidence from the selected collection; import indexes supplied Markdown. All resulting Wiki pages are drafts.',
  };
  for (const key of ['/document-packs', '/document-packs/preview']) {
    spec.paths[key].post.requestBody = { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/DocumentPackManifest' } } } };
  }
  spec.paths['/document-packs'].post.description = 'Create a persistent draft pack. Same normalized manifest and owner returns the same pack. Curator or administrator required; only its creator can read or execute a pack.';
  spec.paths['/document-packs/preview'].post.description = 'Validate and normalize a manifest without writing data or calling a model.';
  spec.paths['/document-packs/{id}/start'].post.description = 'Start or resume unfinished items in the batch queue. Returns 202; poll GET by id. Completed items are never overwritten. After server restart resume explicitly.';
  spec.paths['/document-packs/{id}/pause'].post.description = 'Stop before the next item; the current item may finish. Resume using start.';
  const patchUser = spec.paths['/admin/users/{id}'].patch;
  patchUser.requestBody = { content: { 'application/json': { schema: { type: 'object', properties: {
    display_name: { type: 'string', minLength: 1, maxLength: 100 }, status: { enum: ['pending', 'active', 'disabled'] },
    clearance: { enum: ['public', 'internal', 'confidential', 'restricted'] }, roles: { type: 'array', items: { enum: ['employee', 'knowledge-curator', 'knowledge-admin', 'admin'] } },
    collection_ids: { type: 'array', maxItems: 100, items: { type: 'string' } }, project_ids: { type: 'array', maxItems: 100, items: { type: 'string', pattern: '^[A-Za-z0-9_.-]{1,100}$' }, description: 'Empty denies project-bound documents. Only service admins have all-project access.' },
  } } } } };
  spec.paths['/models/embeddings/index'].post.requestBody = { content: { 'application/json': { schema: { type: 'object', properties: { after: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 128, default: 32 }, model_id: {type: 'string'}, selection_revision: {type: 'integer', minimum: 0} } } } } };
  spec.paths['/models/embeddings/index'].post.description = 'Administrator-only bounded embedding batch. Follow next_cursor until null; interactive search never embeds source documents.';
  const probe = spec.paths['/model-settings/{kind}/test'].post;
  probe.summary = 'Test the saved model connection using synthetic input';
  probe.security = [{oidc: []}, {localSession: []}];
  probe.description = 'Administrator user and same-origin request required. May consume model usage. Revision conflicts reject the test; success confirms response format, not answer quality or future availability.';
  probe.parameters.find(parameter => parameter.in === 'path' && parameter.name === 'kind').schema = {enum: ['llm', 'embedding']};
  probe.requestBody = {required: true, content: {'application/json': {schema: {type: 'object', additionalProperties: false, required: ['revision'], properties: {revision: {type: 'integer', minimum: 0}}}}}};
  for (const key of ['/telemetry', '/telemetry/export']) spec.paths[key].get.description = 'Tenant administrator access required.';
  fs.writeFileSync(filename, JSON.stringify(spec, null, 2) + '\n');
  return routeInventory().length;
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) console.log(`Synchronized ${syncOpenApi()} routes`);
