"""Exercise the source caps and compare two sandboxed mapper builds."""

import argparse
import hashlib
import io
import json
from pathlib import Path
import struct
import subprocess
import tempfile

import curate
import mapper


def refuses(action):
    try:
        action()
    except mapper.Refused:
        return
    raise AssertionError("expected refusal")


def source_tree(blobs):
    return {
        "truncated": False,
        "tree": [
            {
                "path": path, "mode": "100644", "type": "blob", "size": len(data),
                "sha": hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest(),
            } for path, data in blobs.items()
        ],
    }


def blob_stream(wanted, blobs):
    return io.BytesIO(b"".join(
        f"{blob} blob {size}\n".encode() + blobs[path] + b"\n"
        for path, (blob, size, _) in sorted(wanted.items())
    ))


def check_input(root):
    blobs = {"code.py": b"def run(): pass\n", "setup.py": b"raise SystemExit", "go.mod": b"module unused",
             ".git/hooks/bait.py": b"raise SystemExit"}
    tree = source_tree(blobs)
    tree["tree"].extend([
        {"path": "linked.py", "type": "blob", "mode": "120000"},
        {"path": "nested", "type": "commit", "mode": "160000"},
    ])
    files = mapper.source_files(tree)
    assert len(files) == 4  # count all supported source and metadata blobs, even skipped paths
    source = root / "source"
    source.mkdir()
    wanted = mapper.approved_sources(files, ["py"])
    mapper.stage_blobs(blob_stream(wanted, blobs), source, wanted)
    assert list(source.iterdir()) == [source / "code.py"]
    refuses(lambda: mapper.stage_blobs(blob_stream(wanted, {"code.py": b"def bad(): pass\n"}), source, wanted))
    refuses(lambda: mapper.stage_blobs(io.BytesIO(), source, wanted))
    pointer = {"code.py": b"version https://git-lfs.github.com/spec/v1\n"}
    wanted_pointer = mapper.source_files(source_tree(pointer))
    refuses(lambda: mapper.stage_blobs(blob_stream(wanted_pointer, pointer), source, wanted_pointer))
    refuses(lambda: mapper.approved_sources(mapper.source_files(source_tree({"a/../escape.py": b""})), ["py"]))
    refuses(lambda: mapper.source_files(source_tree({**blobs, mapper.MARKER: b""})))
    refuses(lambda: mapper.source_files({"truncated": True, "tree": []}))
    refuses(lambda: mapper.source_files(source_tree({f"{i}.py": b"" for i in range(1001)})))
    tree = source_tree({"large.py": b""})
    tree["tree"][0]["size"] = mapper.MAX_SOURCE + 1
    refuses(lambda: mapper.source_files(tree))
    tree = source_tree({"main.go": b"package main\n", "go.mod": b"module example.com/local\n"})
    tree["tree"][1]["size"] = mapper.MAX_SOURCE
    refuses(lambda: mapper.source_files(tree))
    refuses(lambda: mapper.source_files(source_tree({
        "main.ts": b"", **{f"pkg{i}/tsconfig.json": b"{}" for i in range(mapper.MAX_FILES)},
    })))


WELL_KNOWN = "apps/marketing/src/pages/.well-known/security.txt.ts"


def synthetic_sources():
    blobs = {
        "services/core/go.mod": b"module example.com/curated\n",
        "services/core/cmd/main.go": (
            b'package main\nimport "example.com/curated/lib"\nfunc main() { lib.Measure() }\n'
        ),
        "services/core/lib/measure.go": b"package lib\nfunc Measure() int { return 1 }\n",
        "frontend/tsconfig.app.json": b'{"compilerOptions":{"paths":{"@local/*":["src/*"]}}}',
        "frontend/src/main.ts": (
            b'import { target } from "@local/target";\n'
            b'import { security } from "../../apps/marketing/src/pages/.well-known/security.txt";\n'
            b'export const result = target + security;\n'
        ),
        "frontend/src/target.ts": b"export const target = 1;\n",
        "frontend/package.json": b"{}",
        WELL_KNOWN: b"export const security = 1;\n",
        "frontend/src/comment-only.ts": b"// Documents a reserved entry point.\n",
        "frontend/src/empty.ts": b"",
        "frontend/src/fixture.test.ts": b"export const test = 1;\n",
        ".repos/mirror/copied.ts": b"export const copied = 1;\n",
    }
    for index in range(12):
        next_file = (index + 1) % 12
        blobs[f"unit{index}.py"] = (
            f"from unit{next_file} import measure{next_file}\n\n"
            f"def measure{index}(value):\n"
            f"    return value if value > {index} else measure{next_file}(value + 1)\n"
        ).encode()
    return blobs


def check_mapping(root, binary, libraries):
    source = root / "synthetic"
    source.mkdir()
    blobs = synthetic_sources()
    languages = ["py", "go", "ts"]
    wanted = mapper.approved_sources(mapper.source_files(source_tree(blobs)), languages)
    assert set(wanted) == blobs.keys() - {"frontend/package.json", ".repos/mirror/copied.ts"}
    altered = {**blobs, "services/core/go.mod": b"module example.com/altered\n"}
    refuses(lambda: mapper.stage_blobs(blob_stream(wanted, altered), source, wanted))
    mapper.stage_blobs(blob_stream(wanted, blobs), source, wanted)
    assert (source / WELL_KNOWN).is_file() and not (source / ".repos").exists()
    first = mapper.map_offline(binary, libraries, source, languages)
    try:
        mapper.map_offline(binary, libraries, root, ["rs"])
    except subprocess.CalledProcessError:
        pass
    else:
        raise AssertionError("mapper accepted a tree without Rust source")
    second = mapper.map_offline(binary, libraries, source, languages)
    assert first == second
    doc = json.loads(b"".join(first[0]))
    files = doc["F"]
    assert len(files) == 19 and len(first) > 1 and WELL_KNOWN in files
    assert doc["S"] == doc["U"] == {}
    assert doc["excluded_tests"] == 1 and "frontend/src/fixture.test.ts" not in files
    assert "test_files" not in doc
    assert not any(path.startswith(".repos/") for path in files)
    for path in ("frontend/src/comment-only.ts", "frontend/src/empty.ts"):
        assert doc["C"][files.index(path)] == 0
    imports = {(files[a], files[b]) for a, b in doc["E"]}
    assert ("services/core/cmd/main.go", "services/core/lib/measure.go") in imports
    assert ("frontend/src/main.ts", "frontend/src/target.ts") in imports
    with_tests = mapper.map_offline(binary, libraries, source, languages, include_tests=True)
    test_doc = json.loads(b"".join(with_tests[0]))
    assert test_doc["excluded_tests"] == 0
    assert [test_doc["F"][index] for index in test_doc["test_files"]] == ["frontend/src/fixture.test.ts"]
    assert set(test_doc["F"]) == {*files, "frontend/src/fixture.test.ts"}


def symbol_edge_documents():
    overview = {
        "F": ["left.py", "right.py", "other.py"],
        "N": [[district] + [0] * 10 for district in range(3)],
        "districts": {str(district): {} for district in range(3)},
        "bundle_version": mapper.BUNDLE_VERSION, "symbol_edge_kinds": mapper.EDGE_KINDS,
        "S": {}, "U": {},
    }
    rows = [[file, name, 1, 1, 1, -1, 1] for file, name in (
        (0, "caller"), (0, "local"), (1, "remote"),
    )]

    def district(d, indices, edges, incoming):
        return {
            "district": d, "files": [d], "symbol_indices": indices,
            "symbols": [rows[i] for i in indices], "edges": edges,
            "bundle_version": mapper.BUNDLE_VERSION, "incoming": incoming, "module_code_lines": {},
        }

    # The two directions are independent. Distinct kinds may share endpoints.
    left = district(0, [0, 1, 2], [[0, 1, 1, 0], [0, 2, 4, 2], [0, 2, 5, 1]], {"0": [1]})
    right = district(1, [0, 2], [[2, 0, 7, 1]], {"2": [0]})
    return {0: overview, 1: left, 2: right, 3: district(2, [], [], {})}


def check_symbol_edges():
    documents = symbol_edge_documents()
    overview, left, right, other = (documents[i] for i in range(4))

    def bundle(docs):
        return {component: mapper.split_document(doc) for component, doc in docs.items()}

    for components in ([0, 1, 2, 3], [0, 2, 1, 3]):
        mapper.validate_bundle(bundle({i: documents[i] for i in components}))

    for bad, component in (
        ({**overview, "bundle_version": 2}, 0),
        ({**overview, "symbol_edge_kinds": ["unknown", "extends", "call"]}, 0),
        ({**left, "kinds": mapper.EDGE_KINDS}, 1),
        ({**left, "edges": [*left["edges"], [0, 2, 9, 1]]}, 1),
        ({**left, "edges": [*left["edges"], [0, 2, 1, 99]]}, 1),
        ({**left, "edges": [*left["edges"], [0, 99, 1, 1]]}, 1),
        ({**left, "edges": [[0, 1, 0, 0], *left["edges"][1:]]}, 1),
        ({**left, "edges": [[0, 1, 2**53 - 1, 0], *left["edges"][1:]]}, 1),
        ({**left, "files": [1]}, 1),
        ({**left, "incoming": {"0": [1, 1]}}, 1),
        ({**left, "incoming": {"2": [1]}}, 1),
        ({**left, "incoming": {"0": [1, 2]}}, 1),
        ({**right, "incoming": {}}, 2),
        ({**right, "edges": [*right["edges"], left["edges"][2]]}, 2),
        ({**right, "symbol_indices": [0, 3], "edges": [[3, 0, 7, 1]], "incoming": {"3": [0]}}, 2),
        ({**other, "symbol_indices": [0], "symbols": [left["symbols"][0]]}, 3),
    ):
        refuses(lambda: mapper.validate_bundle(bundle({**documents, component: bad})))


def check_transfer():
    end = struct.pack(">II", mapper.END, 0)

    def frame(component, data):
        return struct.pack(">II", component, len(data)) + data

    fixture = next(curate.fixture_snapshots())
    parts = fixture["bundle"]
    map_doc = {**json.loads(b"".join(parts[0])), "padding": "x" * (mapper.PART_BYTES + 1)}
    district = json.loads(b"".join(parts[1]))
    frames = []
    for component, payload in {
        **parts, 0: mapper.split_document(map_doc),
        1: mapper.split_document({**district, "padding": "x" * mapper.MAX_PAGE}),
    }.items():
        frames.extend(frame(component, part) for part in payload)
    wire = mapper.MAGIC + b"".join(frames) + end
    received = mapper.receive_bundle(io.BytesIO(wire).read)
    assert len(received[0]) == 2 and len(received[1]) == 21
    assert len(wire) > mapper.MAX_PAGE and all(len(part) <= mapper.PART_BYTES
                                               for parts in received.values() for part in parts)
    for bad_stream in (
        mapper.MAGIC + struct.pack(">II", 0, mapper.PART_BYTES + 1),
        mapper.MAGIC + b"".join(frames[:-1]) + end,
        mapper.MAGIC + frames[0] + frame(1, b"{}") + frames[1] + end,
        wire + b"x",
    ):
        try:
            mapper.receive_bundle(io.BytesIO(bad_stream).read)
        except (mapper.Refused, json.JSONDecodeError):
            continue
        raise AssertionError("invalid chunk stream was accepted")
    for malformed in (
        {key: value for key, value in district.items() if key != "symbols"},
        {**district, "symbol_indices": []},
        {**district, "symbol_indices": [0] * len(district["symbols"])},
        {**district, "symbols": [[len(map_doc["F"]), "bad", 1, 1, 1, -1, 1, False], *district["symbols"][1:]]},
        {**district, "edges": [[2**32, 0, 1, 0]]},
        {**district, "symbol_rings": []},
        {**district, "header_rings": {"999999": [[0, 0, 1, 0, -1, 1]]}},
    ):
        refuses(lambda: mapper.validate_bundle({**parts, 1: mapper.split_document(malformed)}))
    over = frame(0, b"x" * mapper.PART_BYTES) * (mapper.MAX_SCRATCH // mapper.PART_BYTES + 1)
    refuses(lambda: mapper.receive_bundle(io.BytesIO(mapper.MAGIC + over + end).read))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mapper", required=True, type=Path)
    parser.add_argument("--libraries", required=True, type=Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        check_input(root)
        check_symbol_edges()
        check_transfer()
        print("Source limits and blob verification passed", flush=True)
        check_mapping(root, args.mapper.resolve(strict=True), args.libraries.resolve(strict=True))
    print("Two sandboxed builds produced byte-identical artifacts with Go and TS local imports")
