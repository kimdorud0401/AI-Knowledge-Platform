import importlib.util
import json
import pathlib
import unittest

spec = importlib.util.spec_from_file_location('ontology_renderer', pathlib.Path(__file__).with_name('render.py'))
renderer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(renderer)


class OntologyRendererTest(unittest.TestCase):
    def graph(self, links):
        return {'directed': True, 'multigraph': True, 'graph': {'name': '한글 온톨로지'},
                'nodes': [{'id': 'A', 'label': '문서'}, {'id': 'B', 'label': '<script>alert(1)</script>'}],
                'links': links, 'unlinked_relations': 1}

    def test_preserves_parallel_direction_self_links_unicode_and_sandbox(self):
        data = self.graph([{'source': 'A', 'target': 'B', 'key': '0', 'relation': '인용'},
                           {'source': 'A', 'target': 'B', 'key': '1', 'relation': '참고'},
                           {'source': 'B', 'target': 'B', 'key': '2', 'relation': '재귀'}])
        result = renderer.render(data)
        self.assertEqual(len(result['graph']['links']), 3)
        self.assertTrue(result['graph']['directed'] and result['graph']['multigraph'])
        self.assertEqual(result['graph']['graph']['graphify_version'], '0.9.92')
        self.assertTrue('문서' in result['html'] or r'\ubb38\uc11c' in result['html'], 'Unicode node label must survive HTML serialization')
        self.assertFalse('<script>alert(1)</script>' in result['html'], 'Node labels must not inject scripts')
        self.assertIsNone(renderer.re.search(r'<script[^>]+src=', result['html']), 'HTML must not fetch a remote script')
        self.assertTrue("connect-src 'none'" in result['html'], 'Export must block outbound connections')
        self.assertIn('aria-label="그래프 종류 검색"', result['html'])
        self.assertIn("applyTheme(themePref() || 'light');", result['html'])
        self.assertIn('@media(max-width:600px)', result['html'])
        self.assertIn('모든 관계명 표시', result['html'])
        self.assertIn('showOntologyRelation', result['html'])
        self.assertEqual(result['unlinked_relations'], 1)

    def test_isolated_nodes_are_kept(self):
        result = renderer.render(self.graph([]))
        self.assertEqual(len(result['graph']['nodes']), 2)
        self.assertEqual(result['graph']['links'], [])

    def test_pack_graph_preserves_provenance_and_symmetric_edge_metadata(self):
        data = self.graph([{'source': 'A', 'target': 'B', 'relation': '공통 개념명', 'directed': False,
                           'examples': [{'label': '</script>', 'source_document_title': '통계', 'target_document_title': '과학'}]}])
        data['graph']['source'] = 'knowledge_pack_connections'
        result = renderer.render(data)
        self.assertIn('aria-label="그래프 지식팩 검색"', result['html'])
        self.assertIn('#info-panel{min-height:0;overflow:auto;flex:1}', result['html'])
        self.assertFalse(result['graph']['links'][0]['directed'])
        details = json.loads(renderer.re.search(r'const ONTOLOGY_DETAILS = (.*);', result['html'])[1])
        self.assertEqual(details['graph']['source'], 'knowledge_pack_connections')
        self.assertEqual(details['links'][0]['examples'][0]['label'], '</script>')

    def test_detail_metadata_follows_exported_order_and_cannot_close_its_script(self):
        data = self.graph([
            {'source': 'B', 'target': 'A', 'key': '0', 'relation': '동명', 'description': '</script><script>alert(1)</script>'},
            {'source': 'A', 'target': 'B', 'key': '1', 'relation': '동명', 'description': '첫 의미'},
            {'source': 'A', 'target': 'B', 'key': '2', 'relation': '동명', 'description': '다른 의미'},
        ])
        html = renderer.render(data)['html']
        raw = json.loads(renderer.re.search(r'const RAW_EDGES = (.*);', html)[1])
        details = json.loads(renderer.re.search(r'const ONTOLOGY_DETAILS = (.*);', html)[1])
        self.assertEqual([(e['from'], e['to']) for e in raw], [(e['source'], e['target']) for e in details['links']])
        self.assertEqual([e['description'] for e in details['links']], ['첫 의미', '다른 의미', '</script><script>alert(1)</script>'])
        self.assertNotIn('</script><script>alert(1)</script>', html)

    def test_invalid_edges_and_oversize_graphs_are_rejected(self):
        with self.assertRaises(AssertionError):
            renderer.render(self.graph([{'source': 'A', 'target': 'missing'}]))
        data = self.graph([])
        data['nodes'] = [{'id': str(i)} for i in range(501)]
        with self.assertRaises(AssertionError):
            renderer.render(data)


if __name__ == '__main__':
    unittest.main()
