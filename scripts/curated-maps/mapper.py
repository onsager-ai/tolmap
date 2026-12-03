"""Stage verified source blobs and build a curated map in an offline sandbox."""

import hashlib
import json
import os
from pathlib import Path
import re
import resource
import subprocess
import sys


MIB = 1024 * 1024
MAX_FILES = 1000
MAX_SOURCE = 25 * MIB
MAX_PAGE = 20 * MIB
MARKER = ".tolmap-opt-out"
EXTENSIONS = {".py": "py", ".go": "go", ".ts": "ts", ".tsx": "ts", ".rs": "rs"}
SHA = re.compile(r"[0-9a-f]{40}")


class Refused(ValueError):
    pass


def require(condition, message):
    if not condition:
        raise Refused(message)


def sha(value):
    require(isinstance(value, str) and SHA.fullmatch(value), "invalid Git commit or object id")
    return value


def read_bytes(path, limit):
    with path.open("rb") as stream:
        data = stream.read(limit + 1)
    require(len(data) <= limit, f"{path.name} exceeds its size limit")
    return data


def read_json(path, limit=MAX_PAGE):
    return json.loads(read_bytes(path, limit))


def safe_source_path(value):
    require(
        len(value.encode()) <= 512
        and all(part not in ("", ".", "..") and not part.startswith(".")
                for part in value.split("/"))
        and "\\" not in value and all(ord(char) >= 32 and ord(char) != 127 for char in value),
        "unsafe eligible source path",
    )


def source_files(tree):
    require(tree["truncated"] is False, "GitHub returned an incomplete source tree")
    files = {}
    total = 0
    for entry in tree["tree"]:
        path = entry["path"]
        require(path != MARKER, "repository has opted out")
        if entry["type"] != "blob" or entry["mode"] not in ("100644", "100755"):
            continue
        language = EXTENSIONS.get(Path(path).suffix)
        if language is None:
            continue
        size = entry["size"]
        require(type(size) is int and size >= 0 and path not in files, "invalid Git tree")
        files[path] = (sha(entry["sha"]), size, language)
        total += size
        require(len(files) <= MAX_FILES and total <= MAX_SOURCE, "repository exceeds source limits")
    require(files, "repository has no supported source files")
    return files


def approved_sources(files, languages):
    wanted = {}
    for path, entry in files.items():
        basename = path.rsplit("/", 1)[-1]
        if (entry[2] in languages and not any(part.startswith(".") for part in path.split("/"))
                and basename != "setup.py" and ".config." not in basename):
            safe_source_path(path)
            wanted[path] = entry
    require(wanted, "no approved languages have source files")
    return wanted


def stage_blobs(stream, source, wanted):
    """Write approved blobs into a fresh private source directory."""
    for path, (blob, size, _) in sorted(wanted.items()):
        expected = f"{blob} blob {size}\n".encode()
        require(stream.readline(len(expected) + 1) == expected, "source does not match the Git tree")
        data = stream.read(size)
        require(len(data) == size and stream.read(1) == b"\n"
                and hashlib.sha1(f"blob {size}\0".encode() + data).hexdigest() == blob,
                "source does not match the Git blob")
        require(not data.startswith(b"version https://git-lfs.github.com/spec/v1"),
                "source contains a Git LFS pointer")
        target = source / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
    require(not stream.read(1), "Git returned extra source data")


def mapping_limits():
    resource.setrlimit(resource.RLIMIT_CPU, (60, 60))
    resource.setrlimit(resource.RLIMIT_AS, (256 * MIB, 256 * MIB))
    resource.setrlimit(resource.RLIMIT_FSIZE, (MAX_PAGE, MAX_PAGE))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))


def map_offline(binary, libraries, source, output, languages):
    """Run the trusted mapper on staged source with an empty output directory."""
    require(sys.platform == "linux" and os.geteuid() != 0, "a non-root Linux sandbox is required")
    require(binary.is_file() and libraries.is_dir(), "trusted mapper and library directory required")
    command = [
        "/usr/bin/bwrap", "--unshare-all", "--unshare-user", "--disable-userns",
        "--die-with-parent", "--new-session", "--cap-drop", "ALL", "--clearenv",
        "--setenv", "HOME", "/nonexistent", "--setenv", "PATH", "/nonexistent",
        "--setenv", "LD_LIBRARY_PATH", "/runtime",
        "--ro-bind", "/usr/lib", "/usr/lib", "--ro-bind", "/lib", "/lib",
        "--ro-bind", "/lib64", "/lib64", "--ro-bind", str(libraries), "/runtime",
        "--ro-bind", str(binary), "/mapper", "--ro-bind", str(source), "/source",
        "--bind", str(output), "/out", "--size", str(32 * MIB), "--tmpfs", "/tmp",
        "--chdir", "/source",
        "/mapper", "build-curated", "/source", "--out", "/out",
    ]
    for language in languages:
        command += ["--lang", language]
    # The mapper has no source-controlled config, command search path, network,
    # Git objects, credentials or writable mounts outside its fresh scratch.
    # RLIMIT_CPU measures mapper CPU while the timeout also bounds wall time.
    subprocess.run(command, check=True, timeout=60, preexec_fn=mapping_limits,
                   stdin=subprocess.DEVNULL, env={"PATH": "/usr/bin:/bin"})


def load_published_map(map_path, symbol_files):
    map_doc = read_json(map_path)
    require(0 < len(map_doc["F"]) <= MAX_FILES, "map exceeds file limit or is empty")
    symbols = {}
    size = map_path.stat().st_size
    for name, data in symbol_files:
        size += len(data)
        require(size <= MAX_PAGE, "map and symbols exceed page size limit")
        district = name.removesuffix(".json")
        symbol_doc = json.loads(data)
        require(name == district + ".json" and district in map_doc["districts"]
                and str(symbol_doc["district"]) == district and district not in symbols,
                "symbols do not match map districts")
        symbols[district] = symbol_doc
    return {"map": map_doc, "symbols": symbols}


def snapshot_from_build(output):
    symbol_dir = output / "map.symbols"
    data = load_published_map(
        output / "map.json",
        ((path.name, read_bytes(path, MAX_PAGE)) for path in sorted(symbol_dir.iterdir())),
    )
    require(data["map"]["districts"].keys() == data["symbols"].keys(), "missing district symbols")
    return data
