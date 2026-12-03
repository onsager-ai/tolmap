#!/usr/bin/env python3
"""Curator-only tool for the static public maps. See docs/design/public-maps/curation.md."""

import argparse
import contextlib
import datetime as dt
import fcntl
import gzip
import hashlib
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

ROOT = Path(__file__).resolve().parents[2]
ALLOWLIST = Path(__file__).with_name("allowlist.json")
MIB = 1024 * 1024
MAX_FILES = 1000
MAX_SOURCE = 25 * MIB
MAX_PAGE = 20 * MIB
MAX_JOBS_PER_DAY = 4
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


def git_limits():
    resource.setrlimit(resource.RLIMIT_FSIZE, (32 * MIB, 32 * MIB))
    resource.setrlimit(resource.RLIMIT_AS, (256 * MIB, 256 * MIB))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))


def acquire_sources(scratch, slug, wanted, source):
    # Request only the verified tree's blob IDs. Git's object protocol
    # transfers LFS pointers as ordinary blobs and never invokes LFS.
    objects = scratch / "objects.git"
    git = ["/usr/bin/git", "-c", "core.hooksPath=/dev/null",
           "-c", "credential.helper=", "-c", "http.followRedirects=false",
           "-c", "fetch.unpackLimit=1", "-c", "protocol.allow=never",
           "-c", "protocol.https.allow=always"]
    environment = {
        "PATH": "/usr/bin:/bin", "HOME": "/nonexistent", "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_TERMINAL_PROMPT": "0",
    }

    def run(*args, **kwargs):
        subprocess.run(
            ["/usr/bin/timeout", "--signal=KILL", "30s", *git, *args],
            check=True, preexec_fn=git_limits,
            env=environment, **kwargs,
        )

    run("init", "--quiet", "--bare", "--template=", str(objects))
    request = [blob for _, (blob, _, _) in sorted(wanted.items())]
    unique = "".join(f"{blob}\n" for blob in sorted(set(request))).encode()
    run("-C", str(objects), "fetch", "--quiet", "--no-tags", "--no-recurse-submodules",
        "--no-write-fetch-head", "--no-auto-maintenance", "--stdin",
        f"https://github.com/{slug}.git", input=unique)
    with tempfile.TemporaryFile(dir=scratch) as batch:
        run("-C", str(objects), "cat-file", "--batch",
            input="".join(f"{blob}\n" for blob in request).encode(), stdout=batch)
        batch.seek(0)
        stage_blobs(batch, source, wanted)


def mapping_limits():
    resource.setrlimit(resource.RLIMIT_CPU, (60, 60))
    resource.setrlimit(resource.RLIMIT_AS, (256 * MIB, 256 * MIB))
    resource.setrlimit(resource.RLIMIT_FSIZE, (MAX_PAGE, MAX_PAGE))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))


def map_offline(binary, libraries, source, output, languages):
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


def load_allowlist():
    entries = read_json(ALLOWLIST, MIB)
    require(isinstance(entries, dict), "invalid production allowlist")
    for slug, entry in entries.items():
        slug_path(slug)
        languages = entry["languages"]
        require(type(entry["id"]) is int and entry["id"] > 0 and isinstance(languages, list)
                and languages and len(languages) == len(set(languages))
                and set(languages) <= set(EXTENSIONS.values()), "invalid production approval")
    return entries


def snapshot_path(workspace, slug):
    path = slug_path(slug)
    return workspace / "snapshots" / path.parent / (path.name + ".json")


def remove_snapshot(workspace, slug):
    snapshot_path(workspace, slug).unlink(missing_ok=True)
    invalidate_site(workspace)


def invalidate_site(workspace):
    path = workspace / "site"
    if path.exists():
        shutil.rmtree(path)


def reserve_job(workspace, slug):
    path = workspace / "runs.json"
    today = dt.datetime.now(dt.UTC).date().isoformat()
    previous = read_json(path, MIB) if path.exists() else {}
    jobs = previous.get(today, [])
    require(slug not in jobs, "this repository already had a remap attempt today (UTC)")
    require(len(jobs) < MAX_JOBS_PER_DAY, "daily curator job limit reached")
    write_json(path, {today: [*jobs, slug]})


def verified_snapshot(path, slug, approval, head):
    snapshot = read_json(path)
    commit = sha(snapshot["commit"])
    require(snapshot["slug"] == slug and snapshot["repository_id"] == approval["id"]
            and snapshot["languages"] == approval["languages"], "stored map approval differs")
    if commit != head:
        old = api(f"{slug}/git/commits/{commit}")
        require(old["sha"] == commit, "pinned commit is no longer available")
    return snapshot


def check_eligibility(workspace, slug, approval):
    try:
        return eligible(slug, approval["id"])
    except (KeyError, TypeError, ValueError) as error:
        remove_snapshot(workspace, slug)
        raise Refused(f"{slug} withdrawn locally: {error}") from error


def refresh(workspace, slug, approval, binary, libraries):
    commit, commit_date, files = check_eligibility(workspace, slug, approval)
    current = snapshot_path(workspace, slug)
    if current.exists():
        try:
            snapshot = verified_snapshot(current, slug, approval, commit)
        except (OSError, KeyError, TypeError, ValueError) as error:
            remove_snapshot(workspace, slug)
            raise Refused(f"{slug} withdrawn locally: {error}") from error
        if snapshot["commit"] == commit:
            print(f"{slug} is already mapped at {commit}")
            return
    reserve_job(workspace, slug)
    with tempfile.TemporaryDirectory(dir=workspace) as scratch:
        source, output = Path(scratch) / "source", Path(scratch) / "out"
        source.mkdir()
        output.mkdir()
        wanted = approved_sources(files, approval["languages"])
        acquire_sources(Path(scratch), slug, wanted, source)
        map_offline(binary, libraries, source, output, approval["languages"])
        data = snapshot_from_build(output)
        confirmed, _, _ = check_eligibility(workspace, slug, approval)
        require(confirmed == commit, "default branch changed while building; previous map retained")
        current.parent.mkdir(parents=True, exist_ok=True)
        snapshot = {
            "slug": slug, "repository_id": approval["id"], "languages": approval["languages"],
            "commit": commit, "date": commit_date, **data,
        }
        require(len(json.dumps(snapshot, ensure_ascii=True)) <= MAX_PAGE, "map exceeds page size limit")
        write_json(current, snapshot)
        print(f"{slug} mapped at {commit}")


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


def stage(workspace, assets, allowlist, denied):
    invalidate_site(workspace)
    snapshots = []
    withdrawn = False
    for path in sorted((workspace / "snapshots").glob("*/*.json")):
        slug = f"{path.parent.name}/{path.name.removesuffix('.json')}"
        approval = approved(slug, allowlist, denied)
        if not approval:
            path.unlink()
            withdrawn = True
            print(f"{slug} withdrawn locally: no current approval", file=sys.stderr)
            continue
        try:
            head, _, _ = eligible(slug, approval["id"])
            snapshots.append(verified_snapshot(path, slug, approval, head))
        except (OSError, KeyError, TypeError, ValueError) as error:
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
    with locked_workspace(workspace):
        if args.command == "stage":
            invalidate_site(workspace)
        allowlist = load_allowlist()
        path = workspace / "opt-outs.json"
        denied = read_json(path, MIB) if path.exists() else {}
        if args.command == "stage":
            return stage(workspace, args.assets, allowlist, denied)
        slug = args.slug
        slug_path(slug)
        if args.command == "revoke":
            denied.setdefault(slug, allowlist.get(slug, {}).get("id"))
            write_json(path, denied)
            remove_snapshot(workspace, slug)
            print(f"{slug} revoked locally. Replace the live site, delete historical deployments and purge caches.")
        else:
            approval = approved(slug, allowlist, denied)
            if not approval:
                remove_snapshot(workspace, slug)
                raise Refused(f"{slug} has no current production approval")
            refresh(workspace, slug, approval, args.mapper.resolve(strict=True),
                    args.libraries.resolve(strict=True))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError, tarfile.TarError) as error:
        sys.exit(f"Curator refused: {error}")
