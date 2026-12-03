#!/usr/bin/env python3
"""Curator-only tool for the static public maps. See docs/design/public-maps/curation.md."""

import argparse
import contextlib
from dataclasses import dataclass
import datetime as dt
import fcntl
import gzip
import html
import json
import os
from pathlib import Path
import re
import resource
import shutil
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile
import tomllib
import urllib.parse
import urllib.request

from mapper import (
    BUNDLE_VERSION, EDGE_KINDS, EXTENSIONS, MAX_FILES, MAX_PAGE, MAX_SCRATCH, MIB, PART_BYTES, Refused,
    approved_sources, map_offline, require, sha, source_files, split_document, stage_blobs, validate_bundle,
)

ROOT = Path(__file__).resolve().parents[2]
ALLOWLIST = Path(__file__).with_name("allowlist.json")
MAX_JOBS_PER_DAY = 4
SLUG = re.compile(r"[a-z0-9][a-z0-9-]{0,38}/[a-z0-9_][a-z0-9_.-]{0,99}", re.ASCII)


@dataclass(frozen=True)
class Pin:
    commit: str
    tree: str
    date: str
    files: dict[str, tuple[str, int, str]]


def slug_path(slug):
    require(isinstance(slug, str) and SLUG.fullmatch(slug), "expected a canonical owner/repo")
    require(slug.split("/", 1)[0] not in {"assets", "fonts"}, "repository overlaps a site asset path")
    return Path(slug)


def date(value):
    stamp = dt.datetime.fromisoformat(value)
    require(stamp.tzinfo is not None, "GitHub commit date has no time zone")
    return stamp.astimezone(dt.UTC).date().isoformat()


def read_bytes(path, limit):
    with path.open("rb") as stream:
        data = stream.read(limit + 1)
    require(len(data) <= limit, f"{path.name} exceeds its size limit")
    return data


def read_json(path, limit=MAX_PAGE):
    return json.loads(read_bytes(path, limit))


def write_json(path, value, limit=MAX_PAGE):
    data = json.dumps(value, ensure_ascii=True, separators=(",", ":")).encode()
    require(len(data) <= limit, f"{path.name} exceeds its size limit")
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        pending = Path(stream.name)
        try:
            stream.write(data)
            stream.close()
            pending.replace(path)
        finally:
            pending.unlink(missing_ok=True)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def network_deadline(_signum, _frame):
    raise TimeoutError("GitHub response timed out")


def api(path, *, token=None):
    # Only this API origin can receive a token. Ignore proxy settings and
    # refuse redirects, including redirects after a repo transfer or rename.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    request = urllib.request.Request("https://api.github.com/repos/" + path,
                                     headers={"User-Agent": "tolmap-curator"})
    if token is not None:
        request.add_unredirected_header("Authorization", f"Bearer {token}")
    limit = 4 * MIB
    signal.signal(signal.SIGALRM, network_deadline)
    signal.alarm(20)
    try:
        with opener.open(request, timeout=8) as response:
            data = response.read(limit + 1)
        require(len(data) <= limit, "GitHub response exceeds its size limit")
        return json.loads(data)
    except urllib.error.HTTPError as error:
        raise Refused(f"GitHub eligibility unavailable (HTTP {error.code})") from None
    except OSError:
        raise Refused("GitHub eligibility request failed") from None
    finally:
        signal.alarm(0)


def commit_metadata(slug, commit):
    metadata = api(f"{slug}/git/commits/{commit}")
    require(metadata["sha"] == commit, "GitHub returned a different commit")
    return sha(metadata["tree"]["sha"]), date(metadata["committer"]["date"])


def eligible(slug, approval):
    repository = api(slug)
    require(
        type(repository["id"]) is int and repository["id"] == approval["id"]
        and repository["private"] is False
        and repository["visibility"] == "public" and repository["full_name"].lower() == slug,
        "repository is no longer the approved public repository",
    )
    branch = repository["default_branch"]
    ref = api(f"{slug}/git/ref/heads/{urllib.parse.quote(branch, safe='')}")
    require(ref["ref"] == "refs/heads/" + branch and ref["object"]["type"] == "commit",
            "GitHub did not confirm the default branch")
    commit = sha(ref["object"]["sha"])
    tree_id, commit_date = commit_metadata(slug, commit)
    tree = api(f"{slug}/git/trees/{tree_id}?recursive=1")
    require(tree["sha"] == tree_id, "GitHub returned a different tree")
    return Pin(commit, tree_id, commit_date, approved_sources(source_files(tree), approval["languages"]))


def git_limits():
    resource.setrlimit(resource.RLIMIT_FSIZE, (32 * MIB, 32 * MIB))
    resource.setrlimit(resource.RLIMIT_AS, (256 * MIB, 256 * MIB))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))


def run_git(*args, **kwargs):
    subprocess.run(
        ["/usr/bin/timeout", "--signal=KILL", "30s", "/usr/bin/git",
         "-c", "core.hooksPath=/dev/null", "-c", "credential.helper=",
         "-c", "http.followRedirects=false", "-c", "fetch.unpackLimit=1",
         "-c", "protocol.allow=never", "-c", "protocol.https.allow=always", *args],
        check=True, preexec_fn=git_limits,
        env={
            "PATH": "/usr/bin:/bin", "HOME": "/nonexistent", "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_TERMINAL_PROMPT": "0",
        },
        **kwargs,
    )


def acquire_sources(scratch, slug, wanted, source):
    # Fetch only blob IDs from the pinned tree into a fresh object store.
    # No repository checkout, hooks, submodules, or LFS smudge filters.
    objects = scratch / "objects.git"
    run_git("init", "--quiet", "--bare", "--template=", str(objects))
    request = [blob for _, (blob, _, _) in sorted(wanted.items())]
    unique = "".join(f"{blob}\n" for blob in sorted(set(request))).encode()
    run_git("-C", str(objects), "fetch", "--quiet", "--no-tags", "--no-recurse-submodules",
            "--no-write-fetch-head", "--no-auto-maintenance", "--stdin",
            f"https://github.com/{slug}.git", input=unique)
    with tempfile.TemporaryFile(dir=scratch) as batch:
        run_git("-C", str(objects), "cat-file", "--batch",
                input="".join(f"{blob}\n" for blob in request).encode(), stdout=batch)
        batch.seek(0)
        stage_blobs(batch, source, wanted)


def load_published_map(map_path, symbol_files):
    map_data = read_bytes(map_path, MAX_PAGE)
    map_doc = json.loads(map_data)
    require(0 < len(map_doc["F"]) <= MAX_FILES, "map exceeds file limit or is empty")
    symbols = {}
    size = len(map_data)
    for name, data in symbol_files:
        size += len(data)
        require(size <= MAX_SCRATCH, "fixture exceeds total export limit")
        district = name.removesuffix(".json")
        symbol_doc = json.loads(data)
        require(name == district + ".json" and district in map_doc["districts"]
                and str(symbol_doc["district"]) == district and district not in symbols,
                "symbols do not match map districts")
        symbols[district] = symbol_doc
    entry = {"map": map_doc, "symbols": symbols}
    return {**entry, "bundle": fixture_bundle(map_doc, symbols)}


def fixture_bundle(map_doc, symbols):
    """Project the checked-in preview fixtures into the current viewer format."""
    overview = {**map_doc, "bundle_version": BUNDLE_VERSION, "symbol_edge_kinds": EDGE_KINDS}
    if not symbols:
        return validate_bundle({0: split_document(overview)}, overview_only=True)
    overview.update(S={}, U={})
    documents = {}
    incoming = {}
    for district, doc in symbols.items():
        require(doc.get("kinds") == EDGE_KINDS, "unexpected pinned fixture legend")
        files = set(doc["files"])
        indices = doc.get("symbol_indices")
        require(type(indices) is list, "invalid pinned fixture symbol indices")
        rows = dict(zip(indices, doc["symbols"], strict=True))
        edges = [edge for edge in doc["edges"] if rows[edge[0]][0] in files]
        endpoints = {edge[1] for edge in edges}
        keep = [pos for pos, i in enumerate(indices) if rows[i][0] in files or i in endpoints]
        projected = {key: value for key, value in doc.items() if key != "kinds"}
        projected.update(
            bundle_version=BUNDLE_VERSION,
            edges=edges,
            symbol_indices=[indices[pos] for pos in keep],
            symbols=[doc["symbols"][pos] for pos in keep],
        )
        if doc.get("symbol_rings") is not None:
            projected["symbol_rings"] = [doc["symbol_rings"][pos] for pos in keep]
        if doc.get("header_rings") is not None:
            keys = {str(i) for i in projected["symbol_indices"]}
            projected["header_rings"] = {k: v for k, v in doc["header_rings"].items() if k in keys}
        documents[int(district) + 1] = projected
        for _, target, _, _ in edges:
            destination = overview["N"][rows[target][0]][0]
            if destination != int(district):
                incoming.setdefault(destination, {}).setdefault(str(target), set()).add(int(district))

    for component, doc in documents.items():
        doc["incoming"] = {target: sorted(sources)
                           for target, sources in incoming.get(component - 1, {}).items()}
    return validate_bundle({0: split_document(overview), **{
        component: split_document(doc) for component, doc in documents.items()
    }})


def component_name(component):
    return "map" if component == 0 else f"d{component - 1}"


def save_chunks(directory, bundle):
    directory.mkdir()
    for component, parts in bundle.items():
        name = component_name(component)
        for i, data in enumerate(parts):
            (directory / f"{name}-{i}.part").write_bytes(data)
        if component:
            write_json(directory / f"{name}.json", len(parts))


def load_chunks(workspace, snapshot):
    require(snapshot.get("bundle_version") == BUNDLE_VERSION,
            "snapshot requires refresh for the current bundle version")
    directory = snapshot_chunks(workspace, snapshot["slug"]) / static_chunk_key(snapshot)
    counts = snapshot["parts"]
    require(type(counts) is dict and 0 < len(counts) <= MAX_FILES + 1,
            "invalid snapshot component manifest")
    bundle = {}
    size = 0
    for key, count in counts.items():
        require(key.isascii() and key.isdecimal() and len(key) <= 10
                and str(int(key)) == key and 0 <= int(key) < 2**32 - 1
                and type(count) is int and 0 < count <= MAX_SCRATCH // PART_BYTES,
                "invalid snapshot component manifest")
        component = int(key)
        name = component_name(component)
        bundle[component] = []
        for index in range(count):
            data = read_bytes(directory / f"{name}-{index}.part", PART_BYTES)
            size += len(data)
            require(size <= MAX_SCRATCH, "snapshot exceeds total export limit")
            bundle[component].append(data)
    return {**snapshot, "bundle": validate_bundle(bundle)}


def snapshot_chunks(workspace, slug):
    return workspace / "snapshot-chunks" / slug_path(slug)


def save_snapshot(workspace, candidate, bundle):
    root = snapshot_chunks(workspace, candidate["slug"])
    root.mkdir(parents=True, exist_ok=True)
    destination = root / static_chunk_key(candidate)
    current = snapshot_path(workspace, candidate["slug"])
    current.parent.mkdir(parents=True, exist_ok=True)
    # The manifest commits the pin and bundle version together. Even at the
    # same pin, a migration installs new chunks without editing the old ones.
    if current.exists():
        active = read_json(current)
        require((active["commit"], active.get("bundle_version")) != (candidate["commit"], BUNDLE_VERSION),
                "cannot replace chunks of the active snapshot")
    with tempfile.TemporaryDirectory(dir=root) as pending:
        chunks = Path(pending) / "chunks"
        save_chunks(chunks, bundle)
        if destination.exists():
            shutil.rmtree(destination)
        chunks.rename(destination)
        write_json(current, {**candidate, "bundle_version": BUNDLE_VERSION,
                             "parts": {str(key): len(parts) for key, parts in bundle.items()}})
    for old in root.iterdir():
        if old != destination:
            shutil.rmtree(old)


def remove_snapshot(workspace, slug):
    # Site detachment precedes both operations. If interrupted, withdrawal
    # recovery runs before refresh can reuse the snapshot.
    root = snapshot_chunks(workspace, slug)
    if root.exists():
        shutil.rmtree(root)
    snapshot_path(workspace, slug).unlink(missing_ok=True)


def load_allowlist():
    entries = read_json(ALLOWLIST, MIB)
    require(isinstance(entries, dict), "invalid production allowlist")
    for slug, entry in entries.items():
        slug_path(slug)
        languages = entry["languages"]
        require(valid_repository_id(entry["id"]) and isinstance(languages, list)
                and languages and len(languages) == len(set(languages))
                and set(languages) <= set(EXTENSIONS.values()), "invalid production approval")
    return entries


def snapshot_path(workspace, slug):
    path = slug_path(slug)
    return workspace / "snapshots" / path.parent / (path.name + ".json")


def invalidate_site(workspace):
    path = workspace / "site"
    if path.exists():
        with tempfile.TemporaryDirectory(dir=workspace) as pending:
            path.rename(Path(pending) / "old-site")


def valid_repository_id(value):
    return type(value) is int and value > 0


def snapshot_repository_id(snapshot, slug):
    repository_id = snapshot["repository_id"]
    require(snapshot["slug"] == slug and valid_repository_id(repository_id),
            "stored map has no matching repository identity")
    return repository_id


def verified_snapshot(snapshot, approval, head):
    commit = sha(snapshot["commit"])
    require(snapshot["repository_id"] == approval["id"]
            and snapshot["languages"] == approval["languages"], "stored map approval differs")
    tree, commit_date = ((head.tree, head.date) if commit == head.commit
                         else commit_metadata(snapshot["slug"], commit))
    require(snapshot["tree"] == tree and snapshot["date"] == commit_date,
            "stored map pin differs from GitHub")
    return snapshot


def page(title, body, preview=False):
    robots = "noindex, nofollow" if preview else "noarchive"
    return f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="{robots}">
<title>{html.escape(title)}</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/assets/v{BUNDLE_VERSION}/curated.css">
</head>
<body>
{body}
</body>
</html>
"""


def static_chunk_key(entry):
    return f"{sha(entry['commit'])}-v{BUNDLE_VERSION}"


def omission_summary(doc, staged_sources):
    def files(count, category):
        return f"{count:,} {category} file{'s' if count != 1 else ''}"

    tests = doc.get("excluded_tests")
    if staged_sources is None:
        if type(tests) is int and tests > 0:
            return f"This map leaves out {files(tests, 'test')}. Other omission counts are unavailable."
        return "File omission counts are unavailable for this map."

    coverage = doc["coverage"]
    collapsed = coverage.get("generated_collapsed", 0)
    excluded = coverage.get("generated_excluded", 0)
    require(all(type(count) is int and count >= 0 for count in (staged_sources, tests, collapsed, excluded)),
            "invalid map omission counts")
    other = staged_sources - len(doc["F"]) - tests - collapsed - excluded
    require(other >= 0, "map omission counts exceed staged source files")
    categories = [files(count, category) for count, category in (
        (tests, "test"), (collapsed + excluded, "generated"), (other, "other source"),
    ) if count]
    if not categories:
        return "This map includes all staged source files."
    return "This map leaves out " + (" and ".join(categories) if len(categories) < 3
                                     else ", ".join(categories[:-1]) + ", and " + categories[-1]) + "."


def staged_source_count(wanted):
    return sum(Path(path).suffix in EXTENSIONS for path in wanted)


def render_map_page(entry, bundle, overview, preview=False):
    slug = str(slug_path(entry["slug"]))
    commit, commit_date = sha(entry["commit"]), dt.date.fromisoformat(entry["date"])
    metadata = f'<p class="curated-meta">Generated by Tolmap · <time datetime="{commit_date}">{commit_date}</time></p>'
    omissions = html.escape(omission_summary(overview, entry.get("staged_source_count")))
    data = json.dumps({
        "root": f"/{slug}/chunks/{static_chunk_key(entry)}/",
        "mapParts": len(bundle[0]),
        "hierarchical": len(bundle) > 1,
        "version": BUNDLE_VERSION,
    }, separators=(",", ":"))
    label = '<p class="curated-preview">Local fixture preview</p>' if preview else ""
    doc = page(f"{slug} · Tolmap",
               f'<header class="curated-heading"><a href="/">All maps</a>{label}<h1>{slug}</h1>'
               f'{metadata}<p class="curated-meta curated-omissions">{omissions}</p>'
               f'<a class="curated-commit" href="https://github.com/{slug}/commit/{commit}">{commit}</a></header>'
               '<main id="curated-map" class="curated-map"></main>'
               f'<script type="application/json" id="curated-data">{data}</script>'
               f'<script type="module" src="/assets/v{BUNDLE_VERSION}/curated.js"></script>', preview).encode("utf-8")
    require(len(doc) <= MAX_PAGE, "rendered map exceeds page size limit")
    return doc


def write_site(path, assets, snapshots, preview=False):
    require(not path.exists(), "site output path already exists")
    with tempfile.TemporaryDirectory(dir=path.parent) as pending:
        output = Path(pending) / "site"
        static_assets = output / "assets" / f"v{BUNDLE_VERSION}"
        static_assets.mkdir(parents=True)
        for name in ("curated.js", "curated.css"):
            shutil.copyfile(assets / name, static_assets / name)
        shutil.copytree(ROOT / "web/public/fonts", output / "fonts")
        shutil.copyfile(ROOT / "web/public/favicon.svg", output / "favicon.svg")
        cache = "Cache-Control: no-store, max-age=0"
        csp = (
            "Content-Security-Policy: default-src 'none'; script-src 'self'; "
            "style-src 'self' 'unsafe-inline'; img-src 'self'; font-src 'self'; connect-src 'self'; "
            "base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
        )
        robots = "\n  X-Robots-Tag: noindex, nofollow" if preview else ""
        (output / "_headers").write_text(
            f"/*\n  {cache}\n  {csp}\n  X-Content-Type-Options: nosniff\n"
            f"  Referrer-Policy: no-referrer{robots}\n", encoding="utf-8",
        )
        listing = []
        for entry in snapshots:
            slug = str(slug_path(entry["slug"]))
            commit_date = dt.date.fromisoformat(entry["date"])
            bundle = entry["bundle"]
            overview = json.loads(b"".join(bundle[0]))
            file_count = len(overview["F"])
            listing.append(
                f'<li><a href="/{slug}">{slug}</a>'
                f'<p>{file_count} mapped files · <time datetime="{commit_date}">{commit_date}</time></p></li>'
            )
            directory = output / slug
            directory.mkdir(parents=True)
            (directory / "index.html").write_bytes(render_map_page(entry, bundle, overview, preview))
            components = directory / "chunks"
            components.mkdir()
            save_chunks(components / static_chunk_key(entry), bundle)
        label = '<p class="curated-preview">Local fixture preview</p>' if preview else ""
        content = '<ul class="curated-list">' + "".join(listing) + "</ul>" if listing else "<p>No maps available.</p>"
        (output / "index.html").write_text(
            page("Repository maps · Tolmap",
                 f'<main class="curated-directory"><p class="curated-wordmark">Tolmap</p>{label}'
                 f'<h1>Repository maps</h1>{content}</main>', preview), encoding="utf-8",
        )
        (output / "404.html").write_text(
            page("Map unavailable · Tolmap",
                 '<main class="curated-directory"><h1>Map unavailable</h1><a href="/">All maps</a></main>',
                 preview), encoding="utf-8",
        )
        output.rename(path)


def fixture_snapshots():
    fixtures = tomllib.loads((ROOT / "data/fixtures.toml").read_text())
    for name, slug, commit_date in (
        ("tolmap", "onsager-ai/tolmap", "2026-09-26"),
        ("flask", "pallets/flask", "2026-09-08"),
    ):
        if name == "tolmap":
            check = ROOT / "web/check-fixtures"
            with tempfile.TemporaryDirectory() as directory:
                map_path = Path(directory) / "map.json"
                with gzip.open(check / "onsager-ai__tolmap.json.gz", "rb") as raw:
                    map_path.write_bytes(raw.read(MAX_PAGE + 1))
                with tarfile.open(check / "onsager-ai__tolmap.symbols.tar.gz", "r|gz") as archive:
                    data = load_published_map(
                        map_path, fixture_symbol_files(archive),
                    )
        else:
            data = load_published_map(ROOT / "data/flask.json", ())
        yield {"slug": slug, "commit": fixtures[name]["commit"], "date": commit_date, **data}


def fixture_symbol_files(archive):
    total = 0
    for index, member in enumerate(archive):
        require(index <= MAX_FILES and 0 <= member.size <= MAX_PAGE,
                "fixture symbol archive exceeds file limits")
        total += member.size
        require(total <= MAX_SCRATCH, "fixture symbol archive exceeds total byte limit")
        if member.isfile():
            with archive.extractfile(member) as stream:
                yield Path(member.name).name, stream.read(member.size)
        else:
            require(member.isdir() and member.size == 0, "unexpected fixture archive member")


def approved(slug, allowlist, denied):
    slug_path(slug)
    entry = allowlist.get(slug)
    return entry if entry and slug not in denied and entry["id"] not in denied.values() else None


def read_ids(path):
    return read_json(path, MIB) if path.exists() else {}


def detached_site_id(path):
    # The name survives partial deletion of the contents. Zero marks an unresolved ID.
    return int(path.name) or None


def detach_site(workspace, destination):
    site = workspace / "site"
    if site.exists():
        destination.parent.mkdir(parents=True, exist_ok=True)
        return site.rename(destination)
    return None


def revoke(workspace, slug, allowlist):
    path = snapshot_path(workspace, slug)
    recover_withdrawals(workspace)
    exclusions = workspace / "opt-outs.json"
    denied = read_ids(exclusions)
    detached_dir = workspace / "detached-sites" / slug_path(slug)
    detached = next(detached_dir.iterdir(), None) if detached_dir.exists() else None
    repository_id = denied.get(slug)
    if not valid_repository_id(repository_id) and detached is not None:
        repository_id = detached_site_id(detached)
    if not valid_repository_id(repository_id):
        try:
            if path.exists():
                repository_id = snapshot_repository_id(read_json(path), slug)
            else:
                prior_ids = read_ids(workspace / "withdrawn-repository-ids.json")
                repository_id = prior_ids.get(slug, allowlist.get(slug, {}).get("id"))
        except (OSError, KeyError, TypeError, ValueError):
            repository_id = None
    resolved = valid_repository_id(repository_id)
    denied[slug] = repository_id if resolved else None
    detached = detach_site(workspace, detached_dir / str(denied[slug] or 0)) or detached
    write_json(exclusions, denied, MIB)
    if not resolved:
        raise Refused(f"{slug}: cannot resolve the repository ID for revocation")
    remove_snapshot(workspace, slug)
    if detached is not None:
        shutil.rmtree(detached)


def recover_opt_outs(workspace):
    exclusions = workspace / "opt-outs.json"
    denied = read_ids(exclusions)
    detached_sites = sorted((workspace / "detached-sites").glob("*/*/*"))
    for detached in detached_sites:
        slug = f"{detached.parent.parent.name}/{detached.parent.name}"
        if not valid_repository_id(denied.get(slug)):
            denied[slug] = detached_site_id(detached)
    require(all(valid_repository_id(value) for value in denied.values()),
            "resolve repository IDs for pending opt-outs")
    if detached_sites:
        write_json(exclusions, denied, MIB)
        for detached in detached_sites:
            remove_snapshot(workspace, f"{detached.parent.parent.name}/{detached.parent.name}")
            shutil.rmtree(detached)
    return denied


def finish_withdrawal(workspace, slug, pending, previous_site=None):
    repository_id = detached_site_id(pending)
    if repository_id is not None:
        records = workspace / "withdrawn-repository-ids.json"
        prior_ids = read_ids(records)
        if prior_ids.get(slug) != repository_id:
            prior_ids[slug] = repository_id
            write_json(records, prior_ids, MIB)
    remove_snapshot(workspace, slug)
    if previous_site is None:
        shutil.rmtree(pending)
    else:
        pending.rename(previous_site)


def recover_withdrawals(workspace):
    pending_withdrawals = sorted((workspace / "detached-withdrawals").glob("*/*/*"))
    for pending in pending_withdrawals:
        slug = f"{pending.parent.parent.name}/{pending.parent.name}"
        finish_withdrawal(workspace, slug, pending)
    return bool(pending_withdrawals)


def withdraw(workspace, slug, repository_id, previous_site=None):
    # Keep the pending identity and snapshot removal distinct from permanent revocation.
    pending = workspace / "detached-withdrawals" / slug_path(slug) / str(repository_id or 0)
    if detach_site(workspace, pending) is None:
        pending.mkdir(parents=True)
        previous_site = None
    finish_withdrawal(workspace, slug, pending, previous_site)


def refresh_state(workspace, slug):
    repository_id = None
    current = snapshot_path(workspace, slug)
    recover_withdrawals(workspace)
    denied = recover_opt_outs(workspace)
    try:
        snapshot = read_json(current) if current.exists() else None
        if snapshot is not None:
            repository_id = snapshot_repository_id(snapshot, slug)
        approval = approved(slug, load_allowlist(), denied)
        require(approval, "no current production approval")
        head = eligible(slug, approval)
        if snapshot is not None:
            verified_snapshot(snapshot, approval, head)
    except (OSError, KeyError, TypeError, ValueError) as error:
        if current.exists() or (workspace / "site" / slug).exists():
            withdraw(workspace, slug, repository_id)
        raise Refused(f"{slug} withdrawn locally: {error}") from error
    return approval, head, snapshot


def reserve_job(workspace, repository_id):
    path = workspace / "runs.json"
    today = dt.datetime.now(dt.UTC).date().isoformat()
    jobs = (read_json(path, MIB) if path.exists() else {}).get(today, [])
    require(repository_id not in jobs, "this repository already had a remap attempt today (UTC)")
    require(len(jobs) < MAX_JOBS_PER_DAY, "daily curator job limit reached")
    write_json(path, {today: [*jobs, repository_id]}, MIB)


def refresh(workspace, slug, binary, libraries):
    approval, head, snapshot = refresh_state(workspace, slug)
    if snapshot is not None:
        version = snapshot.get("bundle_version")
        require(version is None or version == BUNDLE_VERSION, "unsupported snapshot bundle version")
        if version == BUNDLE_VERSION and snapshot["commit"] == head.commit:
            load_chunks(workspace, snapshot)
            print(f"{slug} is already mapped at {head.commit}")
            return
    binary, libraries = binary.resolve(strict=True), libraries.resolve(strict=True)
    reserve_job(workspace, approval["id"])
    with tempfile.TemporaryDirectory(dir=workspace) as directory:
        scratch = Path(directory)
        source = scratch / "source"
        source.mkdir()
        try:
            acquire_sources(scratch, slug, head.files, source)
            bundle = map_offline(binary, libraries, source, approval["languages"])
            overview = json.loads(b"".join(bundle[0]))
            mapped = overview["F"]
            require(all(path in head.files and Path(path).suffix in EXTENSIONS for path in mapped),
                    "map contains paths outside the approved sources")
        finally:
            confirmed_approval, confirmed_head, _ = refresh_state(workspace, slug)
    require(confirmed_approval == approval, "approval changed while building")
    require(confirmed_head == head, "source pin changed while building; previous map retained")
    candidate = {
        "slug": slug, "repository_id": approval["id"], "languages": approval["languages"],
        "commit": head.commit, "tree": head.tree, "date": head.date,
        "staged_source_count": staged_source_count(head.files),
    }
    render_map_page(candidate, bundle, overview)
    save_snapshot(workspace, candidate, bundle)
    print(f"{slug} mapped at {head.commit}")


def restage_eligible_pages(previous, site, slugs):
    # Work on the detached output. Preserve the original viewer and published
    # bytes for the eligible maps without opening their legacy bundles.
    index = previous / "index.html"
    catalog = read_bytes(index, MAX_PAGE).decode("utf-8")
    for repo in sorted(previous.glob("*/*/index.html")):
        slug = repo.parent.relative_to(previous).as_posix()
        if slug not in slugs:
            shutil.rmtree(repo.parent)
            catalog, removed = re.subn(rf'<li><a href="/{re.escape(slug)}">[^<]*</a><p>[^<]*'
                                       r'<time datetime="[^"]*">[^<]*</time></p></li>', "", catalog)
            require(removed == 1, "cannot remove the withdrawn map from the staged directory")
    index.write_text(catalog.replace('<ul class="curated-list"></ul>', '<p>No maps available.</p>'),
                     encoding="utf-8")
    previous.rename(site)


def stage(workspace, assets, allowlist):
    site = workspace / "site"
    try:
        withdrawn = recover_withdrawals(workspace)
        denied = recover_opt_outs(workspace)
    except (OSError, KeyError, TypeError, ValueError):
        invalidate_site(workspace)
        raise
    with tempfile.TemporaryDirectory(dir=workspace) as pending:
        previous = Path(pending) / "site"
        snapshots = {}
        for path in sorted((workspace / "snapshots").glob("*/*.json")):
            slug = f"{path.parent.name}/{path.name.removesuffix('.json')}"
            repository_id = None
            try:
                approval = approved(slug, allowlist, denied)
                snapshot = read_json(path)
                repository_id = snapshot_repository_id(snapshot, slug)
                require(approval, "no current approval")
                head = eligible(slug, approval)
                verified_snapshot(snapshot, approval, head)
            except (OSError, KeyError, TypeError, ValueError) as error:
                withdraw(workspace, slug, repository_id, previous)
                withdrawn = True
                print(f"{slug} withdrawn locally: {error}", file=sys.stderr)
                continue
            snapshots[slug] = snapshot

        legacy = [slug for slug, snapshot in snapshots.items() if snapshot.get("bundle_version") is None]
        if legacy:
            message = f"Refresh before staging the current bundle version: {', '.join(legacy)}"
            if not withdrawn:
                raise Refused(message)
            if previous.exists():
                restage_eligible_pages(previous, site, snapshots.keys())
            print(message, file=sys.stderr)
        else:
            invalidate_site(workspace)
            write_site(site, assets, (load_chunks(workspace, snapshot) for snapshot in snapshots.values()))
        return 2 if withdrawn else 0


@contextlib.contextmanager
def locked_workspace(path, *, wait=False):
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    require(stat.S_IMODE(path.stat().st_mode) & 0o077 == 0,
            "curator workspace must be private (chmod 700)")
    with (path / ".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX if wait else fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    cmds = parser.add_subparsers(dest="command", required=True)
    production = argparse.ArgumentParser(add_help=False)
    production.add_argument("--workspace", type=Path, required=True)
    cmd = cmds.add_parser("refresh", parents=[production])
    cmd.add_argument("slug")
    cmd.add_argument("--mapper", type=Path, required=True)
    cmd.add_argument("--libraries", type=Path, required=True)
    cmd = cmds.add_parser("revoke", parents=[production])
    cmd.add_argument("slug")
    cmd = cmds.add_parser("stage", parents=[production])
    cmd.add_argument("--assets", type=Path, required=True)
    cmd = cmds.add_parser("preview")
    cmd.add_argument("--assets", type=Path, required=True)
    cmd.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()

    if args.command == "preview":
        write_site(args.output, args.assets, fixture_snapshots(), preview=True)
        return 0

    workspace = args.workspace.resolve()
    with locked_workspace(workspace, wait=args.command == "revoke"):
        if args.command == "refresh":
            refresh(workspace, args.slug, args.mapper, args.libraries)
            return 0
        try:
            allowlist = load_allowlist()
        except (OSError, KeyError, TypeError, ValueError):
            if args.command == "stage":
                invalidate_site(workspace)
            raise
        if args.command == "stage":
            return stage(workspace, args.assets, allowlist)
        slug = args.slug
        slug_path(slug)
        revoke(workspace, slug, allowlist)
        print(f"{slug} revoked locally. Replace the live site, delete historical deployments and purge caches.")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError, tarfile.TarError) as error:
        sys.exit(f"Curator refused: {error}")
