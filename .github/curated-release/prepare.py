"""Prepare the two approved pinned maps for the private static publish build."""

import argparse
from collections import Counter
from functools import partial
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
from urllib.parse import quote


ROOT = Path.cwd()
sys.path[:0] = [
    str(ROOT / "scripts/curated-maps"),
]
import curate
import mapper


# Owner decision dec_8654dbb73f55. Intake bounds are from the reviewed run.
CASES = {
    "magpie": ("yetone/magpie", 1383809012, "7c6d09f5c39baec0f49bf0eb518afc6824315456", 12_000, 96),
    "t3code": ("pingdotgg/t3code", 1153130349, "4b8199987cb63f82912b8f3dbe9de6a96cdb057b", 36_000, 300),
}
MAPPED_COUNTS = {"magpie": (8_141, 5_742), "t3code": (7_899, 2_525)}
APPROVED_LANGUAGES = {"magpie": ["go", "py", "ts"], "t3code": ["py", "rs", "ts"]}
# Owner approval relayed by Coase (3cbc4675:1727), scoped to curated exports.
RELEASE_MAX_EXPORT = 64 * mapper.MIB
RECEIVER_DEADLINE = 300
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


def eligibility(pins_file):
    # The token is only accepted by this eligibility invocation.
    # The workflow exposes its token only to this Python invocation. This
    # phase runs no subprocesses and hands off only verified pin metadata.
    token = os.environ.pop("CURATED_ELIGIBILITY_TOKEN", "")
    mapper.require(bool(token), "curated eligibility token is missing")
    api = partial(curate.api, token=token)
    pins = {}
    for name, (slug, repo_id, commit, _, _) in CASES.items():
        tree, date = check_eligibility(slug, repo_id, commit, api)
        pins[name] = {"commit": commit, "tree": tree, "date": date}
        report(eligible=slug, commit=commit, tree=tree, date=date)
    if pins_file.exists():
        mapper.require(pins == curate.read_json(pins_file, mapper.MIB), "release pin metadata changed")
    else:
        curate.write_json(pins_file, pins)


def tree_rows(repo, tree):
    # Git walks each subtree of the verified local object tree. Stream records
    # so neither a GitHub recursive response nor a large listing is buffered.
    with subprocess.Popen(git(repo, "ls-tree", "-rlz", tree), env=GIT_ENV,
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
        mapper.require(tracked_count <= 100_000, "Git tree inventory hit the release scan bound")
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
            raise mapper.Refused("eligible source and metadata exceed the per-repository release bound")
    report(tracked_entries=tracked_count, regular_tracked_bytes=tracked_bytes,
           nonregular_entries=dict(counts))
    return mapper.source_files({"truncated": False, "tree": sources},
                               max_files=max_files, max_source=max_bytes)


def coverage(entries):
    totals = {language: {"source_files": 0, "source_bytes": 0, "metadata_files": 0, "metadata_bytes": 0}
              for language in sorted(set(mapper.EXTENSIONS.values()))}
    for path, (_, size, language) in entries.items():
        kind = "source" if Path(path).suffix in mapper.EXTENSIONS else "metadata"
        totals[language][f"{kind}_files"] += 1
        totals[language][f"{kind}_bytes"] += size
    return totals


def stage(repo, source, wanted):
    source.mkdir(mode=0o700)
    batch = source.parent / "objects"
    batch.write_text("".join(wanted[path][0] + "\n" for path in sorted(wanted)))
    with batch.open("rb") as inp, subprocess.Popen(
        git(repo, "cat-file", "--batch"), stdin=inp, stdout=subprocess.PIPE, env=GIT_ENV,
    ) as proc:
        try:
            mapper.stage_blobs(proc.stdout, source, wanted)
        finally:
            proc.stdout.close()
        mapper.require(proc.wait() == 0, "Git blob stream failed")


def measure_mapper(work, binary, libraries, source, languages, max_files):
    error_path = work / "mapper.stderr"
    with error_path.open("wb") as stderr:
        def launch(command, **kwargs):
            # prlimit execs Bubblewrap directly so the receiver owns the
            # process carrying the parent-death signal. The cgroup bounds CPU
            # and memory for the complete build.
            del kwargs["preexec_fn"]
            return subprocess.Popen(
                ["/usr/bin/prlimit", f"--fsize={mapper.MAX_PAGE}:{mapper.MAX_PAGE}",
                 "--core=0:0", "--", *command], stderr=stderr, **kwargs,
            )

        try:
            report(receiver_deadline_s=RECEIVER_DEADLINE, scratch_bytes=mapper.MAX_SCRATCH,
                   export_cap_bytes=RELEASE_MAX_EXPORT, per_file_bytes=mapper.MAX_PAGE,
                   part_bytes=mapper.PART_BYTES)
            bundle = mapper.map_offline(binary, libraries, source, languages, launch=launch,
                                        max_files=max_files, max_export=RELEASE_MAX_EXPORT, include_tests=True,
                                        receiver_timeout=RECEIVER_DEADLINE)
        finally:
            reports = []
            with error_path.open("rb") as log:
                log.seek(max(0, error_path.stat().st_size - 32 * 1024))
                for line in log.read(32 * 1024).splitlines():
                    if re.fullmatch(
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
                        report(mapper_diagnostic=fields)
            if not reports:
                report(mapper_diagnostic="no counted phases")
    return bundle, reports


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


STARTED = time.monotonic()


def prepare_snapshot(name, work, runner, pin):
    slug, repo_id, commit, max_files, max_mib = CASES[name]
    report(repo=slug, commit=commit, input_max_files=max_files, input_max_mib=max_mib)
    phase(work, "use verified public pin")
    mapper.require(pin["commit"] == commit, "eligibility and release pins differ")
    tree, date = mapper.sha(pin["tree"]), pin["date"]

    phase(work, "anonymous pinned Git acquisition")
    repo = work / "objects.git"
    repo.mkdir(mode=0o700)
    subprocess.run(git(repo, "init", "--bare", "--template="), env=GIT_ENV, check=True)
    subprocess.run(git(repo, "fetch", "--depth=1", "--no-tags", "--no-recurse-submodules",
                       "--no-auto-maintenance", "--no-write-fetch-head",
                       f"https://github.com/{slug}.git", commit), env=GIT_ENV, check=True,
                   stderr=subprocess.DEVNULL)
    verified = subprocess.check_output(git(repo, "rev-parse", f"{commit}^{{tree}}"), env=GIT_ENV,
                                       stderr=subprocess.DEVNULL)
    mapper.require(verified.decode().strip() == tree, "downloaded tree does not match pinned commit")

    phase(work, "complete subtree inventory and source validation")
    files = inventory(repo, tree, max_files, max_mib * mapper.MIB)
    languages = sorted(set(mapper.EXTENSIONS.values()))
    wanted = mapper.approved_sources(files, languages)
    report(eligible_before_path_filters=coverage(files), staged_candidate=coverage(wanted))
    staged_counts = (curate.staged_source_count(files), curate.staged_source_count(wanted))
    mapper.require(staged_counts == ((8170, 8170) if name == "magpie" else (28557, 8137)),
                   "release source inventory differs from the reviewed totals")
    if name == "t3code":
        route = "apps/marketing/src/pages/.well-known/security.txt.ts"
        mapper.require(route in wanted, "pinned .well-known source was omitted during staging")
    languages = sorted({entry[2] for entry in wanted.values()})
    mapper.require(languages == APPROVED_LANGUAGES[name], "staged languages differ from the approved pin")
    source = work / "source"
    phase(work, "verified source and metadata staging")
    stage(repo, source, wanted)
    report(staged_verified=coverage(wanted), mapper_languages=languages)

    phase(work, "reviewed offline mapper")
    binary = ROOT / "target/release/tolmap"
    libraries = runner / "leiden/lib"
    bundle, diagnostics = measure_mapper(work, binary, libraries, source, languages, max_files)
    phase(work, "map export validation")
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
    mapper.require((len(mapped), len(mapped_tests)) == MAPPED_COUNTS[name],
                   "mapped file and test counts differ from the reviewed pin")
    report_bundle(bundle)
    entry = {"slug": slug, "repository_id": repo_id, "languages": languages,
             "commit": commit, "tree": tree, "date": date,
             "staged_source_count": curate.staged_source_count(wanted)}
    landmarks = {index for index, *_ in doc["L"]}
    test_file = next(index for index in doc["test_files"] if index not in landmarks and doc["C"][index] > 0)
    test_district = doc["N"][test_file][0]
    navigation = {
        "landmarks": [{"district": f"d:{doc['N'][index][0]}", "file": doc["F"][index],
                       "test": doc["F"][index] in mapped_tests}
                      for index, *_ in doc["L"]],
        "test_file": mapped[test_file],
        "test_district": doc["names"][str(test_district)],
        "district_tests": sum(doc["N"][index][0] == test_district for index in doc["test_files"]),
        "overview_parts": len(bundle[0]),
        "mapped_files": len(mapped),
        "mapped_tests": len(mapped_tests),
        "omissions": {
            "tests": doc["excluded_tests"],
            "generated": omissions["generated_collapsed"] + omissions["generated_excluded"],
            "other": sum(value for reason, value in omissions.items()
                         if reason.startswith("directory:") or reason in
                         {"typescript_declarations", "python_parse_errors"}),
        },
    }
    return entry, bundle, navigation


def site_manifest(site):
    files = sorted(path.relative_to(site).as_posix() for path in site.rglob("*") if path.is_file())
    manifest = hashlib.sha256()
    size = 0
    for name in files:
        path = site / name
        with path.open("rb") as stream:
            checksum = hashlib.file_digest(stream, "sha256").hexdigest()
        manifest.update(f"{checksum}  {name}\n".encode())
        size += path.stat().st_size
    return {"sha256": manifest.hexdigest(), "files": len(files), "bytes": size}


def load_release_chunks(workspace, snapshot, *, max_export):
    max_files = next(case[3] for case in CASES.values() if case[0] == snapshot["slug"])
    return curate.load_chunks(workspace, snapshot, max_files=max_files, max_export=max_export)


def release_approvals():
    return {slug: {"id": repo_id, "commit": commit, "languages": APPROVED_LANGUAGES[name]}
            for name, (slug, repo_id, commit, _, _) in CASES.items()}


def build(workspace, runner, pins_file):
    pins = curate.read_json(pins_file, mapper.MIB)
    assets = runner / "curated-assets"
    with curate.locked_workspace(workspace):
        mapper.require({path.name for path in workspace.iterdir()} == {".lock"},
                       "release build requires a fresh curator workspace")
        for name, (slug, repo_id, _, _, _) in CASES.items():
            curate.reserve_job(workspace, repo_id)
            with tempfile.TemporaryDirectory(dir=workspace) as scratch:
                entry, bundle, navigation = prepare_snapshot(name, Path(scratch), runner, pins[name])
                curate.save_snapshot(workspace, entry, bundle)
                curate.write_json(workspace / f"{name}-navigation.json", navigation, mapper.MIB)
            report(snapshot=slug, release_elapsed_s=round(time.monotonic() - STARTED, 3))

        approvals = release_approvals()
        by_slug = {case[0]: pins[name] for name, case in CASES.items()}

        def checked_pin(slug, approval):
            pin = by_slug[slug]
            return curate.Pin(pin["commit"], pin["tree"], pin["date"], {})

        mapper.require(curate.stage(workspace, assets, approvals, check=checked_pin,
                                    load=load_release_chunks, max_export=RELEASE_MAX_EXPORT) == 0,
                       "release staging withdrew a map")
        site = workspace / "site"
        mapper.require(curate.catalog_rows(site).keys() == approvals.keys()
                       and curate.published_slugs(site) == approvals.keys(), "release inventory mismatch")
        mapper.require((site / "_headers").is_file() and (site / "404.html").is_file()
                       and (site / "assets" / f"v{mapper.BUNDLE_VERSION}" / "curated.js").is_file(),
                       "release layout is incomplete")
        before = site_manifest(site)
        report(release_site=before, catalog=sorted(approvals))

        # Prove the real curator can withdraw and restage this bundle format
        # using a disposable copy of the runner-only workspace.
        with tempfile.TemporaryDirectory(dir=workspace.parent) as scratch:
            copy = Path(scratch) / "withdrawal"
            shutil.copytree(workspace, copy)
            copy_site = copy / "site"
            retired, retained = [case[0] for case in CASES.values()]
            retained_before = site_manifest(copy_site / retained)
            old_inode = copy_site.stat().st_ino
            with curate.locked_workspace(copy):
                curate.revoke(copy, retired, approvals, check=checked_pin,
                              max_export=RELEASE_MAX_EXPORT, repository_id=approvals[retired]["id"])
                mapper.require(copy_site.stat().st_ino != old_inode
                               and not (copy_site / retired).exists()
                               and set(curate.catalog_rows(copy_site)) == {retained}
                               and site_manifest(copy_site / retained) == retained_before,
                               "withdrawal did not exchange complete site generations")
                mapper.require(curate.stage(copy, assets, approvals, check=checked_pin,
                                            load=load_release_chunks, max_export=RELEASE_MAX_EXPORT) == 0
                               and set(curate.catalog_rows(copy_site)) == {retained}
                               and not (copy_site / retired).exists()
                               and site_manifest(copy_site / retained) == retained_before,
                               "restaging changed the retained map or restored the withdrawn map")
            report(withdrawal="atomic exchange; old route and chunks absent; retained map byte-identical after restage",
                   removed=retired, retained=retained, replacement_site=site_manifest(copy_site))
        mapper.require(site_manifest(site) == before, "release site changed during withdrawal verification")
    return 0


def operate(command, workspace, argument):
    # The token stays in this process. The curator calls these lookups from the
    # locked stage or revoke path and runs no subprocesses.
    api = partial(curate.api, token=os.environ.pop("CURATED_ELIGIBILITY_TOKEN", None) or None)
    approvals = release_approvals()

    def live_pin(slug, approval):
        repo_id, commit = approval["id"], approval["commit"]
        tree, date = check_eligibility(slug, repo_id, commit, api)
        return curate.Pin(commit, tree, date, {})

    with curate.locked_workspace(workspace, wait=command == "revoke"):
        if command == "stage":
            return curate.stage(workspace, Path(argument), approvals, check=live_pin,
                                load=load_release_chunks, max_export=RELEASE_MAX_EXPORT)
        mapper.require(argument in approvals, "only the two release pins can be revoked with this command")
        curate.revoke(workspace, argument, approvals, check=live_pin, max_export=RELEASE_MAX_EXPORT,
                      repository_id=approvals[argument]["id"])
        return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("eligibility").add_argument("pins", type=Path)
    prepare = commands.add_parser("build")
    prepare.add_argument("workspace", type=Path)
    prepare.add_argument("runner", type=Path)
    prepare.add_argument("pins", type=Path)
    for name, argument in (("stage", "assets"), ("revoke", "slug")):
        command = commands.add_parser(name)
        command.add_argument("workspace", type=Path)
        command.add_argument(argument)
    args = parser.parse_args()
    if args.command == "eligibility":
        eligibility(args.pins)
        return 0
    if args.command == "build":
        return build(args.workspace, args.runner, args.pins)
    return operate(args.command, args.workspace, args.assets if args.command == "stage" else args.slug)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except mapper.Refused as error:
        report(refused=str(error))
        sys.exit(1)
    except (subprocess.SubprocessError, OSError, ValueError, KeyError, StopIteration) as error:
        report(error_type=type(error).__name__, errno=getattr(error, "errno", None),
               returncode=getattr(error, "returncode", None))
        sys.exit(1)
