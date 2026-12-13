"""Public CLI tests. Run with the same isolated interpreter as ontology.py."""

import json
from pathlib import Path
import subprocess
import sys
import unittest
from tempfile import TemporaryDirectory

import rdflib
from rdflib import Graph, Namespace, RDF
from rdflib.compare import isomorphic

rdflib.NORMALIZE_LITERALS = False


def cli(*args, stdin=""):
    return subprocess.run(
        [sys.executable, "-I", Path(__file__).with_name("ontology.py"), *args],
        input=stdin, capture_output=True, encoding="utf-8", timeout=40,
    )


def hierarchy(count):
    return json.dumps({
        "@context": {
            "paikp": "urn:paikp:vocab:",
            "rdfs": "http://www.w3.org/2000/01/rdf-schema#",
            "owl": "http://www.w3.org/2002/07/owl#",
        },
        "@graph": [
            {"@id": f"urn:test:{i}", "@type": "owl:Class", "paikp:name": f"분류{i}",
             "rdfs:subClassOf": [{"@id": f"urn:test:{i-1}"}] if i else []}
            for i in range(count)
        ],
    })


class Analyze(unittest.TestCase):
    def test_specific_edges_precede_common_ancestor_when_truncated(self):
        data = hierarchy(23).replace(json.dumps("분류0"), '"Entity"')
        result = cli("analyze", stdin=data)
        self.assertEqual(result.returncode, 0, result.stderr)
        report = json.loads(result.stdout)
        self.assertEqual(len(report["inferred"]), 200)
        self.assertTrue(report["truncated"])
        self.assertNotIn("Entity", str(report["inferred"]))

    def test_only_new_schema_edges_between_named_definitions(self):
        result = cli("analyze", stdin=hierarchy(3))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {
            "warnings": [], "truncated": False,
            "inferred": [{"source": "분류2", "predicate": "rdfs:subClassOf", "target": "분류0"}],
        })


class Files(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)

    def test_reason_separates_asserted_facts_and_reports_conflicts_and_limits(self):
        schema = self.root / "schema.ttl"
        schema.write_text("""
            @prefix : <urn:test:> .
            @prefix owl: <http://www.w3.org/2002/07/owl#> .
            @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
            :memberOf owl:inverseOf :hasMember ; rdfs:domain :Person .
            :Person owl:disjointWith :City .
            :Group rdfs:subClassOf [ a owl:Restriction ; owl:onProperty :hasMember ;
                owl:minCardinality 2 ] .
        """)
        facts = self.root / "facts.ttl"
        facts.write_text("@prefix : <urn:test:> . :a :memberOf :b ; a :City .")
        output = self.root / "inferred.ttl"
        result = cli("reason", schema, output, "--facts", facts)
        self.assertEqual(result.returncode, 0, result.stderr)
        report = json.loads(result.stdout)
        self.assertIn("모순", str(report["warnings"]))
        self.assertIn("minCardinality", str(report["warnings"]))
        inferred = Graph().parse(output)
        ns = Namespace("urn:test:")
        self.assertIn((ns.b, ns.hasMember, ns.a), inferred)
        self.assertIn((ns.a, RDF.type, ns.Person), inferred)
        self.assertNotIn((ns.a, ns.memberOf, ns.b), inferred)
        self.assertEqual(report["inferred"], len(inferred))

    def test_round_trip_through_all_formats(self):
        source = self.root / "source.ttl"
        source.write_text("""
            @prefix : <https://example.org/> .
            @prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
            :문서 :제목 "빛"@ko ; :항목 ( [ :값 "007"^^xsd:integer ] :별 ) .
        """, encoding="utf-8")
        original = Graph().parse(source)
        current = source
        for suffix in ("jsonld", "rdf", "nt", "ttl"):
            target = self.root / ("copy." + suffix)
            result = cli("convert", current, target)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertTrue(isomorphic(original, Graph().parse(target)))
            current = target


if __name__ == "__main__":
    unittest.main()
