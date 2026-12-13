"""Public CLI tests. Run with the same isolated interpreter as ontology.py."""

import json
from pathlib import Path
import subprocess
import sys
import unittest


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
    def test_only_new_schema_edges_between_named_definitions(self):
        result = cli("analyze", stdin=hierarchy(3))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {
            "warnings": [], "truncated": False,
            "inferred": [{"source": "분류2", "predicate": "rdfs:subClassOf", "target": "분류0"}],
        })


if __name__ == "__main__":
    unittest.main()
