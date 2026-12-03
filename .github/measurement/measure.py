"""Measure the reviewed mapper without modifying its production inputs or output rules."""

from collections import Counter
import gzip
import json
import os
from pathlib import Path
import resource
import subprocess
import sys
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
    report(phase=name)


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
        ext = Path(os.fsdecode(raw_path)).suffix
        if ext not in mapper.EXTENSIONS:
            counts[ext or "(no extension)"] += 1
            continue
        path = raw_path.decode("utf-8")
        sources.append(dict(path=path, mode=mode, type=kind, sha=obj, size=size))
        source_bytes += size
        mapper.require(len(sources) <= max_files and source_bytes <= max_bytes,
                       "eligible source exceeds the per-repository measurement bound")
    report(tracked_entries=tracked_count, regular_tracked_bytes=tracked_bytes,
           other_entry_counts=counts.most_common(12))
    mapper.MAX_FILES = max_files
    mapper.MAX_SOURCE = max_bytes
    return mapper.source_files({"truncated": False, "tree": sources})


def coverage(entries):
    return {language: {"files": sum(item[2] == language for item in entries.values()),
                       "bytes": sum(item[1] for item in entries.values() if item[2] == language)}
            for language in sorted(set(mapper.EXTENSIONS.values()))}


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


def measure_mapper(work, binary, libraries, source, output, languages):
    def limits():
        # CPU and resident memory are bounded for the entire job by cgroup.
        resource.setrlimit(resource.RLIMIT_FSIZE, (mapper.MAX_PAGE, mapper.MAX_PAGE))
        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))

    def timed(command, **kwargs):
        error_path = work / "mapper.stderr"
        with error_path.open("wb") as stderr:
            measured = subprocess.run(
                ["/usr/bin/time", "-o", str(work / "mapper.time"), "-f",
                 "mapper wall_s=%e user_s=%U sys_s=%S largest_rss_KiB=%M exit=%x", *command],
                stdin=kwargs["stdin"], env=kwargs["env"], preexec_fn=kwargs["preexec_fn"],
                stdout=subprocess.DEVNULL, stderr=stderr,
            )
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
                     b"memory allocation": "allocation failure",
                     b"bwrap:": "Bubblewrap diagnostic"}
            report(mapper_exit=measured.returncode,
                   mapper_diagnostic=[message for key, message in known.items() if key in detail],
                   signal=signals.get(measured.returncode))
        return measured.returncode

    # Invoke the reviewed function unchanged, preserving its exact bwrap argv.
    mapper.mapping_limits = limits
    return_code = 0

    def record(command, **kwargs):
        nonlocal return_code
        return_code = timed(command, **kwargs)

    mapper.subprocess = SimpleNamespace(run=record, DEVNULL=subprocess.DEVNULL)
    mapper.map_offline(binary, libraries, source, output, languages)
    return return_code


def sizes(paths):
    return {"bytes": sum(p.stat().st_size for p in paths),
            "gzip_bytes_level6": sum(len(gzip.compress(p.read_bytes(), compresslevel=6, mtime=0)) for p in paths)}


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
    languages = sorted({entry[2] for entry in wanted.values()})
    source, out = work / "source", work / "out"
    stage(repo, source, wanted)
    report(staged_verified=coverage(wanted), mapper_languages=languages)

    phase(work, "reviewed offline mapper")
    out.mkdir(mode=0o700)
    binary = ROOT / "reviewed-mapper/target/release/tolmap"
    libraries = runner / "leiden/lib"
    mapper_exit = measure_mapper(work, binary, libraries, source, out, languages)

    if not mapper_exit:
        phase(work, "map output validation and private static preview")
    map_path = out / "map.json"
    symbol_files = sorted((out / "map.symbols").glob("*.json"))
    report(map_json=sizes([map_path]) if map_path.exists() else None, district_symbols=sizes(symbol_files))
    if mapper_exit:
        return 1
    doc = mapper.read_json(map_path)
    mapped = Counter(mapper.EXTENSIONS.get(Path(path).suffix, "other") for path in doc["F"])
    report(mapped=dict(mapped), map_files=len(doc["F"]), districts=len(doc["districts"]),
           map_lang=doc["lang"], excluded_tests=doc.get("excluded_tests"),
           mapped_path_matches=sum(path in wanted for path in doc["F"]),
           extracted_by_language=(doc.get("coverage") or {}).get("by_language"),
           landmarks=len(doc["L"]), modularity=doc["q"])
    snapshot = mapper.snapshot_from_build(out)
    curate.write_site(work / "site", runner / "curated-assets",
                      [{"slug": slug, "commit": commit, "date": date, **snapshot}], preview=True)
    report(static_html=sizes([work / "site" / slug / "index.html"]),
           static_assets=sizes(sorted((work / "site/assets").iterdir())))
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
