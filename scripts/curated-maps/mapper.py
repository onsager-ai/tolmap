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
BUNDLE_VERSION = 3
EDGE_KINDS = [
    "unknown", "call", "extends", "implements", "overrides", "annotation",
    "decorator", "value", "possible_implementation",
]
MAGIC = b"TOLMAP3\n"
END = 2**32 - 1
MARKER = ".tolmap-opt-out"
EXTENSIONS = {".py": "py", ".go": "go", ".ts": "ts", ".tsx": "ts", ".rs": "rs"}
SHA = re.compile(r"[0-9a-f]{40}")


class Refused(ValueError):
    pass


class ExportLimit(Refused):
    def __init__(self, parts, component, rejected_bytes, requested_total):
        super().__init__("map export exceeds total byte limit")
        self.parts = parts
        self.component = component
        self.rejected_bytes = rejected_bytes
        self.requested_total = requested_total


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


def map_offline(binary, libraries, source, languages, *, launch=subprocess.Popen,
                scratch_bytes=MAX_SCRATCH, include_tests=False, receiver_timeout=60,
                export_bytes=MAX_SCRATCH, observe=None):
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
        "--size", str(scratch_bytes), "--tmpfs", "/tmp", "--dir", "/tmp/out",
        "--remount-ro", "/",
        "--chdir", "/source",
        "/mapper", "build-curated", "/source", "--out", "/tmp/out",
    ]
    for language in languages:
        command += ["--lang", language]
    if include_tests:
        command.append("--include-tests")
    # No writable host filesystem is mounted. A pipe transports individual
    # frames, each smaller than RLIMIT_FSIZE, with independent receiver bounds.
    with launch(command, preexec_fn=mapping_limits, stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE, env={"PATH": "/usr/bin:/bin"}) as process:
        deadline = time.monotonic() + receiver_timeout
        eof = False

        def read(size):
            nonlocal eof
            data = bytearray()
            while len(data) < size:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not select.select([process.stdout], [], [], remaining)[0]:
                    raise subprocess.TimeoutExpired(command, receiver_timeout)
                part = os.read(process.stdout.fileno(), size - len(data))
                if not part:
                    eof = True
                    break
                data.extend(part)
            return bytes(data)

        try:
            if observe is not None:
                observe("start", 0)
            bundle = receive_bundle(read, export_bytes=export_bytes, observe=observe)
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


def receive_bundle(read, *, export_bytes=MAX_SCRATCH, observe=None):
    require(read(len(MAGIC)) == MAGIC, "missing mapper export header")
    if observe is not None:
        observe("header", 0)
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
        if component == previous:
            require(len(parts[component][-1]) == PART_BYTES, "short non-final mapper frame")
        else:
            require(len(parts) <= MAX_FILES, "too many map components")
        total += size
        if total > export_bytes:
            raise ExportLimit(parts, component, size, total)
        chunk = read(size)
        require(len(chunk) == size, "incomplete mapper frame")
        parts.setdefault(component, []).append(chunk)
        if observe is not None:
            observe("part", size)
        previous = component
    if observe is not None:
        observe("validate", 0)
    return validate_bundle(parts, export_bytes=export_bytes)


def split_document(doc):
    data = json.dumps(doc, ensure_ascii=False, separators=(",", ":")).encode()
    require(len(data) <= MAX_SCRATCH, "map document exceeds total export limit")
    return [data[pos:pos + PART_BYTES] for pos in range(0, len(data), PART_BYTES)]


def index_value(value):
    # Global indices and encoded geometry must be precise JS integers.
    return type(value) is int and 0 <= value < 2**53


def contours(value):
    return type(value) is list and all(
        type(ring) is list and len(ring) >= 6 and len(ring) % 2 == 0
        and all(type(coordinate) is int and abs(coordinate) < 2**53 for coordinate in ring)
        for ring in value
    )


def validate_district(doc, component, file_ids, file_districts, global_rows,
                      expected_incoming):
    """Check the Rust DistrictSymbols wire shape and renderer references."""
    require(type(doc) is dict and index_value(doc.get("district"))
            and doc["district"] == component - 1 and type(doc.get("files")) is list
            and all(index_value(i) for i in doc["files"]) and doc["files"] == file_ids,
            "symbols do not match map districts")
    require(type(doc.get("bundle_version")) is int and doc["bundle_version"] == BUNDLE_VERSION
            and "kinds" not in doc, "invalid district bundle version or legend")
    files = set(file_ids)
    indices, symbols = doc.get("symbol_indices"), doc.get("symbols")
    require(type(indices) is list and type(symbols) is list and len(indices) == len(symbols)
            and all(index_value(i) for i in indices) and len(set(indices)) == len(indices),
            "invalid district symbol indices")
    rows = dict(zip(indices, symbols))
    for i, row in rows.items():
        require(type(row) is list and len(row) in (7, 8)
                and all(index_value(row[j]) for j in (0, 2, 3, 4, 6))
                and row[0] < len(file_districts) and type(row[1]) is str and row[2] <= 6
                and row[3] <= row[4] and (row[5] == -1 and type(row[5]) is int or index_value(row[5]))
                and row[5] != i and (len(row) == 7 or type(row[7]) is bool),
                "invalid district symbol row")
        # A remote endpoint may omit its parent in this document. The
        # owning district includes all symbols for its local files.
        require(global_rows.setdefault(i, row) == row, "inconsistent global symbol row")
    edges = doc.get("edges")
    require(type(edges) is list, "invalid district symbol edges")
    remote = set()
    seen_edges = set()
    for edge in edges:
        require(type(edge) is list and len(edge) == 4 and all(index_value(i) for i in edge)
                and edge[0] in rows and edge[1] in rows and edge[2] > 0
                and edge[3] < len(EDGE_KINDS), "invalid district symbol edge")
        source, target, _, kind = edge
        require(rows[source][0] in files, "symbol edge outside its source district")
        key = (source, target, kind)
        require(key not in seen_edges, "duplicate district symbol edge")
        seen_edges.add(key)
        if rows[target][0] not in files:
            remote.add(target)
            expected_incoming.setdefault(str(target), set()).add(component - 1)
    require(all(row[0] in files or i in remote for i, row in rows.items()),
            "district includes unrelated remote symbols")
    local = {i for i, row in rows.items() if row[0] in files}
    incoming = doc.get("incoming")
    require(type(incoming) is dict and incoming.keys() <= {str(i) for i in local},
            "invalid incoming symbol membership")
    valid_sources = set(file_districts) - {component - 1}
    for sources in incoming.values():
        require(type(sources) is list and 0 < len(sources) <= len(valid_sources)
                and all(type(source) is int and source in valid_sources for source in sources)
                and sources == sorted(set(sources)), "invalid incoming source districts")
    parents = {}
    for i in local:
        parent = rows[i][5]
        if parent in rows and rows[parent][0] == rows[i][0]:
            parents[i] = parent
    checked = set()
    for i in parents:
        chain = set()
        while i in parents and i not in checked:
            require(i not in chain, "cyclic district symbol parents")
            chain.add(i)
            i = parents[i]
        checked.update(chain)
    rings = doc.get("symbol_rings")
    require(rings is None or (type(rings) is list and len(rings) == len(indices)
                             and all(ring is None or contours(ring) for ring in rings)),
            "invalid district symbol contours")
    counts = doc.get("module_code_lines")
    require(type(counts) is dict and counts.keys() <= {str(i) for i in files}
            and all(index_value(value) for value in counts.values()), "invalid district module lines")
    for key, allowed in (("module_rings", files), ("header_rings", rows)):
        rings = doc.get(key)
        require(rings is None or (type(rings) is dict and rings.keys() <= {str(i) for i in allowed}
                                 and all(contours(value) for value in rings.values())),
                "invalid district module or header contours")
    return local, incoming, sum(edge[2] for edge in edges)


def validate_bundle(parts, *, overview_only=False, export_bytes=MAX_SCRATCH):
    """Validate one JSON component at a time and retain its bounded parts."""
    require(0 in parts and len(parts) <= MAX_FILES + 1, "invalid map component count")
    total = 0
    for shards in parts.values():
        require(shards and all(len(part) == PART_BYTES for part in shards[:-1])
                and 0 < len(shards[-1]) <= PART_BYTES, "invalid map component sizes")
        total += sum(map(len, shards))
        require(total <= export_bytes, "map export exceeds total byte limit")
    doc = json.loads(b"".join(parts[0]))
    require(type(doc) is dict and type(doc.get("F")) is list and type(doc.get("N")) is list
            and 0 < len(doc["F"]) == len(doc["N"]) <= MAX_FILES
            and type(doc.get("districts")) is dict, "map exceeds file limit or is invalid")
    require(type(doc.get("bundle_version")) is int and doc["bundle_version"] == BUNDLE_VERSION
            and doc.get("symbol_edge_kinds") == EDGE_KINDS, "invalid bundle version or symbol edge legend")
    test_files = doc.get("test_files", [])
    require(type(test_files) is list
            and all(type(index) is int and 0 <= index < len(doc["F"]) for index in test_files)
            and test_files == sorted(set(test_files)), "invalid test file indices")
    files = set()
    district_files = {}
    file_districts = []
    for index, (path, row) in enumerate(zip(doc["F"], doc["N"])):
        safe_source_path(path)
        require(path not in files and type(row) is list and len(row) == 11
                and type(row[0]) is int and 0 <= row[0] < END - 1,
                "invalid map file or district")
        files.add(path)
        district_files.setdefault(row[0] + 1, []).append(index)
        file_districts.append(row[0])
    require({str(component - 1) for component in district_files} == doc["districts"].keys(),
            "mapped files do not match map districts")
    if overview_only:
        require(parts.keys() == {0}, "unexpected fixture district symbols")
        return parts
    require(parts.keys() == {0, *district_files}, "missing or unexpected district symbols")
    require(doc.get("S") == doc.get("U") == {}, "hierarchical overview contains legacy symbols")
    global_rows = {}
    expected_incoming = {}
    incoming = {}
    owned = set()
    occurrences = 0
    for component, shards in parts.items():
        if component:
            local, directory, count = validate_district(
                json.loads(b"".join(shards)), component, district_files[component],
                file_districts, global_rows, expected_incoming,
            )
            owned.update(local)
            incoming.update(directory)
            occurrences += count
    require(index_value(occurrences), "symbol edge counts exceed safe integer range")
    require(owned == global_rows.keys()
            and (not owned or owned == set(range(len(owned))))
            and all(row[5] == -1 or row[5] in owned
                    for row in global_rows.values()),
            "global symbols do not match their owning districts")
    require(incoming == {target: sorted(sources) for target, sources in expected_incoming.items()},
            "incoming directory does not match source-owned symbol edges")
    return parts
