"""Exercise the source caps and compare two sandboxed mapper builds."""

import argparse
import hashlib
import io
from pathlib import Path
import tempfile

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
    assert len(files) == 3  # count all supported source blobs, even skipped paths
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


def check_mapping(root, binary, libraries):
    source = root / "synthetic"
    source.mkdir()
    blobs = {}
    for index in range(12):
        next_file = (index + 1) % 12
        blobs[f"unit{index}.py"] = (
            f"from unit{next_file} import measure{next_file}\n\n"
            f"def measure{index}(value):\n"
            f"    return value if value > {index} else measure{next_file}(value + 1)\n"
        ).encode()
    wanted = mapper.approved_sources(mapper.source_files(source_tree(blobs)), ["py"])
    mapper.stage_blobs(blob_stream(wanted, blobs), source, wanted)
    outputs = []
    output_dirs = []
    for index in range(2):
        output = root / f"out{index}"
        output.mkdir()
        mapper.map_offline(binary, libraries, source, output, ["py"])
        outputs.append(mapper.snapshot_from_build(output))
        output_dirs.append(output)
    assert outputs[0] == outputs[1]
    assert len(outputs[0]["map"]["F"]) == 12 and outputs[0]["symbols"]
    first, second = output_dirs
    artifacts = [Path("map.json"), *(Path("map.symbols", f"{district}.json")
                                   for district in outputs[0]["symbols"])]
    for artifact in artifacts:
        assert (first / artifact).read_bytes() == (second / artifact).read_bytes(), artifact


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mapper", required=True, type=Path)
    parser.add_argument("--libraries", required=True, type=Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        check_input(root)
        print("Source limits and blob verification passed", flush=True)
        check_mapping(root, args.mapper.resolve(strict=True), args.libraries.resolve(strict=True))
    print("Two sandboxed builds produced byte-identical maps and district symbols")
