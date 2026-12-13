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
    def test_rejected_input_has_a_distinct_exit_status(self):
        data = json.dumps({"@id": "urn:s", "urn:p": list(range(10_001))})
        result = cli("analyze", stdin=data)
        self.assertIn("10,000", result.stderr)
        self.assertEqual(result.returncode, 65)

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

    def test_pack_export_including_json_metadata_survives_conversion(self):
        export = subprocess.run(
            ["node", "--import", "tsx", "--input-type=module", "-e", """
                import { ontologyJsonLd } from "./src/server/ontology-jsonld.ts";
                import { readFileSync } from "node:fs";
                const {state, version} = JSON.parse(readFileSync("packs/economics-industry/ontology-pack.json"));
                const file = ontologyJsonLd({...state, version}, "local", "economics-industry");
                file["@graph"][0]["paikp:portable"] = {"@type": "@json", "@value": {state, version}};
                console.log(JSON.stringify(file));
            """], cwd=Path(__file__).resolve().parents[2], capture_output=True, check=True,
        )
        source = self.root / "pack.jsonld"
        source.write_bytes(export.stdout)
        original = Graph().parse(source)
        self.assertGreater(len(original), 50)
        for suffix in ("ttl", "nt", "rdf", "jsonld"):
            target = self.root / ("bundle." + suffix)
            result = cli("convert", source, target)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertTrue(isomorphic(original, Graph().parse(target)))
            source = target

    def test_rejects_oversized_or_unrepresentable_input_and_never_overwrites(self):
        source = self.root / "source.nt"
        target = self.root / "out.rdf"
        source.write_bytes(b" " * (2 * 1024 * 1024 + 1))
        self.assertIn("2 MiB", cli("convert", source, target).stderr)
        source.write_text('<urn:s> <urn:123> "x" .')
        self.assertNotEqual(cli("convert", source, target).returncode, 0)
        self.assertFalse(target.exists())
        source.write_text('<urn:s> <urn:p> "x" .')
        target.write_text("keep")
        self.assertNotEqual(cli("convert", source, target).returncode, 0)
        self.assertEqual(target.read_text(), "keep")

    def test_no_external_resources_or_named_graphs(self):
        output = self.root / "out.nt"
        for name, text in (
            ("nested.jsonld", '{"@graph":[{"@context":[{},["https://example.org/"]]}]}'),
            ("import.jsonld", '{"@context":{"@import":"file:///etc/passwd"}}'),
            ("external.rdf", '<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><x>&e;</x>'),
            ("file.ttl", "<urn:s> <urn:p> <file:///etc/passwd> ."),
            ("imports.ttl", "<urn:s> <http://www.w3.org/2002/07/owl#imports> <https://example.org/> ."),
            ("reserved.jsonld", '{"@id":"urn:x-rdflib:default","@graph":[{"@id":"urn:s","urn:p":"text"}]}'),
            ("named.jsonld", '{"@id":"urn:g","@graph":[{"@id":"urn:s","urn:p":"text"}]}'),
        ):
            with self.subTest(name=name):
                source = self.root / name
                source.write_text(text)
                result = cli("convert", source, output)
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse(output.exists())

    def test_same_blank_node_label_in_separate_documents_identifies_distinct_individuals(self):
        schema = self.root / "schema.jsonld"
        schema.write_text(json.dumps([
            {"@id": "urn:A", "http://www.w3.org/2002/07/owl#disjointWith": {"@id": "urn:B"}},
            {"@id": "_:x", "@type": "urn:A"},
        ]))
        facts = self.root / "facts.jsonld"
        facts.write_text('{"@id":"_:x","@type":"urn:B"}')
        result = cli("reason", schema, self.root / "out.nt", "--facts", facts)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["warnings"], [])

    def test_warns_for_existential_restrictions_only_on_the_superclass_side(self):
        schema = self.root / "schema.ttl"
        restriction = "[ a owl:Restriction ; owl:onProperty :child ; owl:someValuesFrom :Person ]"
        for index, (sub, sup) in enumerate([(restriction, ":Parent"), (":Parent", restriction)]):
            schema.write_text(f"""
                @prefix : <urn:test:> .
                @prefix owl: <http://www.w3.org/2002/07/owl#> .
                @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
                {sub} rdfs:subClassOf {sup} .
            """)
            result = cli("reason", schema, self.root / f"out{index}.nt")
            self.assertEqual(result.returncode, 0, result.stderr)
            warnings = json.loads(result.stdout)["warnings"]
            self.assertEqual("owl:someValuesFrom" in str(warnings), sup == restriction)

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
