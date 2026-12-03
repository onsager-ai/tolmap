"""Measure the reviewed mapper without modifying its production inputs or output rules."""

from collections import Counter
import gzip
import json
import os
from pathlib import Path
import re
import resource
import subprocess
import sys
import time
from types import SimpleNamespace
from urllib.parse import quote


ROOT = Path.cwd()
sys.path[:0] = [
    str(ROOT / "reviewed-mapper/scripts/curated-maps"),
    str(ROOT / "reviewed-viewer/scripts/curated-maps"),
]
import curate
import mapper


# Independent upper bounds for one-shot admission. The inventory reports exact
# counts and bytes, including any mismatch with the prior size estimates.
CASES = {
    "magpie": ("yetone/magpie", 1383809012, "7c6d09f5c39baec0f49bf0eb518afc6824315456", 12_000, 96),
    "t3code": ("pingdotgg/t3code", 1153130349, "4b8199987cb63f82912b8f3dbe9de6a96cdb057b", 36_000, 300),
    "orca": ("stablyai/orca", 1183888342, "5c10df158dcaec633db63dac91eca93439369bca", 30_000, 250),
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


def check_eligibility(slug, repo_id, commit):
    metadata = curate.api(slug)
    mapper.require(
        metadata["id"] == repo_id and metadata["full_name"].lower() == slug
        and metadata["private"] is False and metadata["visibility"] == "public",
        "public repository identity changed",
    )
    branch = metadata["default_branch"]
    head = curate.api(f"{slug}/git/ref/heads/{quote(branch, safe='')}")
    mapper.require(head["ref"] == f"refs/heads/{branch}" and head["object"]["type"] == "commit",
                   "default branch could not be verified")

    def details(revision):
        entry = curate.api(f"{slug}/git/commits/{mapper.sha(revision)}")
        mapper.require(entry["sha"] == revision, "commit identity changed")
        return mapper.sha(entry["tree"]["sha"]), curate.date(entry["committer"]["date"])

    pinned_tree, date = details(commit)
    default_tree, _ = details(head["object"]["sha"]) if head["object"]["sha"] != commit else (pinned_tree, date)
    for tree_id in sorted({default_tree, pinned_tree}):
        tree = curate.api(f"{slug}/git/trees/{tree_id}")
        mapper.require(tree["sha"] == tree_id and tree["truncated"] is False,
                       "root opt-out gate unavailable")
        mapper.require(not any(entry["path"] == mapper.MARKER for entry in tree["tree"]),
                       "repository has opted out")
    return pinned_tree, date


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
    subtrees = Counter()
    samples = {}
    path_markers = Counter()
    marker_samples = {}
    for path in sorted(set(files) - wanted.keys()):
        parts = path.split("/")
        rules = "+".join(mapper.source_path_exclusions(path))
        mapper.require(bool(rules), "excluded path has no staging predicate")
        prefix = parts[0] if len(parts) > 1 else "<root>"
        kind = "source" if path in source else "resolver_metadata"
        joint[kind][prefix, rules] += 1
        if kind == "source":
            key = ("/".join(parts[:min(4, len(parts) - 1)]) or "<root>", rules)
            subtrees[key] += 1
            samples.setdefault(key, path)
            directories = set(parts[:-1])
            for marker, present in (
                ("vendor_directory", bool(directories & {"node_modules", "third_party", "vendor"})),
                ("fixture_directory", bool(directories & {"fixtures", "__fixtures__", "testdata"})),
                ("output_directory", bool(directories & {"dist", "build", "generated", ".next", ".output"})),
                ("app_src", len(parts) >= 4 and parts[0] == "apps" and parts[2] == "src"),
                ("package_src", len(parts) >= 4 and parts[0] == "packages" and parts[2] == "src"),
            ):
                if present:
                    key = (prefix, rules, marker)
                    path_markers[key] += 1
                    marker_samples.setdefault(key, path)

    for kind, counts in joint.items():
        report(staging_exclusions=kind,
               joint=[[prefix, rules, count] for (prefix, rules), count in sorted(counts.items())],
               total=sum(counts.values()))
    report(excluded_source_path_evidence=[
        [prefix, rules, count, samples[prefix, rules]]
        for (prefix, rules), count in subtrees.most_common(50)
    ], source_subtree_groups=len(subtrees))
    report(excluded_source_path_markers=[
        [prefix, rules, marker, count, marker_samples[prefix, rules, marker]]
        for (prefix, rules, marker), count in sorted(path_markers.items())
    ])
    report(source_candidates=len(source), staged_source=len(staged),
           excluded_source=len(excluded))
    copies = sum(count for (prefix, _), count in joint["source"].items() if prefix == ".repos")
    mapper.require((len(source), len(staged), len(excluded), copies) == (28_557, 8_137, 20_420, 20_404)
                   and sum(joint["source"].values()) == len(excluded),
                   "T3 Code source exclusion totals differ from the pinned baseline")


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


def measure_mapper(work, binary, libraries, source, languages):
    def limits():
        # CPU and resident memory are bounded for the entire job by cgroup.
        resource.setrlimit(resource.RLIMIT_FSIZE, (mapper.MAX_PAGE, mapper.MAX_PAGE))
        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))

    def timed(command, *, check, timeout, **kwargs):
        error_path = work / "mapper.stderr"
        with error_path.open("wb") as stderr:
            # The runner cgroup supplies the aggregate deadline and CPU/RAM
            # limits for this experiment. Retain B's options and stdout fd.
            measured = subprocess.run(
                ["/usr/bin/time", "-o", str(work / "mapper.time"), "-f",
                 "mapper wall_s=%e user_s=%U sys_s=%S largest_rss_KiB=%M exit=%x", *command],
                stderr=stderr, **kwargs,
            )
        report(mapper_stdout_bytes=os.fstat(kwargs["stdout"].fileno()).st_size,
               mapper_file_limit_bytes=mapper.MAX_PAGE)
        with error_path.open("rb") as stderr:
            stderr.seek(max(0, error_path.stat().st_size - 64 * 1024))
            for line in stderr.read(64 * 1024).splitlines():
                match = re.fullmatch(
                    rb"TOLMAP_DIAG phase=(extract|extracted|map|mapped|symbol-output|spool-reclaimed"
                    rb"|validate-output|export-stdout|naming|district-symbols)"
                    rb"(?: file=(spool-segment-[0-9]+"
                    rb"|/tmp/out/map\.(?:json(?:\.tmp)?|names\.json"
                    rb"|symbols(?:\.tmp)?/[0-9]+\.json)|stdout-memfd)"
                    rb" offset=([0-9]+) requested=([0-9]+))?"
                    rb"(?: scratch_used=([0-9]+))?(?: spool_bytes=([0-9]+) segments=([0-9]+))?", line,
                )
                if match:
                    phase_name, file, offset, requested, scratch, spool, segments = match.groups()
                    fields = {"mapper_phase": phase_name.decode("ascii")}
                    if file:
                        fields.update(write_file=file.decode("ascii"), offset_bytes=int(offset),
                                      requested_bytes=int(requested), intended_end_bytes=int(offset) + int(requested))
                    if scratch:
                        fields["scratch_used_bytes"] = int(scratch)
                    if spool:
                        fields.update(spool_bytes=int(spool), spool_segments=int(segments))
                    report(**fields)
        if measured.returncode:
            with error_path.open("rb") as stderr:
                detail = stderr.read(4096).lower()
            signals = {
                125: "timing or launcher error",
                137: "SIGKILL",
                152: "SIGXCPU",
                153: "SIGXFSZ",
            }
            known = {b"no space left on device": "scratch space exhausted",
                     b"file too large": "file-size limit",
                     b"exceed page size": "export size limit",
                     b"memory allocation": "allocation failure",
                     b"bwrap:": "Bubblewrap diagnostic"}
            report(mapper_exit=measured.returncode,
                   mapper_diagnostic=[message for key, message in known.items() if key in detail],
                   signal=signals.get(measured.returncode))
        if check:
            measured.check_returncode()
        return measured

    # Invoke the reviewed function unchanged, preserving its exact bwrap argv.
    mapper.mapping_limits = limits
    mapper.subprocess = SimpleNamespace(run=timed, DEVNULL=subprocess.DEVNULL)
    return mapper.map_offline(binary, libraries, source, languages)


def sizes(paths):
    return {"bytes": sum(p.stat().st_size for p in paths),
            "gzip_bytes_level6": sum(len(gzip.compress(p.read_bytes(), compresslevel=6, mtime=0)) for p in paths)}


STARTED = time.monotonic()


def main():
    name, work, runner = sys.argv[1:]
    work, runner = Path(work), Path(runner)
    slug, repo_id, commit, max_files, max_mib = CASES[name]
    report(repo=slug, commit=commit, input_max_files=max_files, input_max_mib=max_mib)
    phase(work, "public identity and opt-out")
    tree, date = check_eligibility(slug, repo_id, commit)

    phase(work, "anonymous pinned Git acquisition")
    repo = work / "objects.git"
    repo.mkdir(mode=0o700)
    subprocess.run(git(repo, "init", "--bare", "--template="), env=GIT_ENV, check=True)
    subprocess.run(git(repo, "fetch", "--depth=1", "--no-tags", "--no-recurse-submodules",
                       "--no-auto-maintenance", "--no-write-fetch-head",
                       f"https://github.com/{slug}.git", commit), env=GIT_ENV, check=True)
    verified = subprocess.check_output(git(repo, "rev-parse", f"{commit}^{{tree}}"), env=GIT_ENV)
    mapper.require(verified.decode().strip() == tree, "downloaded tree does not match pinned commit")

    phase(work, "complete subtree inventory and source validation")
    files = inventory(repo, tree, max_files, max_mib * mapper.MIB)
    languages = sorted(set(mapper.EXTENSIONS.values()))
    wanted = mapper.approved_sources(files, languages)
    report(eligible_before_path_filters=coverage(files), staged_candidate=coverage(wanted))
    if name == "t3code":
        report_exclusions(files, wanted)
        route = "apps/marketing/src/pages/.well-known/security.txt.ts"
        mapper.require(route in wanted, "pinned .well-known source was omitted during staging")
    languages = sorted({entry[2] for entry in wanted.values()})
    source = work / "source"
    phase(work, "verified source and metadata staging")
    stage(repo, source, wanted)
    report(staged_verified=coverage(wanted), mapper_languages=languages)

    phase(work, "reviewed offline mapper")
    binary = ROOT / "reviewed-mapper/target/release/tolmap"
    libraries = runner / "leiden/lib"
    payload = measure_mapper(work, binary, libraries, source, languages)
    phase(work, "map export validation")
    snapshot = mapper.snapshot_from_build(payload)
    doc = snapshot["map"]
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
    report(map_bytes=len(payload.split(b',"symbols":{', 1)[0]) - len(b'{"map":'),
           export_bytes=len(payload), export_gzip_bytes_level6=len(gzip.compress(payload, compresslevel=6, mtime=0)))
    phase(work, "private static preview generation")
    curate.write_site(work / "site", runner / "curated-assets",
                      [{"slug": slug, "commit": commit, "date": date, **snapshot}], preview=True)
    site = work / "site"
    report(static_html=sizes([site / slug / "index.html"]),
           static_assets=sizes(sorted((site / "assets").iterdir())),
           static_site_bytes=sum(path.stat().st_size for path in site.rglob("*") if path.is_file()))
    (work / "slug").write_text(slug + "\n")
    phase(work, "static preview built")
    return 0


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
