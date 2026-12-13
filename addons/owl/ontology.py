"""Isolated, offline OWL 2 RL worker. See docs/ontology/reasoner.md."""

import argparse
from collections import defaultdict
import json
from pathlib import Path
import os
import threading
import sys

import rdflib
from defusedxml import ElementTree
from rdflib.compare import isomorphic
from rdflib.plugins.parsers.jsonld import to_rdf
from rdflib.plugins.serializers.jsonld import from_rdf
from rdflib import BNode, Dataset, Graph, Literal, OWL, RDF, RDFS, SH, URIRef, XSD
from owlrl import DeductiveClosure, OWLRL_Semantics
from owlrl.Namespaces import ERRNS

MAX_BYTES = 2 * 1024 * 1024
OUTPUT_BYTES = 8 * 1024 * 1024
FORMATS = {".jsonld": "json-ld", ".json-ld": "json-ld", ".ttl": "turtle",
           ".nt": "nt", ".rdf": "xml", ".xml": "xml", ".owl": "xml"}
MAX_EDGES = 200
NAME = URIRef("urn:paikp:vocab:name")
SCHEMA = {
    namespace[local]: f"{prefix}:{local}"
    for prefix, namespace, terms in (
        ("rdfs", RDFS, ("subClassOf", "subPropertyOf", "domain", "range")),
        ("owl", OWL, ("equivalentClass", "equivalentProperty", "inverseOf", "disjointWith")),
    )
    for local in terms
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


def rdf_format(path):
    fmt = FORMATS.get(path.suffix.lower())
    if not fmt:
        raise InvalidInput("확장자는 .jsonld, .ttl, .nt 또는 .rdf여야 합니다.")
    return fmt


class SingleGraphDataset(Dataset):
    # Reject named graphs before RDFLib folds urn:x-rdflib:default into the default graph.
    def get_context(self, identifier, *args, **kwargs):
        raise InvalidInput("이름 있는 그래프를 지원하지 않습니다.")


def parse(data, fmt):
    if fmt == "json-ld":
        document = json.loads(data)
        guard_contexts(document)
        dataset = SingleGraphDataset()
        graph = to_rdf(document, dataset, base=dataset.absolutize(""), version=1.1)
    else:
        if fmt == "xml":
            ElementTree.fromstring(data, forbid_dtd=True)
        graph = Graph().parse(data=data, format=fmt)
    if (None, OWL.imports, None) in graph:
        raise InvalidInput("owl:imports는 허용하지 않습니다. 필요한 정의를 한 파일로 제공하세요.")
    for triple in graph:
        for term in triple:
            iri = term.datatype if isinstance(term, Literal) else term
            if isinstance(iri, URIRef) and str(iri).lower().startswith("file:"):
                raise InvalidInput("파일 IRI나 기준 없는 상대 IRI를 허용하지 않습니다.")
    return graph


def read_graph(stream, fmt="json-ld"):
    data = stream.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise InvalidInput("입력이 2 MiB를 초과합니다.")
    return parse(data, fmt)


def load(path):
    if not path.is_file():
        raise InvalidInput("입력은 로컬 일반 파일이어야 합니다.")
    with path.open("rb") as stream:
        return read_graph(stream, rdf_format(path))


def save(graph, path):
    fmt = rdf_format(path)
    if fmt == "json-ld":
        # Preserve lexical forms, including leading zeros in typed literals.
        data = json.dumps(from_rdf(graph, use_native_types=False), ensure_ascii=False).encode()
    else:
        data = graph.serialize(format=fmt, encoding="utf-8")
    if len(data) > OUTPUT_BYTES:
        raise InvalidInput("출력이 8 MiB를 초과합니다.")
    if not isomorphic(graph, parse(data, fmt)):
        # Turtle shorthand can normalize numeric literals. N-Triples is a Turtle subset.
        if fmt != "turtle":
            raise InvalidInput("변환 시 RDF 그래프가 달라져 저장하지 않았습니다.")
        data = graph.serialize(format="nt", encoding="utf-8")
        if len(data) > OUTPUT_BYTES or not isomorphic(graph, parse(data, fmt)):
            raise InvalidInput("변환 시 크기 제한을 넘거나 RDF 그래프가 달라져 저장하지 않았습니다.")
    with path.open("xb") as stream:
        stream.write(data)


def infer(graph):
    if len(graph) > 10000:
        raise InvalidInput("추론 입력은 10,000개 삼중항 이내여야 합니다.")
    closure = Graph()
    closure += graph
    DeductiveClosure(OWLRL_Semantics).expand(closure)
    delta = closure - graph
    warnings = ["OWL RL 모순: " + str(msg)[:400] for msg in delta.objects(None, ERRNS.error)]
    for p in set(graph.predicates()):
        if p in {OWL.minCardinality, OWL.cardinality, OWL.minQualifiedCardinality,
                 OWL.qualifiedCardinality, OWL.hasSelf, OWL.disjointUnionOf,
                 OWL.datatypeComplementOf, OWL.withRestrictions}:
            warnings.append(f"OWL RL 지원 범위 밖의 공리: owl:{p.split('#')[-1]}")
        if p in {OWL.maxCardinality, OWL.maxQualifiedCardinality} and any(
            str(bound) not in ("0", "1") for bound in graph.objects(None, p)
        ):
            warnings.append(f"OWL RL은 owl:{p.split('#')[-1]}의 0과 1만 지원합니다.")
    if any((None, RDFS.subClassOf, node) in graph
           or (None, OWL.equivalentClass, node) in graph
           or (node, OWL.equivalentClass, None) in graph
           for node in graph.subjects(OWL.someValuesFrom)):
        warnings.append("OWL RL은 상위 클래스의 owl:someValuesFrom 제한을 지원하지 않습니다.")
    if any(str(p).startswith(str(SH)) for p in graph.predicates()):
        warnings.append("SHACL 제약 조건은 검사하지 않았습니다.")
    return delta, sorted(warnings)


def reason(graph, output):
    delta, warnings = infer(graph)
    diagnostics = set(delta.subjects(RDF.type, ERRNS.ErrorMessage))
    inferred = Graph()
    for s, p, o in delta:
        if isinstance(s, Literal) or not isinstance(p, URIRef) or s in diagnostics:
            continue
        if s == o and p in {OWL.sameAs, OWL.equivalentClass, OWL.equivalentProperty,
                             RDFS.subClassOf, RDFS.subPropertyOf}:
            continue
        if str(s).startswith((str(OWL), str(RDF), str(RDFS), str(XSD))):
            continue
        inferred.add((s, p, o))
    save(inferred, output)
    return {"asserted": len(graph), "inferred": len(inferred),
            "warnings": warnings[:20], "truncated": len(warnings) > 20}


def analyze(graph):
    names = {s: str(name) for s, name in graph.subject_objects(NAME) if isinstance(name, Literal)}
    delta, warnings = infer(graph)
    edges = sorted({
        (names[s], SCHEMA[p], names[o]) for s, p, o in delta
        if p in SCHEMA and s in names and o in names and names[s] != names[o]
    }, key=lambda edge: (edge[2] == "Entity", edge[1] in {"rdfs:domain", "rdfs:range"}, edge))
    return {
        "inferred": [{"source": s, "predicate": p, "target": o} for s, p, o in edges[:MAX_EDGES]],
        "warnings": warnings[:20],
        "truncated": len(edges) > MAX_EDGES or len(warnings) > 20,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("analyze")
    for name in ("convert", "reason"):
        command = commands.add_parser(name)
        command.add_argument("source", type=Path)
        command.add_argument("output", type=Path)
        if name == "reason":
            command.add_argument("--facts", type=Path)
    args = parser.parse_args()
    if args.command == "analyze":
        report = analyze(read_graph(sys.stdin.buffer))
    elif args.command == "reason":
        graph = load(args.source)
        if args.facts:
            # Blank node labels are local to each document, even in JSON-LD.
            nodes = defaultdict(BNode)
            for triple in load(args.facts):
                graph.add(tuple(nodes[t] if isinstance(t, BNode) else t for t in triple))
        report = reason(graph, args.output)
    else:
        save(load(args.source), args.output)
        return
    data = json.dumps(report, ensure_ascii=False).encode()
    if len(data) > OUTPUT_BYTES:
        raise InvalidInput("분석 결과가 8 MiB를 초과합니다.")
    sys.stdout.buffer.write(data + b"\n")


def timed_out():
    os.write(2, "실행 시간 30초를 초과했습니다.\n".encode())
    os._exit(1)


if __name__ == "__main__":
    sys.addaudithook(offline)
    rdflib.NORMALIZE_LITERALS = False
    if sys.platform.startswith("linux"):
        import resource
        resource.setrlimit(resource.RLIMIT_AS, (512 * 1024**2, 512 * 1024**2))
    timer = threading.Timer(30, timed_out)
    timer.daemon = True
    timer.start()
    try:
        main()
    except FileExistsError:
        sys.exit("이미 있는 출력 파일을 덮어쓸 수 없습니다.")
    except InvalidInput as error:
        print(error, file=sys.stderr)
        sys.exit(65)  # EX_DATAERR, also used on Windows.
    except Exception as error:
        sys.exit(f"RDF 처리 실패 ({type(error).__name__}). 입력 형식과 제한을 확인하세요.")
