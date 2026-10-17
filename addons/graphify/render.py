"""Render a registered ontology locally; no extraction, model calls, or network."""
import base64
import contextlib
import hashlib
import importlib.metadata
import json
import pathlib
import re
import sys
import tempfile

import networkx as nx
from graphify.export import to_json
from graphify.exporters.html import to_html


def render(data):
    assert importlib.metadata.version('graphifyy') == '0.9.92'
    assert data['directed'] is True and data['multigraph'] is True
    assert 1 <= len(data['nodes']) <= 500 and len(data['links']) <= 5000
    identifiers = {node['id'] for node in data['nodes']}
    assert len(identifiers) == len(data['nodes']) and all(isinstance(node, str) and node for node in identifiers)
    assert all(edge['source'] in identifiers and edge['target'] in identifiers for edge in data['links'])
    graph = nx.node_link_graph(data, edges='links')
    communities = {index: sorted(members) for index, members in enumerate(nx.weakly_connected_components(graph))}
    labels = {index: '연결 묶음 ' + str(index + 1) for index in communities}
    library = (pathlib.Path(__file__).parent / 'vis-network.min.js').read_bytes()
    assert base64.b64encode(hashlib.sha384(library).digest()).decode() == 'Ux6phic9PEHJ38YtrijhkzyJ8yQlH8i/+buBR8s3mAZOJrP1gwyvAcIYl3GWtpX1'
    with tempfile.TemporaryDirectory(prefix='paikp-graphify-') as directory:
        destination = pathlib.Path(directory)
        with contextlib.redirect_stdout(sys.stderr):
            assert to_html(graph, communities, str(destination / 'ontology.html'), community_labels=labels, node_limit=500)
            assert to_json(graph, communities, str(destination / 'graph.json'), built_at_commit='', community_labels=labels)
        html = (destination / 'ontology.html').read_text(encoding='utf-8')
        pattern = r'<script src="https://unpkg.com/vis-network@9\.1\.6/standalone/umd/vis-network\.min\.js"\s+integrity="[^"]+"\s+crossorigin="anonymous"></script>'
        script = '<script>' + library.decode('utf-8').replace('</script', '<\\/script') + '\n</script>'
        html, count = re.subn(pattern, lambda _: script, html)
        assert count == 1 and not re.search(r'<script[^>]+src=', html)
        policy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'"
        html = html.replace('<head>', '<head>\n<meta http-equiv="Content-Security-Policy" content="' + policy + '">', 1)
        html = html.replace("    : 'dark';", "    : 'light';", 1)
        html = html.replace('applyTheme(themePref());', "applyTheme(themePref() || 'light');", 1)
        for original, translated in {
            '<html lang="en">': '<html lang="ko">',
            'aria-label="Theme"': 'aria-label="화면 테마"',
            '>Light</button>': '>밝게</button>', '>Dark</button>': '>어둡게</button>', '>System</button>': '>시스템</button>',
            'placeholder="Search nodes..."': 'placeholder="종류 검색..." aria-label="그래프 종류 검색"',
            '>Node Info</h3>': '>선택한 종류</h3>',
            '>Click a node to inspect it</span>': '>노드를 선택하면 연결을 확인할 수 있습니다</span>',
            '>Communities</h3>': '>연결 묶음</h3>', '>Select All</label>': '>모두 선택</label>',
        }.items():
            html = html.replace(original, translated, 1)
        # Match the pinned exporter's edge iteration, including parallel edges with identical labels.
        edges = [{'source': source, 'target': target, **attributes} for source, target, attributes in graph.edges(data=True)]
        details = json.dumps({'graph': data.get('graph', {}), 'nodes': data['nodes'], 'links': edges}, ensure_ascii=True).replace('<', r'\u003c')
        if data.get('graph', {}).get('source') == 'knowledge_pack_connections':
            html = html.replace('종류 검색...', '지식팩 검색...').replace('그래프 종류 검색', '그래프 지식팩 검색').replace('선택한 종류', '선택한 지식팩')
        behavior = (pathlib.Path(__file__).parent / 'ontology-detail.js').read_text(encoding='utf-8')
        html = html.replace('</body>', '<script>const ONTOLOGY_DETAILS = ' + details + ';\n' + behavior + '\n</script>\n</body>', 1)
        html = html.replace('</head>', '''<meta name="viewport" content="width=device-width, initial-scale=1">
<style>#info-panel{min-height:0;overflow:auto;flex:1}#info-content{white-space:normal}#info-content p{margin:8px 0;line-height:1.6}#info-content button{display:block;width:100%;margin:6px 0;padding:8px;text-align:left;color:var(--text);background:var(--bg);border:1px solid var(--border);border-radius:5px;cursor:pointer}#info-content button:focus-visible{outline:2px solid #147d92}#ontology-labels{display:flex;gap:6px;padding:8px 16px;font-size:12px}@media(max-width:600px){body{flex-direction:column}#graph{flex:none;height:55%}#sidebar{width:100%;height:45%;border-left:0;border-top:1px solid var(--border);overflow:auto}#sidebar>*{flex-shrink:0}#info-panel{flex:none;overflow:visible}#legend-wrap{overflow:visible;flex:none}}</style>
</head>''', 1)
        return {'html': html, 'graph': json.loads((destination / 'graph.json').read_text(encoding='utf-8')),
                'version': '0.9.92', 'unlinked_relations': data['unlinked_relations']}


if __name__ == '__main__':
    payload = sys.stdin.buffer.read(2 * 1024 * 1024 + 1)
    if len(payload) > 2 * 1024 * 1024:
        raise ValueError('Graph input exceeds 2 MiB')
    result = render(json.loads(payload))
    sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False).encode('utf-8'))
