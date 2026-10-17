import importlib.util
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
        self.assertEqual(result['unlinked_relations'], 1)

    def test_isolated_nodes_are_kept(self):
        result = renderer.render(self.graph([]))
        self.assertEqual(len(result['graph']['nodes']), 2)
        self.assertEqual(result['graph']['links'], [])

    def test_invalid_edges_and_oversize_graphs_are_rejected(self):
        with self.assertRaises(AssertionError):
            renderer.render(self.graph([{'source': 'A', 'target': 'missing'}]))
        data = self.graph([])
        data['nodes'] = [{'id': str(i)} for i in range(501)]
        with self.assertRaises(AssertionError):
            renderer.render(data)


if __name__ == '__main__':
    unittest.main()
