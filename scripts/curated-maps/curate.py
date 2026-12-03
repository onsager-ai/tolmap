#!/usr/bin/env python3
"""Curator-only tool for the static public maps. See docs/design/public-maps/curation.md."""

import argparse
import contextlib
import datetime as dt
import fcntl
import gzip
import html
import json
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import sys
import tarfile
import tempfile
import tomllib
import urllib.parse
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
ALLOWLIST = Path(__file__).with_name("allowlist.json")
MIB = 1024 * 1024
MAX_FILES = 1000
MAX_SOURCE = 25 * MIB
MAX_PAGE = 20 * MIB
MARKER = ".tolmap-opt-out"
EXTENSIONS = {".py": "py", ".go": "go", ".ts": "ts", ".tsx": "ts", ".rs": "rs"}
SLUG = re.compile(r"[a-z0-9][a-z0-9-]{0,38}/[a-z0-9_][a-z0-9_.-]{0,99}", re.ASCII)
SHA = re.compile(r"[0-9a-f]{40}")


class Refused(ValueError):
    pass


def require(condition, message):
    if not condition:
        raise Refused(message)


def slug_path(slug):
    require(isinstance(slug, str) and SLUG.fullmatch(slug), "expected a canonical owner/repo")
    require(slug.split("/", 1)[0] not in {"assets", "fonts"}, "repository overlaps a site asset path")
    return Path(slug)


def sha(value):
    require(isinstance(value, str) and SHA.fullmatch(value), "invalid Git commit or object id")
    return value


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


def write_json(path, value):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        pending = Path(stream.name)
        try:
            stream.write(json.dumps(value, ensure_ascii=True, separators=(",", ":")).encode())
            stream.close()
            pending.replace(path)
        finally:
            pending.unlink(missing_ok=True)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def network_deadline(_signum, _frame):
    raise TimeoutError("GitHub response timed out")


def fetch(url, limit):
    # Anonymous HTTPS only. Ignore proxy/auth settings and redirects, including
    # GitHub redirects after a repository transfer or rename.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    request = urllib.request.Request(url, headers={"User-Agent": "tolmap-curator"})
    signal.signal(signal.SIGALRM, network_deadline)
    signal.alarm(20)
    try:
        with opener.open(request, timeout=8) as response:
            data = response.read(limit + 1)
        require(len(data) <= limit, "GitHub response exceeds its size limit")
        return data
    except OSError as error:
        raise Refused(f"GitHub eligibility/acquisition unavailable: {error}") from error
    finally:
        signal.alarm(0)


def api(path):
    return json.loads(fetch("https://api.github.com/repos/" + path, 4 * MIB))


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


def eligible(slug, repository_id):
    repository = api(slug)
    require(
        repository["id"] == repository_id and repository["private"] is False
        and repository["visibility"] == "public" and repository["full_name"].lower() == slug,
        "repository is no longer the approved public repository",
    )
    branch = repository["default_branch"]
    ref = api(f"{slug}/git/ref/heads/{urllib.parse.quote(branch, safe='')}")
    require(ref["ref"] == "refs/heads/" + branch and ref["object"]["type"] == "commit",
            "GitHub did not confirm the default branch")
    commit = sha(ref["object"]["sha"])
    metadata = api(f"{slug}/git/commits/{commit}")
    require(metadata["sha"] == commit, "GitHub returned a different commit")
    tree_id = sha(metadata["tree"]["sha"])
    tree = api(f"{slug}/git/trees/{tree_id}?recursive=1")
    require(tree["sha"] == tree_id, "GitHub returned a different tree")
    return commit, date(metadata["committer"]["date"]), source_files(tree)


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


def remove_snapshot(workspace, slug):
    invalidate_site(workspace)
    snapshot_path(workspace, slug).unlink(missing_ok=True)


def invalidate_site(workspace):
    path = workspace / "site"
    if path.exists():
        shutil.rmtree(path)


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
    if commit != head:
        old = api(f"{snapshot['slug']}/git/commits/{commit}")
        require(old["sha"] == commit, "pinned commit is no longer available")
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
<link rel="stylesheet" href="/assets/curated.css">
</head>
<body>
{body}
</body>
</html>
"""


def write_site(path, assets, snapshots, preview=False):
    require(not path.exists(), "site output path already exists")
    with tempfile.TemporaryDirectory(dir=path.parent) as pending:
        output = Path(pending) / "site"
        (output / "assets").mkdir(parents=True)
        for name in ("curated.js", "curated.css"):
            shutil.copyfile(assets / name, output / "assets" / name)
        shutil.copytree(ROOT / "web/public/fonts", output / "fonts")
        shutil.copyfile(ROOT / "web/public/favicon.svg", output / "favicon.svg")
        cache = "Cache-Control: no-store, max-age=0"
        csp = (
            "Content-Security-Policy: default-src 'none'; script-src 'self'; "
            "style-src 'self' 'unsafe-inline'; img-src 'self'; font-src 'self'; "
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
            commit, commit_date = sha(entry["commit"]), dt.date.fromisoformat(entry["date"])
            metadata = f'<p class="curated-meta">Generated by Tolmap · <time datetime="{commit_date}">{commit_date}</time></p>'
            listing.append(
                f'<li><a href="/{slug}">{slug}</a>'
                f'<p>{len(entry["map"]["F"])} mapped files · <time datetime="{commit_date}">{commit_date}</time></p></li>'
            )
            data = json.dumps(
                {"map": entry["map"], "symbols": entry["symbols"]}, ensure_ascii=True,
                separators=(",", ":"),
            ).replace("<", "\\u003c")
            label = '<p class="curated-preview">Local fixture preview</p>' if preview else ""
            doc = page(f"{slug} · Tolmap",
                       f'<header class="curated-heading"><a href="/">All maps</a>{label}<h1>{slug}</h1>'
                       f'{metadata}<a class="curated-commit" href="https://github.com/{slug}/commit/{commit}">{commit}</a></header>'
                       '<main id="curated-map" class="curated-map"></main>'
                       f'<script type="application/json" id="curated-data">{data}</script>'
                       '<script type="module" src="/assets/curated.js"></script>', preview)
            require(len(doc.encode()) <= MAX_PAGE, "rendered map exceeds page size limit")
            directory = output / slug
            directory.mkdir(parents=True)
            (directory / "index.html").write_text(doc, encoding="utf-8")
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
                with tarfile.open(check / "onsager-ai__tolmap.symbols.tar.gz", "r:gz") as archive:
                    data = load_published_map(
                        map_path, ((Path(member.name).name, archive.extractfile(member).read())
                                   for member in archive if member.isfile()),
                    )
        else:
            data = load_published_map(ROOT / "data/flask.json", ())
        yield {"slug": slug, "commit": fixtures[name]["commit"], "date": commit_date, **data}


def approved(slug, allowlist, denied):
    slug_path(slug)
    entry = allowlist.get(slug)
    return entry if entry and slug not in denied and entry["id"] not in denied.values() else None


def read_ids(path):
    return read_json(path, MIB) if path.exists() else {}


def detached_site_id(path):
    # The name survives partial deletion of the contents. Zero marks an unresolved ID.
    return int(path.name) or None


def revoke(workspace, slug, allowlist):
    path = snapshot_path(workspace, slug)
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
    site = workspace / "site"
    if site.exists():
        detached_dir.mkdir(parents=True, exist_ok=True)
        detached = site.rename(detached_dir / str(denied[slug] or 0))
    write_json(exclusions, denied)
    if not resolved:
        raise Refused(f"{slug}: cannot resolve the repository ID for revocation")
    path.unlink(missing_ok=True)
    if detached is not None:
        shutil.rmtree(detached)


def stage(workspace, assets, allowlist):
    invalidate_site(workspace)
    exclusions = workspace / "opt-outs.json"
    denied = read_ids(exclusions)
    detached_sites = sorted((workspace / "detached-sites").glob("*/*/*"))
    for detached in detached_sites:
        slug = f"{detached.parent.parent.name}/{detached.parent.name}"
        if not valid_repository_id(denied.get(slug)):
            denied[slug] = detached_site_id(detached)
    require(all(valid_repository_id(value) for value in denied.values()),
            "resolve repository IDs for pending opt-outs before staging")
    if detached_sites:
        write_json(exclusions, denied)
        for detached in detached_sites:
            shutil.rmtree(detached)
    records = workspace / "withdrawn-repository-ids.json"
    prior_ids = read_ids(records)
    snapshots = []
    withdrawn = False
    for path in sorted((workspace / "snapshots").glob("*/*.json")):
        slug = f"{path.parent.name}/{path.name.removesuffix('.json')}"
        repository_id = None
        try:
            approval = approved(slug, allowlist, denied)
            snapshot = read_json(path)
            repository_id = snapshot_repository_id(snapshot, slug)
            require(approval, "no current approval")
            head, _, _ = eligible(slug, approval["id"])
            snapshots.append(verified_snapshot(snapshot, approval, head))
        except (OSError, KeyError, TypeError, ValueError) as error:
            if repository_id is not None and prior_ids.get(slug) != repository_id:
                prior_ids[slug] = repository_id
                write_json(records, prior_ids)
            remove_snapshot(workspace, slug)
            withdrawn = True
            print(f"{slug} withdrawn locally: {error}", file=sys.stderr)
    write_site(workspace / "site", assets, snapshots)
    return 2 if withdrawn else 0


@contextlib.contextmanager
def locked_workspace(path):
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    require(stat.S_IMODE(path.stat().st_mode) & 0o077 == 0,
            "curator workspace must be private (chmod 700)")
    with (path / ".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    cmds = parser.add_subparsers(dest="command", required=True)
    production = argparse.ArgumentParser(add_help=False)
    production.add_argument("--workspace", type=Path, required=True)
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
    with locked_workspace(workspace):
        if args.command == "stage":
            invalidate_site(workspace)
        allowlist = load_allowlist()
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
    except (OSError, ValueError, KeyError, TypeError, tarfile.TarError) as error:
        sys.exit(f"Curator refused: {error}")
