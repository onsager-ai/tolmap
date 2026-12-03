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
MAX_SCRATCH = 32 * MIB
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


def safe_source_path(value):
    require(
        len(value.encode()) <= 512
        and all(part not in ("", ".", "..", ".git") for part in value.split("/"))
        and "\\" not in value and all(ord(char) >= 32 and ord(char) != 127 for char in value),
        "unsafe eligible source path",
    )


def metadata_language(basename):
    if basename == "go.mod":
        return "go"
    if basename.startswith("tsconfig") and basename.endswith(".json"):
        return "ts"
    return None


def source_files(tree):
    require(tree["truncated"] is False, "GitHub returned an incomplete source tree")
    files = {}
    total = 0
    for entry in tree["tree"]:
        path = entry["path"]
        require(path != MARKER, "repository has opted out")
        if entry["type"] != "blob" or entry["mode"] not in ("100644", "100755"):
            continue
        entry_path = Path(path)
        language = EXTENSIONS.get(entry_path.suffix) or metadata_language(entry_path.name)
        if language is None:
            continue
        size = entry["size"]
        require(type(size) is int and size >= 0 and path not in files, "invalid Git tree")
        files[path] = (sha(entry["sha"]), size, language)
        total += size
        require(len(files) <= MAX_FILES and total <= MAX_SOURCE, "repository exceeds source limits")
    require(any(Path(path).suffix in EXTENSIONS for path in files),
            "repository has no supported source files")
    return files


def source_path_exclusions(path):
    parts = path.split("/")
    basename = parts[-1]
    return tuple(rule for rule, matched in (
        (".repos", len(parts) > 1 and parts[0] == ".repos"),
        (".git", ".git" in parts[:-1]),
        ("setup", basename == "setup.py"),
        ("config", ".config." in basename),
    ) if matched)


def approved_sources(files, languages):
    wanted = {}
    for path, entry in files.items():
        if entry[2] in languages and not source_path_exclusions(path):
            safe_source_path(path)
            wanted[path] = entry
    require(any(Path(path).suffix in EXTENSIONS for path in wanted),
            "no approved languages have source files")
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


def map_offline(binary, libraries, source, languages):
    """Run the trusted mapper and return its bounded artifact stream."""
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
        "--size", str(MAX_SCRATCH), "--tmpfs", "/tmp", "--dir", "/tmp/out",
        "--remount-ro", "/",
        "--chdir", "/source",
        "/mapper", "build-curated", "/source", "--out", "/tmp/out",
    ]
    for language in languages:
        command += ["--lang", language]
    # The writable filesystem is one bounded tmpfs, including build outputs
    # and temporary files. Stdout goes to an anonymous in-memory file, also
    # subject to RLIMIT_FSIZE. Discard it if the process fails.
    with os.fdopen(os.memfd_create("curated-map", os.MFD_CLOEXEC), "rb") as exported:
        subprocess.run(command, check=True, timeout=60, preexec_fn=mapping_limits,
                       stdin=subprocess.DEVNULL, stdout=exported, env={"PATH": "/usr/bin:/bin"})
        exported.seek(0)
        data = exported.read(MAX_PAGE + 1)
    require(len(data) <= MAX_PAGE, "map and symbols exceed page size limit")
    return data


def snapshot_from_build(payload):
    require(len(payload) <= MAX_PAGE, "map and symbols exceed page size limit")
    data = json.loads(payload)
    require(type(data) is dict and data.keys() == {"map", "symbols"}, "invalid mapper output")
    map_doc, symbols = data["map"], data["symbols"]
    require(type(map_doc) is dict and type(symbols) is dict
            and type(map_doc.get("F")) is list and 0 < len(map_doc["F"]) <= MAX_FILES
            and type(map_doc.get("districts")) is dict, "map exceeds file limit or is invalid")
    require(map_doc["districts"].keys() == symbols.keys(), "missing or unexpected district symbols")
    for district, symbol_doc in symbols.items():
        require(type(symbol_doc) is dict and type(symbol_doc.get("district")) is int
                and str(symbol_doc["district"]) == district, "symbols do not match map districts")
    return data
