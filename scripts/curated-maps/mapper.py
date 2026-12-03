"""Stage verified source blobs and build a curated map in an offline sandbox."""

import hashlib
import json
import os
from pathlib import Path
import re
import resource
import select
import struct
import subprocess
import sys
import time


MIB = 1024 * 1024
MAX_FILES = 1000
MAX_SOURCE = 25 * MIB
MAX_PAGE = 20 * MIB
MAX_SCRATCH = 32 * MIB
PART_BYTES = MIB
MAGIC = b"TOLMAP1\n"
END = 2**32 - 1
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
        isinstance(value, str) and len(value.encode()) <= 512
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


def map_offline(binary, libraries, source, languages, *, launch=subprocess.Popen):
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
    # No writable host filesystem is mounted. A pipe transports individual
    # frames, each smaller than RLIMIT_FSIZE, with independent receiver bounds.
    with launch(command, preexec_fn=mapping_limits, stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE, env={"PATH": "/usr/bin:/bin"}) as process:
        deadline = time.monotonic() + 60
        eof = False

        def read(size):
            nonlocal eof
            data = bytearray()
            while len(data) < size:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not select.select([process.stdout], [], [], remaining)[0]:
                    raise subprocess.TimeoutExpired(command, 60)
                part = os.read(process.stdout.fileno(), size - len(data))
                if not part:
                    eof = True
                    break
                data.extend(part)
            return bytes(data)

        try:
            bundle = receive_bundle(read)
            status = process.wait(timeout=max(0, deadline - time.monotonic()))
        except BaseException:
            # A mapper that exits before producing a stream should retain its
            # process error. A live producer of invalid frames is terminated.
            try:
                status = process.wait(timeout=max(0, deadline - time.monotonic())) if eof else process.poll()
            except subprocess.TimeoutExpired:
                process.kill()
                raise
            if status:
                raise subprocess.CalledProcessError(status, command) from None
            if status is None:
                process.kill()
            raise
        if status:
            raise subprocess.CalledProcessError(status, command)
    return bundle


def receive_bundle(read):
    require(read(len(MAGIC)) == MAGIC, "missing mapper export header")
    parts = {}
    previous = -1
    total = 0
    while True:
        header = read(8)
        require(len(header) == 8, "incomplete mapper frame header")
        component, size = struct.unpack(">II", header)
        if component == END:
            require(size == 0 and not read(1), "extra mapper output")
            break
        require(component >= previous and 0 < size <= PART_BYTES,
                "invalid mapper frame order or size")
        if component != previous:
            require(len(parts) <= MAX_FILES, "too many map components")
            parts[component] = []
        else:
            require(len(parts[component][-1]) == PART_BYTES, "short non-final mapper frame")
        total += size
        require(total <= MAX_SCRATCH, "map export exceeds total byte limit")
        chunk = read(size)
        require(len(chunk) == size, "incomplete mapper frame")
        parts[component].append(chunk)
        previous = component
    return validate_bundle(parts)


def validate_bundle(parts, *, legacy=False):
    """Validate one JSON component at a time and retain its bounded parts."""
    require(0 in parts and len(parts) <= MAX_FILES + 1, "invalid map component count")
    total = 0
    for shards in parts.values():
        require(shards and all(len(part) == PART_BYTES for part in shards[:-1])
                and 0 < len(shards[-1]) <= PART_BYTES, "invalid map component sizes")
        total += sum(map(len, shards))
        require(total <= MAX_SCRATCH, "map export exceeds total byte limit")
    doc = json.loads(b"".join(parts[0]))
    require(type(doc) is dict and type(doc.get("F")) is list and type(doc.get("N")) is list
            and 0 < len(doc["F"]) == len(doc["N"]) <= MAX_FILES
            and type(doc.get("districts")) is dict, "map exceeds file limit or is invalid")
    files = set()
    district_files = {}
    for index, (path, row) in enumerate(zip(doc["F"], doc["N"])):
        safe_source_path(path)
        require(path not in files and type(row) is list and len(row) == 11
                and type(row[0]) is int and 0 <= row[0] < END - 1,
                "invalid map file or district")
        files.add(path)
        district_files.setdefault(row[0] + 1, []).append(index)
    require({str(component - 1) for component in district_files} == doc["districts"].keys(),
            "mapped files do not match map districts")
    require((legacy and parts.keys() == {0}) or parts.keys() == {0, *district_files},
            "missing or unexpected district symbols")
    for component, shards in parts.items():
        if component:
            symbol_doc = json.loads(b"".join(shards))
            require(type(symbol_doc) is dict and type(symbol_doc.get("district")) is int
                    and symbol_doc["district"] == component - 1
                    and symbol_doc.get("files") == district_files[component],
                    "symbols do not match map districts")
    return parts
