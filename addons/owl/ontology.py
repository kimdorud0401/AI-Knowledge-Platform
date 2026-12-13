"""Isolated, offline OWL 2 RL worker. See docs/ontology/reasoner.md."""

import argparse
import json
import signal
import sys

import rdflib
from rdflib import Dataset, Graph, Literal, OWL, RDFS, URIRef
from owlrl import DeductiveClosure, OWLRL_Semantics
from owlrl.Namespaces import ERRNS

MAX_BYTES = 2 * 1024 * 1024
MAX_EDGES = 200
NAME = URIRef("urn:paikp:vocab:name")
SCHEMA = {
    predicate: f"{prefix}:{local}"
    for prefix, namespace, terms in (
        ("rdfs", RDFS, ("subClassOf", "subPropertyOf", "domain", "range")),
        ("owl", OWL, ("equivalentClass", "equivalentProperty", "inverseOf", "disjointWith")),
    )
    for local in terms
    for predicate in [namespace[local]]
}


class InvalidInput(ValueError):
    pass


def offline(event, args):
    if event.startswith(("socket.", "urllib.")):
        raise InvalidInput("외부 연결을 허용하지 않습니다.")


def guard_contexts(value):
    if isinstance(value, dict):
        if "@import" in value:
            raise InvalidInput("JSON-LD @import를 허용하지 않습니다.")
        context = value.get("@context")
        for entry in context if isinstance(context, list) else [context]:
            if entry is not None and not isinstance(entry, dict):
                raise InvalidInput("외부 JSON-LD 문맥을 허용하지 않습니다.")
        for child in value.values():
            guard_contexts(child)
    elif isinstance(value, list):
        for child in value:
            guard_contexts(child)


def read_graph(stream):
    data = stream.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise InvalidInput("입력이 2 MiB를 초과합니다.")
    guard_contexts(json.loads(data))
    dataset = Dataset().parse(data=data, format="json-ld")
    if any(g.identifier != dataset.default_graph.identifier for g in dataset.graphs()):
        raise InvalidInput("이름 있는 그래프를 지원하지 않습니다.")
    return dataset.default_graph


def infer(graph):
    if len(graph) > 10000:
        raise InvalidInput("추론 입력은 10,000개 삼중항 이내여야 합니다.")
    closure = Graph()
    closure += graph
    DeductiveClosure(OWLRL_Semantics).expand(closure)
    delta = closure - graph
    warnings = sorted("OWL RL 모순: " + str(msg)[:400] for msg in delta.objects(None, ERRNS.error))
    return delta, warnings


def analyze(graph):
    names = {s: str(name) for s, name in graph.subject_objects(NAME) if isinstance(name, Literal)}
    delta, warnings = infer(graph)
    edges = sorted({
        (names[s], SCHEMA[p], names[o]) for s, p, o in delta
        if p in SCHEMA and s in names and o in names and names[s] != names[o]
    })
    return {
        "inferred": [{"source": s, "predicate": p, "target": o} for s, p, o in edges[:MAX_EDGES]],
        "warnings": warnings[:20],
        "truncated": len(edges) > MAX_EDGES or len(warnings) > 20,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["analyze"])
    parser.parse_args()
    print(json.dumps(analyze(read_graph(sys.stdin.buffer)), ensure_ascii=False))


if __name__ == "__main__":
    sys.addaudithook(offline)
    rdflib.NORMALIZE_LITERALS = False
    if sys.platform.startswith("linux"):
        import resource
        resource.setrlimit(resource.RLIMIT_AS, (512 * 1024**2, 512 * 1024**2))
    if hasattr(signal, "alarm"):
        signal.alarm(30)
    try:
        main()
    except InvalidInput as error:
        sys.exit(str(error))
    except Exception as error:
        sys.exit(f"RDF 처리 실패 ({type(error).__name__}). 입력 형식과 제한을 확인하세요.")
