import assert from 'node:assert/strict';

// Standalone HTTP client; no in-process access to the server or its database.
const endpoint = new URL('/mcp', process.env.PAIKP_URL || 'http://127.0.0.1:4310');
const query = process.argv.slice(2).join(' ') || '개인정보 보존 기간과 파기 절차';
const headers = {
  'content-type': 'application/json', accept: 'application/json, text/event-stream',
  'mcp-protocol-version': '2025-11-25',
};
if (process.env.PAIKP_ACCESS_TOKEN) headers.authorization = `Bearer ${process.env.PAIKP_ACCESS_TOKEN}`;
let requestId = 0;

async function rpc(method, params = {}, notification = false) {
  const response = await fetch(endpoint, {
    method: 'POST', headers, signal: AbortSignal.timeout(30_000),
    body: JSON.stringify({ jsonrpc: '2.0', ...(!notification ? { id: ++requestId } : {}), method, params }),
  });
  if (notification) {
    assert.equal(response.status, 202, `${method}: expected HTTP 202`);
    assert.equal(await response.text(), ''); return;
  }
  if (!response.ok) throw new Error(`${method}: HTTP ${response.status}`);
  const envelope = await response.json();
  if (envelope.error) throw new Error(`${method}: ${envelope.error.message}`);
  assert.equal(envelope.id, requestId);
  return envelope.result;
}

async function tool(name, args) {
  const result = await rpc('tools/call', { name, arguments: args });
  assert.equal(result.isError, false, `${name} failed`);
  const text = result.content.find((item) => item.type === 'text')?.text;
  assert.deepEqual(JSON.parse(text), result.structuredContent, 'Text-only Agents must receive the same result and evidence');
  return result.structuredContent;
}

try {
  const initialized = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'paikp-agent-smoke', version: '1.0.0' } });
  assert.equal(initialized.protocolVersion, '2025-11-25');
  await rpc('notifications/initialized', {}, true);
  await rpc('ping');
  const { tools } = await rpc('tools/list');
  for (const name of ['knowledge.search', 'knowledge.ask', 'agent.build_context_pack']) {
    assert.ok(tools.some((item) => item.name === name), `Tool unavailable: ${name}`);
  }
  const search = await tool('knowledge.search', { query, max_results: 5 });
  const evidence = search.evidence[0];
  let sourceReadable = false;
  if (evidence) {
    const resource = await rpc('resources/read', { uri: evidence.resourceUri });
    assert.ok(resource.contents.length > 0); sourceReadable = true;
  }
  const answer = await tool('knowledge.ask', { question: query });
  const context = await tool('agent.build_context_pack', { objective: query, query, token_budget: 2400 });
  assert.equal(context.data.schema_version, '1.1.0');
  assert.ok(context.data.acl_fingerprint);
  console.log(JSON.stringify({
    connection: 'passed', protocol: initialized.protocolVersion,
    query, total: search.data.total, sourceReadable,
    answerStatus: answer.data.answerStatus, contextEvidence: context.data.evidence.length,
    contextTokens: context.data.token_budget,
    results: search.data.results.map((item) => ({
      title: item.title, snippet: item.snippet,
      evidenceId: item.evidence?.evidenceId, resourceUri: item.evidence?.resourceUri,
    })),
  }, null, 2));
} catch (error) {
  console.error(`Agent retrieval verification failed: ${error.message}`);
  process.exitCode = 1;
}
