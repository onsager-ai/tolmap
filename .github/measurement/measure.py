"""Measure the reviewed mapper without modifying its production inputs or output rules."""

from collections import Counter
from functools import partial
import hashlib
import gzip
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
from urllib.parse import quote


ROOT = Path.cwd()
sys.path[:0] = [
    str(ROOT / "scripts/curated-maps"),
    str(ROOT / ".github/measurement"),
]
import curate
import mapper
import resources


# Independent upper bounds for one-shot admission. The inventory reports exact
# counts and bytes, including any mismatch with the prior size estimates.
CASES = {
    "magpie": ("yetone/magpie", 1383809012, "7c6d09f5c39baec0f49bf0eb518afc6824315456", 12_000, 96),
    "t3code": ("pingdotgg/t3code", 1153130349, "4b8199987cb63f82912b8f3dbe9de6a96cdb057b", 36_000, 300),
}
GIT_ENV = {
    "PATH": "/usr/bin:/bin",
    "HOME": "/nonexistent",
    "LANG": "C.UTF-8",
    "GIT_CONFIG_NOSYSTEM": "1",
    "GIT_CONFIG_GLOBAL": "/dev/null",
    "GIT_TERMINAL_PROMPT": "0",
    "GIT_ALLOW_PROTOCOL": "https",
}


def report(**values):
    print(json.dumps(values, sort_keys=True), flush=True)


def phase(work, name):
    (work / "phase").write_text(name + "\n")
    report(phase=name, elapsed_s=round(time.monotonic() - STARTED, 3))


def git(repo, *args):
    return [
        "/usr/bin/git", "-C", str(repo),
        "-c", "core.hooksPath=/dev/null",
        "-c", "http.followRedirects=false",
        "-c", "fetch.fsckObjects=true",
        *args,
    ]


def check_eligibility(slug, repo_id, commit, api):
    metadata = api(slug)
    mapper.require(
        metadata["id"] == repo_id and metadata["full_name"].lower() == slug
        and metadata["private"] is False and metadata["visibility"] == "public",
        "public repository identity changed",
    )
    branch = metadata["default_branch"]
    head = api(f"{slug}/git/ref/heads/{quote(branch, safe='')}")
    mapper.require(head["ref"] == f"refs/heads/{branch}" and head["object"]["type"] == "commit",
                   "default branch could not be verified")

    def details(revision):
        entry = api(f"{slug}/git/commits/{mapper.sha(revision)}")
        mapper.require(entry["sha"] == revision, "commit identity changed")
        return mapper.sha(entry["tree"]["sha"]), curate.date(entry["committer"]["date"])

    pinned_tree, date = details(commit)
    default_tree, _ = details(head["object"]["sha"]) if head["object"]["sha"] != commit else (pinned_tree, date)
    for tree_id in sorted({default_tree, pinned_tree}):
        tree = api(f"{slug}/git/trees/{tree_id}")
        mapper.require(tree["sha"] == tree_id and tree["truncated"] is False,
                       "root opt-out gate unavailable")
        mapper.require(not any(entry["path"] == mapper.MARKER for entry in tree["tree"]),
                       "repository has opted out")
    return pinned_tree, date


def preflight(runner):
    # The workflow exposes its token only to this Python invocation. This
    # phase runs no subprocesses and hands off only verified pin metadata.
    token = os.environ.pop("MEASUREMENT_API_TOKEN", "")
    mapper.require(bool(token), "measurement eligibility token is missing")
    api = partial(curate.api, token=token)
    pins = {}
    for name, (slug, repo_id, commit, _, _) in CASES.items():
        tree, date = check_eligibility(slug, repo_id, commit, api)
        report(eligible=slug, commit=commit, tree=tree, date=date)
        pins[name] = {"commit": commit, "tree": tree, "date": date}
    curate.write_json(runner / "measurement-pins.json", pins)
    return 0


def tree_rows(repo, tree):
    # Git walks each subtree of the verified local object tree. Stream records
    # so neither a GitHub recursive response nor a large listing is buffered.
    with subprocess.Popen(git(repo, "ls-tree", "-rlz", tree), env=GIT_ENV, stderr=subprocess.DEVNULL,
                          stdout=subprocess.PIPE) as proc:
        pending = b""
        while chunk := proc.stdout.read1(64 * 1024):
            *rows, pending = (pending + chunk).split(b"\0")
            mapper.require(len(pending) <= 1024 * 1024, "oversized Git tree record")
            yield from rows
        mapper.require(not pending and proc.wait() == 0, "incomplete Git subtree walk")


def inventory(repo, tree, max_files, max_bytes):
    counts = Counter()
    sources = []
    source_bytes = 0
    tracked_bytes = 0
    tracked_count = 0
    for row in tree_rows(repo, tree):
        fields, raw_path = row.split(b"\t", 1)
        mode, kind, obj, size = fields.decode("ascii").split()
        tracked_count += 1
        mapper.require(tracked_count <= 100_000, "Git tree inventory hit the measurement scan bound")
        if kind != "blob" or mode not in ("100644", "100755"):
            counts[kind if mode != "120000" else "symlink"] += 1
            continue
        size = int(size)
        tracked_bytes += size
        entry_path = Path(os.fsdecode(raw_path))
        if (entry_path.suffix not in mapper.EXTENSIONS
                and mapper.metadata_language(entry_path.name) is None):
            continue
        path = raw_path.decode("utf-8")
        sources.append(dict(path=path, mode=mode, type=kind, sha=obj, size=size))
        source_bytes += size
        if len(sources) > max_files or source_bytes > max_bytes:
            report(inventory_partial=True, tracked_entries_seen=tracked_count,
                   eligible_entries_seen=len(sources), eligible_bytes_seen=source_bytes)
            raise mapper.Refused("eligible source and metadata exceed the per-repository measurement bound")
    report(tracked_entries=tracked_count, regular_tracked_bytes=tracked_bytes,
           nonregular_entries=dict(counts))
    mapper.MAX_FILES = max_files
    mapper.MAX_SOURCE = max_bytes
    return mapper.source_files({"truncated": False, "tree": sources})


def coverage(entries):
    totals = {language: {"source_files": 0, "source_bytes": 0, "metadata_files": 0, "metadata_bytes": 0}
              for language in sorted(set(mapper.EXTENSIONS.values()))}
    for path, (_, size, language) in entries.items():
        kind = "source" if Path(path).suffix in mapper.EXTENSIONS else "metadata"
        totals[language][f"{kind}_files"] += 1
        totals[language][f"{kind}_bytes"] += size
    return totals


def report_exclusions(files, wanted):
    source = {path for path in files if Path(path).suffix in mapper.EXTENSIONS}
    staged = source.intersection(wanted)
    excluded = source - staged
    joint = {"source": Counter(), "resolver_metadata": Counter()}
    path_markers = Counter()
    for path in sorted(set(files) - wanted.keys()):
        parts = path.split("/")
        rules = "+".join(mapper.source_path_exclusions(path))
        mapper.require(bool(rules), "excluded path has no staging predicate")
        in_repo_copy = len(parts) > 1 and parts[0] == ".repos"
        kind = "source" if path in source else "resolver_metadata"
        joint[kind][in_repo_copy, rules] += 1
        if kind == "source":
            directories = set(parts[:-1])
            for marker, present in (
                ("vendor_directory", bool(directories & {"node_modules", "third_party", "vendor"})),
                ("fixture_directory", bool(directories & {"fixtures", "__fixtures__", "testdata"})),
                ("output_directory", bool(directories & {"dist", "build", "generated", ".next", ".output"})),
                ("app_src", len(parts) >= 4 and parts[0] == "apps" and parts[2] == "src"),
                ("package_src", len(parts) >= 4 and parts[0] == "packages" and parts[2] == "src"),
            ):
                if present:
                    path_markers[in_repo_copy, rules, marker] += 1

    for kind, counts in joint.items():
        report(staging_exclusions=kind,
               joint=[[in_repo_copy, rules, count]
                      for (in_repo_copy, rules), count in sorted(counts.items())],
               total=sum(counts.values()))
    report(excluded_source_path_markers=[
        [in_repo_copy, rules, marker, count]
        for (in_repo_copy, rules, marker), count in sorted(path_markers.items())
    ])
    report(source_candidates=len(source), staged_source=len(staged),
           excluded_source=len(excluded))
    copies = sum(count for (in_repo_copy, _), count in joint["source"].items() if in_repo_copy)
    mapper.require(sum(joint["source"].values()) == len(excluded), "staging exclusions do not reconcile")
    return len(source), len(staged), len(excluded), copies


def stage(repo, source, wanted):
    source.mkdir(mode=0o700)
    batch = source.parent / "objects"
    batch.write_text("".join(wanted[path][0] + "\n" for path in sorted(wanted)))
    with batch.open("rb") as inp, subprocess.Popen(
        git(repo, "cat-file", "--batch"), stdin=inp, stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL, env=GIT_ENV,
    ) as proc:
        try:
            mapper.stage_blobs(proc.stdout, source, wanted)
        finally:
            proc.stdout.close()
        mapper.require(proc.wait() == 0, "Git blob stream failed")


def mapper_diagnostics(error_path, *, emit=False):
    reports, markers = [], []
    with error_path.open("rb") as log:
        log.seek(max(0, error_path.stat().st_size - 32 * 1024))
        for line in log.read(32 * 1024).splitlines():
            if match := re.fullmatch(
                rb"TOLMAP_MEASUREMENT stage=([A-Za-z]{1,32}) boundary=(start|end|failed) "
                rb"mono_ns=([0-9]{1,20}) cpu_us=([0-9]{1,20}) peak_rss_kib=([0-9]{1,12}) "
                rb"scratch_used=([0-9]{1,12}|unavailable)",
                line,
            ):
                stage, boundary, nano, cpu, rss, scratch = match.groups()
                markers.append(dict(stage=stage.decode(), boundary=boundary.decode(),
                                    mono_ns=int(nano), cpu_us=int(cpu), peak_rss_kib=int(rss),
                                    scratch_used_bytes=int(scratch) if scratch.isdigit() else None))
            if emit and re.fullmatch(
                rb"TOLMAP_PHASE language=(go|py|rs|ts) step=(enumerate|parse|resolve) "
                rb"status=(started|storage_full|file_too_large|out_of_memory|invalid_data|"
                rb"permission_denied|not_found|io_error|mapper_error)", line
            ):
                report(mapper_phase=line.removeprefix(b"TOLMAP_PHASE ").decode("ascii"))
            if re.fullmatch(
                rb"TOLMAP_COVERAGE language=(go|py|rs|ts) enumerated=[0-9]{1,10} "
                rb"parsed=[0-9]{1,10} resolved=[0-9]{1,10}|"
                rb"TOLMAP_CURATED phase=extracted scratch_used=[0-9]{1,12} "
                rb"spool_bytes=[0-9]{1,12} segments=[0-9]{1,10} graph_files=[0-9]{1,10} graph_tests=[0-9]{1,10}|"
                rb"TOLMAP_CURATED phase=layout scratch_used=[0-9]{1,12} "
                rb"mapped_files=[0-9]{1,10} mapped_tests=[0-9]{1,10}",
                line,
            ):
                fields = dict(item.decode().split("=", 1) for item in line.split()[1:])
                reports.append(fields)
                if emit:
                    report(mapper_diagnostic=fields)
            if emit and re.fullmatch(
                rb"TOLMAP_SPOOL_FAILURE operation=(write|create) errno=[0-9]{1,5} "
                rb"requested=[0-9]{1,12} offset=[0-9]{1,12} file_size=[0-9]{1,12} "
                rb"capacity=[0-9]{1,12} available=[0-9]{1,12} inodes_available=[0-9]{1,20}",
                line,
            ):
                fields = dict(item.decode().split("=", 1) for item in line.split()[1:])
                fields = {key: value if key == "operation" else int(value)
                          for key, value in fields.items()}
                report(spool_failure=fields)
    return reports, markers


def mark(work, stage, boundary):
    with (work / "boundaries.jsonl").open("a") as stream:
        stream.write(json.dumps(dict(stage=stage, boundary=boundary, mono_ns=time.monotonic_ns())) + "\n")


def measure_mapper(work, binary, libraries, source, languages):
    error_path = work / "mapper.stderr"
    receiver = None
    accepted_bytes = accepted_parts = 0

    def observe(event, size):
        nonlocal accepted_bytes, accepted_parts, receiver
        if event == "part":
            accepted_bytes += size
            accepted_parts += 1
            return
        if receiver is not None:
            mark(work, receiver, "end")
        receiver = {"start": "AwaitExportHeader", "header": "ReceiveFrames",
                    "validate": "ReceiverValidation"}[event]
        mark(work, receiver, "start")

    with error_path.open("wb") as stderr:
        def launch(command, **kwargs):
            env_position = command.index("--clearenv") + 1
            command[env_position:env_position] = ["--setenv", "TOLMAP_MEASURE_CURATED", "1"]
            del kwargs["preexec_fn"]
            # prlimit execs Bubblewrap so its parent-death signal goes to
            # the receiver's direct child. Avoid preexec_fn with the sampler thread.
            return subprocess.Popen(
                ["/usr/bin/prlimit", f"--fsize={mapper.MAX_PAGE}:{mapper.MAX_PAGE}",
                 "--core=0:0", "--", *command], stderr=stderr, **kwargs,
            )

        report(mapper_scratch_bytes=mapper.MAX_SCRATCH, receiver_deadline_s=300)
        mark(work, "Mapper", "start")
        outcome = "partial"
        try:
            bundle = mapper.map_offline(binary, libraries, source, languages, launch=launch,
                                        include_tests=True, receiver_timeout=300, observe=observe)
            outcome = "end"
        except mapper.ExportLimit as error:
            report(mapper_stop="export cap")
            bundle = error
        except subprocess.TimeoutExpired:
            report(mapper_stop="receiver deadline", receiver_deadline_s=300)
            raise
        finally:
            if receiver is not None:
                mark(work, receiver, outcome)
            mark(work, "Mapper", outcome)
            report(receiver_accepted_bytes=accepted_bytes, receiver_accepted_parts=accepted_parts)
    diagnostics, _ = mapper_diagnostics(error_path)
    return bundle, diagnostics


def diagnostics(work, group, aborted):
    markers = []
    path = work / "boundaries.jsonl"
    if path.is_file():
        with path.open() as stream:
            markers = [json.loads(line) for line in stream if line.endswith("\n")]
    error_path = work / "mapper.stderr"
    if error_path.is_file():
        _, mapper_markers = mapper_diagnostics(error_path, emit=True)
        markers.extend(mapper_markers)
    resources.summarize(work, group, markers, report, aborted=aborted)


def probe(work, runner, group):
    from check_mapper import synthetic_sources

    source = work / "source"
    for path, blob in synthetic_sources().items():
        target = source / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(blob)
    binary = ROOT / "target/measurement/tolmap"
    with resources.record(work / "resources.jsonl", group):
        bundle, _ = measure_mapper(work, binary, runner / "leiden/lib", source, ["go", "py", "ts"])
    _, markers = mapper_diagnostics(work / "mapper.stderr")
    boundaries = {(event["stage"], event["boundary"]) for event in markers}
    required = {"Extraction", "PrepareMap", "Partition", "DistrictLayout", "SymbolCards",
                "Export", "OverviewSerialization", "DistrictExport"}
    mapper.require(all((stage, boundary) in boundaries for stage in required
                       for boundary in ("start", "end")), "measurement probe is missing mapper boundaries")
    doc = json.loads(b"".join(bundle[0]))
    mapper.require("frontend/src/fixture.test.ts" in {doc["F"][i] for i in doc["test_files"]},
                   "measurement probe lost a test label")
    diagnostics(work, group, aborted=False)
    report(measurement_probe="passed")
    return 0


PY_SKIP = set("vendor third_party testdata node_modules templates migrations __pycache__ .git".split())
MULTI_SKIP = set("vendor third_party node_modules dist testdata docs documentation "
                 "examples example generated fixtures __pycache__ .git".split())


def collection_reason(path, language):
    *directories, name = path.split("/")
    skips = PY_SKIP if language == "py" else MULTI_SKIP
    if language == "rs":
        skips = skips | {"target", "benches"}
    # A directory filter other than tests takes precedence. The extractor
    # computes excluded tests with a second walk that leaves these filters on.
    if excluded := next((directory for directory in directories if directory in skips), None):
        return "directory:" + excluded
    if language == "ts" and name.endswith(".d.ts"):
        return "typescript_declarations"
    tests = {"test", "tests"} if language == "py" else {"test", "tests", "__tests__"}
    if tests.intersection(directories) or (
        language == "go" and name.endswith("_test.go")
    ) or (language == "ts" and (".test." in name or ".spec." in name)):
        return "tests"
    return None


def verify_coverage(source, wanted, doc, diagnostics):
    mapped = set(doc["F"])
    counts, selected, generated, code_free = Counter(), Counter(), set(), set()
    enumerated, tests = set(), set()
    for path, (_, size, language) in wanted.items():
        if Path(path).suffix not in mapper.EXTENSIONS:
            counts["resolver_metadata"] += 1
            continue
        reason = collection_reason(path, language)
        if reason == "tests":
            tests.add(path)
        elif reason is not None:
            counts[reason] += 1
            mapper.require(path not in mapped, "map contains an intentionally excluded path")
            continue
        enumerated.add(path)
        selected[language] += 1
        with (source / path).open("rb") as stream:
            head = stream.read(min(size, mapper.MAX_PAGE))
        if b"This file was generated by [ts-rs]" in b"\n".join(head.split(b"\n", 5)[:5]):
            generated.add(path)
        if not head.strip():
            code_free.add(path)
    parsed = {row["language"]: row for row in diagnostics if "language" in row}
    mapper.require(all(int(parsed[language]["enumerated"]) == total for language, total in selected.items()),
                   "collector path rules and mapper enumeration disagree")
    parser_omissions = Counter()
    for language, row in parsed.items():
        enumerated_count, parsed_count, resolved_count = (int(row[key]) for key in ("enumerated", "parsed", "resolved"))
        mapper.require(resolved_count == parsed_count and (language == "py" or parsed_count == enumerated_count),
                       "supported files disappeared in parsing or resolution")
        parser_omissions[language] = enumerated_count - parsed_count
    before_layout = next(row for row in diagnostics if row.get("phase") == "extracted")
    mapper.require(int(before_layout["graph_files"]) == sum(int(row["parsed"]) for row in parsed.values()),
                   "graph lost resolved source paths")
    coverage_doc = doc["coverage"]
    counts["generated_collapsed"] = coverage_doc.get("generated_collapsed", 0)
    counts["generated_excluded"] = coverage_doc.get("generated_excluded", 0)
    counts["python_parse_errors"] = parser_omissions["py"]
    mapper.require(mapped <= enumerated and not mapped.intersection(generated)
                   and len(generated) == counts["generated_collapsed"] + counts["generated_excluded"],
                   "generated projection does not match authored coverage")
    remaining = enumerated - mapped - generated
    mapper.require(len(remaining) == counts["python_parse_errors"]
                   and all(wanted[path][2] == "py" for path in remaining),
                   "unexplained staged-to-map omissions")
    mapper.require(code_free <= mapped, "code-free source files disappeared from the map")
    mapper.require(all(doc["C"][i] == 0 for i, path in enumerate(doc["F"]) if path in code_free),
                   "blank sources acquired code lines")
    counts["represented"] = len(mapped)
    mapper.require(sum(counts.values()) == len(wanted) and doc["excluded_tests"] == 0,
                   "staged accounting does not reconcile")
    mapped_tests = {doc["F"][index] for index in doc["test_files"]}
    mapper.require(mapped_tests == tests.intersection(mapped), "mapped test labels do not match collector rules")
    report(staged_to_map=dict(sorted(counts.items())), represented_zero_code_lines=doc["C"].count(0),
           represented_blank_files=len(code_free), exact_partition_of_staged_paths=True,
           mapped_tests=len(mapped_tests), staged_collectable_tests=len(tests),
           omitted_test_paths_by_reason={"generated": len(tests & generated), "python_parse_errors": len(tests & remaining)})
    return counts, mapped_tests


def report_bundle(bundle):
    sizes = [sum(map(len, parts)) for parts in bundle.values()]
    sha256 = hashlib.sha256()
    for component, parts in bundle.items():
        for part in parts:
            sha256.update(component.to_bytes(4, "big"))
            sha256.update(len(part).to_bytes(4, "big"))
            sha256.update(part)
    report(export_payload_bytes=sum(sizes), overview_bytes=sizes[0],
           district_bytes=sum(sizes[1:]), largest_district_bytes=max(sizes[1:], default=0),
           largest_chunk_bytes=max(len(part) for parts in bundle.values() for part in parts),
           total_chunks=sum(map(len, bundle.values())), overview_chunks=len(bundle[0]),
           subdivided_districts=sum(len(parts) > 1 for component, parts in bundle.items() if component),
           district_sizes={str(component - 1): sum(map(len, parts))
                           for component, parts in bundle.items() if component},
           export_sha256=sha256.hexdigest())


def sizes(paths):
    return {"bytes": sum(p.stat().st_size for p in paths),
            "gzip_bytes_level6": sum(len(gzip.compress(p.read_bytes(), compresslevel=6, mtime=0)) for p in paths)}


STARTED = time.monotonic()


def measure_case(name, work, runner):
    slug, repo_id, commit, max_files, max_mib = CASES[name]
    report(repo=slug, commit=commit, input_max_files=max_files, input_max_mib=max_mib)
    phase(work, "use verified public pin")
    pin = curate.read_json(runner / "measurement-pins.json", mapper.MIB)[name]
    mapper.require(pin["commit"] == commit, "eligibility and measurement pins differ")
    tree, date = mapper.sha(pin["tree"]), pin["date"]

    phase(work, "anonymous pinned Git acquisition")
    mark(work, "Acquisition", "start")
    repo = work / "objects.git"
    repo.mkdir(mode=0o700)
    subprocess.run(git(repo, "init", "--bare", "--template="), env=GIT_ENV, check=True,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    subprocess.run(git(repo, "fetch", "--depth=1", "--no-tags", "--no-recurse-submodules",
                       "--no-auto-maintenance", "--no-write-fetch-head",
                       f"https://github.com/{slug}.git", commit), env=GIT_ENV, check=True,
                   stderr=subprocess.DEVNULL)
    verified = subprocess.check_output(git(repo, "rev-parse", f"{commit}^{{tree}}"), env=GIT_ENV,
                                       stderr=subprocess.DEVNULL)
    mapper.require(verified.decode().strip() == tree, "downloaded tree does not match pinned commit")

    mark(work, "Acquisition", "end")
    phase(work, "complete subtree inventory and source validation")
    mark(work, "Inventory", "start")
    files = inventory(repo, tree, max_files, max_mib * mapper.MIB)
    languages = sorted(set(mapper.EXTENSIONS.values()))
    wanted = mapper.approved_sources(files, languages)
    report(eligible_before_path_filters=coverage(files), staged_candidate=coverage(wanted))
    source_totals = report_exclusions(files, wanted)
    if name == "t3code":
        mapper.require(source_totals == (28_557, 8_137, 20_420, 20_404),
                       "T3 Code source exclusion totals differ from the pinned baseline")
        route = "apps/marketing/src/pages/.well-known/security.txt.ts"
        mapper.require(route in wanted, "pinned .well-known source was omitted during staging")
    languages = sorted({entry[2] for entry in wanted.values()})
    source = work / "source"
    mark(work, "Inventory", "end")
    phase(work, "verified source and metadata staging")
    mark(work, "Staging", "start")
    stage(repo, source, wanted)
    report(staged_verified=coverage(wanted), mapper_languages=languages)
    report(staged_collectable_tests_by_language=dict(Counter(
        language for path, (_, _, language) in wanted.items()
        if Path(path).suffix in mapper.EXTENSIONS and collection_reason(path, language) == "tests"
    )))

    mark(work, "Staging", "end")
    phase(work, "reviewed offline mapper")
    binary = ROOT / "target/measurement/tolmap"
    libraries = runner / "leiden/lib"
    bundle, diagnostics = measure_mapper(work, binary, libraries, source, languages)
    limit = bundle if isinstance(bundle, mapper.ExportLimit) else None
    if limit:
        bundle = limit.parts
        report(export_cap_bytes=mapper.MAX_SCRATCH, accepted_payload_bytes=limit.requested_total - limit.rejected_bytes,
               accepted_parts=sum(map(len, bundle.values())), rejected_component=limit.component,
               rejected_part_bytes=limit.rejected_bytes, requested_payload_lower_bound=limit.requested_total)
        if limit.component == 0:
            raise limit
        mapper.validate_bundle({0: bundle[0]}, overview_only=True)
    phase(work, "map coverage audit")
    mark(work, "CoverageAudit", "start")
    doc = json.loads(b"".join(bundle[0]))
    mapped = doc["F"]
    mapper.require(len(set(mapped)) == len(mapped)
                   and all(path in wanted and Path(path).suffix in mapper.EXTENSIONS for path in mapped),
                   "map contains duplicate paths or paths outside the staged source set")
    if name == "t3code":
        mapper.require(route in mapped, "pinned .well-known source is absent from the map")
    report(mapped=coverage({path: wanted[path] for path in mapped}), map_files=len(mapped),
           districts=len(doc["districts"]), map_lang=doc["lang"], excluded_tests=doc.get("excluded_tests"),
           extracted_by_language=(doc.get("coverage") or {}).get("by_language"),
           landmarks=len(doc["L"]), modularity=doc["q"])
    omissions, mapped_tests = verify_coverage(source, wanted, doc, diagnostics)
    mark(work, "CoverageAudit", "end")
    if limit:
        raise limit
    report_bundle(bundle)
    phase(work, "private static preview generation")
    mark(work, "PreviewBuild", "start")
    entry = {"slug": slug, "commit": commit, "date": date, "bundle": bundle,
             "staged_source_count": curate.staged_source_count(wanted)}
    curate.write_site(work / "site", runner / "curated-assets", [entry], preview=True)
    mark(work, "PreviewBuild", "end")
    report(cold_refresh_to_preview_s=round(time.monotonic() - STARTED, 3))
    site = work / "site"
    report(static_html=sizes([site / slug / "index.html"]),
           static_assets=sizes(sorted(path for path in (site / "assets").rglob("*") if path.is_file())),
           static_site_bytes=sum(path.stat().st_size for path in site.rglob("*") if path.is_file()))
    landmarks = {index for index, *_ in doc["L"]}
    # Use the same actual test with code at both widths.
    test_file = next(index for index, path in enumerate(mapped) if path in mapped_tests
                     and index not in landmarks and doc["C"][index] > 0)
    test_district = doc["N"][test_file][0]
    (work / "navigation.json").write_text(json.dumps({
        "landmarks": [{"district": f"d:{doc['N'][index][0]}", "file": doc["F"][index],
                       "test": doc["F"][index] in mapped_tests}
                      for index, *_ in doc["L"]],
        "test_file": mapped[test_file],
        "test_district": doc["names"][str(test_district)],
        "district_tests": sum(doc["N"][index][0] == test_district for index in doc["test_files"]),
        "overview_parts": len(bundle[0]),
        "mapped_files": len(mapped),
        "omissions": {
            "tests": omissions["tests"],
            "generated": omissions["generated_collapsed"] + omissions["generated_excluded"],
            "other": sum(value for reason, value in omissions.items()
                         if reason.startswith("directory:") or reason in
                         {"typescript_declarations", "python_parse_errors"}),
        },
    }))
    (work / "slug").write_text(slug + "\n")
    phase(work, "static preview built")
    return 0


def main():
    if sys.argv[1] == "--eligibility":
        return preflight(Path(sys.argv[2]))
    if sys.argv[1] == "--diagnostics":
        _, work, group, status = sys.argv[1:]
        diagnostics(Path(work), Path(group), status in ("124", "137"))
        return 0
    if sys.argv[1] == "--probe":
        return probe(*(Path(arg) for arg in sys.argv[2:]))
    name, work, runner, group = sys.argv[1:]
    work = Path(work)
    with resources.record(work / "resources.jsonl", Path(group)):
        mark(work, "ArchiveToPreview", "start")
        outcome = "partial"
        try:
            result = measure_case(name, work, Path(runner))
            outcome = "end"
            return result
        finally:
            mark(work, "ArchiveToPreview", outcome)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except mapper.Refused as error:
        report(refused=str(error))
        sys.exit(1)
    except curate.Refused as error:
        report(refused=str(error))
        sys.exit(1)
    except (subprocess.SubprocessError, OSError, UnicodeError, ValueError, KeyError) as error:
        report(error_type=type(error).__name__, errno=getattr(error, "errno", None),
               returncode=getattr(error, "returncode", None))
        sys.exit(1)
