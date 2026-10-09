"""Exercise installed Inspector/FastMCP CLIs over HTTPS using a disposable grant.

Set PAIKP_ACCESS_TOKEN and PAIKP_REFRESH_TOKEN to a NEW grant with knowledge:read
and tasks:execute, limited to a test collection. This creates search Tasks, rotates
the credentials, then deliberately reuses the old refresh token to verify that
the disposable connection is revoked. Never use a normal working grant.
No credentials, document bodies, CLI commands, or raw responses are recorded.
Optional --workflow-check also requires workflows:write and workflows:execute;
it creates a disposable read-only workflow definition and execution records.
"""
import argparse
import json
import os
import pathlib
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--client', choices=['inspector', 'fastmcp'], required=True)
    parser.add_argument('--url', required=True)
    parser.add_argument('--query', default='history')
    parser.add_argument('--collection', default='col_world_history')
    parser.add_argument('--output', required=True)
    parser.add_argument('--workflow-check', action='store_true')
    parser.add_argument('--node', default='output/tooling/node-v24.21.0-win-x64/node.exe')
    parser.add_argument('--inspector', default='output/tooling/mcp-clients/node_modules/@modelcontextprotocol/inspector/clients/launcher/build/index.js')
    parser.add_argument('--fastmcp', default='output/tooling/mcp-clients-venv/Scripts/fastmcp.exe')
    args = parser.parse_args()
    assert urllib.parse.urlsplit(args.url).scheme == 'https', 'HTTPS is required'
    token = os.environ['PAIKP_ACCESS_TOKEN']
    original_refresh = os.environ['PAIKP_REFRESH_TOKEN']
    secrets = [token, original_refresh]
    endpoint = args.url.rstrip('/')
    state = pathlib.Path(args.output).resolve().parent / ('mcp-state-' + uuid.uuid4().hex)
    env = os.environ.copy()
    env.update(PYTHONIOENCODING='utf-8', NO_COLOR='1',
               MCP_STORAGE_DIR=str(state / 'inspector'),
               MCP_INSPECTOR_OAUTH_STATE_PATH=str(state / 'inspector/oauth.json'),
               MCP_CLIENT_CONFIG_PATH=str(state / 'inspector/client.json'),
               FASTMCP_HOME=str(state / 'fastmcp'))
    env.pop('PAIKP_ACCESS_TOKEN', None)
    env.pop('PAIKP_REFRESH_TOKEN', None)
    env['PATH'] = str(pathlib.Path(args.node).resolve().parent) + os.pathsep + env.get('PATH', '')
    report = {'client': args.client, 'endpoint': endpoint, 'checks': {}, 'status': 'running'}

    def safe(value):
        for secret in secrets:
            value = value.replace(secret, '[redacted]')
        return value

    def http(path, body=None, credential=None):
        headers = {'User-Agent': 'Paikp-Client-Acceptance/1.0', 'Accept': 'application/json',
                   'Authorization': 'Bearer ' + (token if credential is None else credential)}
        if body is not None:
            headers['Content-Type'] = 'application/json'
        request = urllib.request.Request(endpoint + path, headers=headers,
                                         data=None if body is None else json.dumps(body).encode())
        try:
            response = urllib.request.urlopen(request, timeout=25)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            raw = response.read()
            try:
                value = json.loads(raw)
            except ValueError:
                value = {'unparsed_bytes': len(raw)}
            return response.status, value

    def invoke(method, name=None, values=None, credential=None, expect_error=False):
        current = token if credential is None else credential
        if args.client == 'inspector':
            command = [args.node, args.inspector, '--cli', endpoint + '/mcp', '--transport', 'http',
                       '--stored-auth-only', '--connect-timeout', '15000', '--format', 'json',
                       '--method', method, '--header', 'Authorization: Bearer ' + current]
            if name:
                command += ['--uri' if method == 'resources/read' else '--tool-name', name]
            if values is not None:
                command += ['--tool-args-json', json.dumps(values, ensure_ascii=False)]
        else:
            command = [args.fastmcp, 'list' if method == 'tools/list' else 'call', endpoint + '/mcp']
            if name:
                command += [name]
            if values is not None:
                command += ['--input-json', json.dumps(values, ensure_ascii=False)]
            command += ['--auth', current, '--json', '--timeout', '20']
        try:
            response = subprocess.run(command, env=env, capture_output=True, text=True, encoding='utf8', timeout=50)
        except subprocess.TimeoutExpired:
            raise RuntimeError('Client invocation timed out: ' + method) from None
        try:
            value = json.loads(response.stdout)
        except ValueError:
            value = None
        if args.client == 'inspector' and value is not None:
            value = value.get('result', value)
        failed = response.returncode != 0 or isinstance(value, dict) and (value.get('isError') or value.get('is_error') or value.get('error'))
        if expect_error:
            assert failed, 'Expected client rejection: ' + method
            return {'exit_code': response.returncode, 'rejected': True}
        if failed or value is None:
            raise RuntimeError('Client failed ' + method + ' ' + (name or '') + ': ' + safe(response.stderr[-1500:]))
        return value

    def tool(name, values=None):
        value = invoke('tools/call', name, values or {})
        structured = value['structuredContent'] if 'structuredContent' in value else value['structured_content']
        text = next(item['text'] for item in value['content'] if item['type'] == 'text')
        assert json.loads(text) == structured, 'Text and structured results disagree'
        return structured

    def check(name, detail=True):
        report['checks'][name] = detail
        print(json.dumps({'client': args.client, 'passed': name}), flush=True)

    try:
        catalog = invoke('tools/list')
        tools = {item['name']: item for item in catalog['tools']}
        assert {'knowledge.search', 'agent.build_context_pack', 'task.submit', 'task.status', 'task.result'} <= tools.keys()
        check('authenticated_discovery', {'tools': len(tools)})
        search_args = {'query': args.query, 'max_results': 3,
                       'filters': {'collection_id': args.collection, 'type': 'fragment'}}
        search = tool('knowledge.search', search_args)
        rows = search['data']['results']
        assert rows and all(row['collectionId'] == args.collection for row in rows)
        query = urllib.parse.urlencode({'q': args.query, 'limit': 3, 'collection': args.collection, 'type': 'fragment'})
        status, rest_search = http('/api/v1/search?' + query)
        assert status == 200
        assert [row['id'] for row in rows] == [row['id'] for row in rest_search['results']]
        check('scoped_search_rest_parity', {'results': len(rows)})
        assert 'cursor' in tools['knowledge.search']['inputSchema']['properties'], 'MCP search cursor input is missing'
        assert search['data'].get('cursor'), 'The fixture needs at least two pages'
        second = tool('knowledge.search', {**search_args, 'cursor': rest_search['cursor']})['data']
        status, rest_second = http('/api/v1/search?' + query + '&cursor=' + urllib.parse.quote(search['data']['cursor']))
        assert status == 200 and [row['id'] for row in second['results']] == [row['id'] for row in rest_second['results']]
        assert not ({row['id'] for row in rows} & {row['id'] for row in second['results']})
        invoke('tools/call', 'knowledge.search', {**search_args, 'cursor': search['data']['cursor'], 'query': args.query + ' changed'}, expect_error=True)
        check('cross_channel_search_pagination', {'next_page_results': len(second['results']), 'changed_query_rejected': True})
        evidence = search['evidence'][0]
        uri = evidence.get('resource_uri') or evidence['resourceUri']
        resource = invoke('resources/read', uri)
        contents = resource['contents'] if isinstance(resource, dict) else resource
        assert contents
        check('source_readable')
        invoke('tools/call', 'agent.build_context_pack', {'objective': args.query, 'query': args.query, 'token_budget': 400}, expect_error=True)
        check('insufficient_context_budget_rejected')
        context = tool('agent.build_context_pack', {'objective': args.query, 'query': args.query, 'token_budget': 2400,
                                                    'scope': {'collection_id': args.collection}})
        budget = context['data']['token_budget']
        assert budget['requested'] == 2400 and budget['used'] <= 2400
        check('context_budget', budget)
        payload = {'tool': 'knowledge.search', 'args': search_args, 'request_key': 'client-acceptance-' + uuid.uuid4().hex}
        task_id = tool('task.submit', payload)['data']['task_id']
        status, duplicate = http('/api/v1/tasks', payload)
        assert status == 202 and duplicate['task_id'] == task_id
        check('mcp_rest_idempotence')
        status, conflict = http('/api/v1/tasks', {**payload, 'args': {**search_args, 'query': args.query + ' changed'}})
        assert status == 409
        check('request_key_conflict', {'status': status, 'code': conflict.get('code')})
        terminal = tool('task.status', {'task_id': task_id})['data']
        for _ in range(30):
            if terminal['status'] not in ['running', 'queued']:
                break
            time.sleep(0.3)
            status, terminal = http('/api/v1/tasks/' + task_id)
            assert status == 200
        assert terminal['status'] == 'succeeded', 'Task did not succeed'
        completed = tool('task.result', {'task_id': task_id})['data']
        status, rest_completed = http('/api/v1/tasks/' + task_id + '/result')
        assert status == 200 and completed['result'] == rest_completed['result']
        check('persisted_task_result_parity', {'task_id': task_id, 'status': terminal['status']})
        if args.workflow_check:
            workflow = tool('workflow.create', {'request_key': 'client-workflow-' + uuid.uuid4().hex, 'definition': {
                'workflow_id': 'wf_acceptance_' + uuid.uuid4().hex, 'version': '1.0.0',
                'title': 'Independent client read workflow acceptance', 'runtime': 'durable',
                'steps': [{'id': 'search', 'type': 'tool', 'runtime': 'core', 'tool': 'knowledge.search',
                           'inputs': search_args, 'retry': {'max_attempts': 2, 'backoff_seconds': 1}},
                          {'id': 'read', 'type': 'tool', 'runtime': 'core', 'tool': 'document.get',
                           'inputs': {'document_id': '${steps.search.output.data.results[0].documentId}'}}]}})['data']
            status, readiness = http('/api/v1/workflows/' + workflow['id'] + '/readiness')
            assert status == 200 and readiness['ready']
            start_args = {'workflow_id': workflow['id'], 'request_key': 'client-workflow-run-' + uuid.uuid4().hex}
            started = tool('workflow.start', start_args)['data']
            run_id = started['id']
            status, duplicate = http('/api/v1/workflows/' + workflow['id'] + '/execute', {'request_key': start_args['request_key']})
            assert status == 201 and duplicate['id'] == run_id
            for _ in range(40):
                status, completed_run = http('/api/v1/workflow-runs/' + run_id)
                assert status == 200
                if completed_run['status'] not in ['running', 'planned', 'verifying']:
                    break
                time.sleep(0.5)
            assert completed_run['status'] == 'completed', 'Read workflow did not complete'
            mcp_run = tool('workflow.get_status', {'workflow_instance_id': run_id})['data']
            assert mcp_run['outputs'] == completed_run['outputs']
            assert len(mcp_run['step_state']) == 2 and all(step['status'] == 'completed' for step in mcp_run['step_state'])
            assert all(len(step['attempt_history']) == 1 for step in mcp_run['step_state'])
            assert mcp_run['outputs']['read']['data']['id'] == rows[0]['documentId']
            check('core_workflow_mcp_rest_parity', {'workflow_id': workflow['id'], 'run_id': run_id,
                  'completed_steps': 2, 'retry_policy_accepted': True, 'duplicate_start_same_run': True})
        old_token = token
        status, refreshed = http('/auth/agent/token', {'grant_type': 'refresh_token', 'refresh_token': original_refresh})
        assert status == 200
        token = refreshed['access_token']
        secrets.extend([token, refreshed['refresh_token']])
        invoke('tools/list', credential=old_token, expect_error=True)
        assert invoke('tools/list')['tools']
        check('rotated_token_reconnect')
        status, _ = http('/auth/agent/token', {'grant_type': 'refresh_token', 'refresh_token': original_refresh})
        assert status == 401
        invoke('tools/list', expect_error=True)
        assert http('/api/v1/model-settings')[0] == 401
        check('reused_refresh_revokes_connection')
        report['status'] = 'passed'
    except Exception as error:
        report['status'] = 'failed'
        report['error'] = safe(str(error))
    finally:
        pathlib.Path(args.output).write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n', encoding='utf8')
    print(json.dumps(report, ensure_ascii=False), flush=True)
    return 0 if report['status'] == 'passed' else 1


if __name__ == '__main__':
    raise SystemExit(main())
