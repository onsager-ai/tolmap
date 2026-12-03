"""Exercise curator refresh and static staging using a synthetic Git remote."""

import argparse
from contextlib import ExitStack
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from unittest.mock import patch

import curate
from check import interrupt_publication, interrupted, refuses, site_fingerprint
from check_mapper import source_tree, symbol_edge_documents, synthetic_sources
from mapper import MARKER, split_document, validate_bundle


SLUG = "test/map"
APPROVAL = {"id": 7, "languages": ["py", "go", "ts"]}
COMMIT_DATE = "2026-01-01T00:00:00Z"


class SyntheticRemote:
    def __init__(self, path):
        self.path = path
        self.git("init", "--quiet", "--template=", "--initial-branch=main", str(path))
        self.git("-C", str(path), "config", "uploadpack.allowReachableSHA1InWant", "true")
        self.blobs = synthetic_sources()
        self.pins = {}
        self.requests = []
        self.commit()

    def git(self, *args):
        return subprocess.check_output(
            ["/usr/bin/git", "-C", str(self.path.parent), "-c", "core.hooksPath=/dev/null", *args],
            text=True, env={**os.environ, "GIT_COMMITTER_DATE": COMMIT_DATE},
        ).strip()

    def commit(self):
        for name, data in self.blobs.items():
            path = self.path / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        self.git("-C", str(self.path), "add", "--all")
        self.git("-C", str(self.path), "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                 "commit", "--quiet", "--no-gpg-sign", "--date", COMMIT_DATE, "-m", "Synthetic code")
        self.head = self.git("-C", str(self.path), "rev-parse", "HEAD")
        tree = self.git("-C", str(self.path), "rev-parse", "HEAD^{tree}")
        self.pins[self.head] = (tree, {"sha": tree, **source_tree(self.blobs)})

    def api(self, query):
        if query == SLUG:
            return {"id": APPROVAL["id"], "private": False, "visibility": "public",
                    "full_name": SLUG, "default_branch": "main"}
        if query == f"{SLUG}/git/ref/heads/main":
            return {"ref": "refs/heads/main", "object": {"type": "commit", "sha": self.head}}
        for commit, (tree, document) in self.pins.items():
            if query == f"{SLUG}/git/commits/{commit}":
                return {"sha": commit, "tree": {"sha": tree}, "committer": {"date": COMMIT_DATE}}
            if query == f"{SLUG}/git/trees/{tree}?recursive=1":
                return document
        raise AssertionError(f"unexpected GitHub API request: {query}")

    def transport(self, run, command, **kwargs):
        if "fetch" in command:
            assert command[-1] == f"https://github.com/{SLUG}.git"
            self.requests.append(set(kwargs["input"].decode().splitlines()))
            command = [
                *command[:4], "-c", "protocol.file.allow=always",
                *command[4:-1], self.path.as_uri(),
            ]
        return run(command, **kwargs)


def check_refresh(root, binary, libraries):
    remote = SyntheticRemote(root / "remote")
    workspace = root / "workspace"
    allowlist = root / "approvals.json"
    curate.write_json(allowlist, {SLUG: APPROVAL})
    assets = root / "assets"
    assets.mkdir()
    for name in ("curated.js", "curated.css"):
        (assets / name).touch()

    def command(*args):
        with patch.object(sys, "argv", ["curate.py", *args, "--workspace", str(workspace)]):
            return curate.main()

    def refresh(mapper=binary):
        return command("refresh", SLUG, "--mapper", str(mapper), "--libraries", str(libraries))

    def stage():
        return command("stage", "--assets", str(assets))

    withdrawals = workspace / "withdrawn-repository-ids.json"

    real_run = subprocess.run
    with (patch.object(curate, "ALLOWLIST", allowlist),
          patch.object(curate, "api", side_effect=remote.api),
          patch.object(subprocess, "run", side_effect=lambda *args, **kw: remote.transport(real_run, *args, **kw))):
        assert refresh() == 0
        cache = curate.snapshot_path(workspace, SLUG)
        first = cache.read_bytes()
        snapshot = json.loads(first)
        assert (snapshot["repository_id"], snapshot["languages"]) == (7, APPROVAL["languages"])
        assert (snapshot["commit"], snapshot["tree"], snapshot["date"]) == (
            remote.head, remote.pins[remote.head][0], "2026-01-01",
        )
        approved_files = curate.eligible(SLUG, APPROVAL).files
        assert remote.requests == [{blob for blob, _, _ in approved_files.values()}]
        assert {"services/core/go.mod", "frontend/tsconfig.app.json"} <= approved_files.keys()
        assert "frontend/package.json" not in approved_files
        bundle = curate.load_chunks(workspace, snapshot)["bundle"]
        doc = json.loads(b"".join(bundle[0]))
        files = doc["F"]
        imports = {(files[a], files[b]) for a, b in doc["E"]}
        assert len(files) == 19 and len(bundle) > 1
        chunk_root = curate.snapshot_chunks(workspace, SLUG)
        active_parts = {part.name: part.read_bytes() for part in (chunk_root / curate.static_chunk_key(snapshot)).glob("*.part")}
        assert ("services/core/cmd/main.go", "services/core/lib/measure.go") in imports
        assert ("frontend/src/main.ts", "frontend/src/target.ts") in imports
        assert stage() == 0
        page = workspace / "site" / SLUG / "index.html"
        original_page = page.read_bytes()
        assert snapshot["commit"].encode() in original_page and b"curated-data" in original_page
        assert b"This map leaves out 1 test file." in original_page
        site_parts = page.parent / "chunks" / curate.static_chunk_key(snapshot)
        assert all((site_parts / part).read_bytes() == data for part, data in active_parts.items())
        assert refresh() == 0 and len(remote.requests) == 1  # Same pin costs no job.

        # A current manifest with bad bytes fails closed.
        active = chunk_root / curate.static_chunk_key(snapshot)
        district_part = next(part for part in active_parts if part.startswith("d"))
        published = site_fingerprint(workspace / "site")
        (active / district_part).write_bytes(b"{}")
        refuses(refresh)
        refuses(stage)
        assert cache.read_bytes() == first and len(remote.requests) == 1
        assert site_fingerprint(workspace / "site") == published
        for part, data in active_parts.items():
            (active / part).write_bytes(data)
        assert stage() == 0 and page.read_bytes() == original_page

        # Emulate an older same-pin snapshot. Keep its distinct paths and
        # existing site if replacement is invalid or interrupted.
        ledger = workspace / "runs.json"
        legacy = chunk_root / snapshot["commit"]
        active.rename(legacy)
        old_doc = {key: value for key, value in doc.items()
                   if key not in {"bundle_version", "symbol_edge_kinds"}}
        (legacy / "map-0.part").write_bytes(split_document(old_doc)[0])
        old_parts = {part.name: part.read_bytes() for part in legacy.glob("*.part")}
        old_snapshot = {key: value for key, value in snapshot.items() if key != "bundle_version"}
        curate.write_json(cache, old_snapshot)
        old_manifest = cache.read_bytes()
        documents = symbol_edge_documents()
        documents[2]["incoming"] = {}
        invalid = {component: split_document(doc) for component, doc in documents.items()}
        curate.write_json(ledger, {"2000-01-01": [7]})
        with patch.object(curate, "map_offline", side_effect=lambda *_: validate_bundle(invalid)):
            refuses(refresh)
        assert len(remote.requests) == 2 and cache.read_bytes() == old_manifest
        assert legacy.exists() and not active.exists() and page.read_bytes() == original_page
        assert stage() == 1
        assert page.read_bytes() == original_page

        real_write_json = curate.write_json

        def interrupt_snapshot_manifest(path, *args):
            if path == cache:
                raise KeyboardInterrupt
            return real_write_json(path, *args)

        curate.write_json(ledger, {"2000-01-01": [7]})
        with patch.object(curate, "write_json", side_effect=interrupt_snapshot_manifest):
            interrupted(refresh)
        assert len(remote.requests) == 3 and cache.read_bytes() == old_manifest
        assert all((legacy / part).read_bytes() == data for part, data in old_parts.items())
        assert page.read_bytes() == original_page
        refuses(lambda: curate.load_chunks(workspace, old_snapshot))
        assert stage() == 1
        assert page.read_bytes() == original_page

        curate.write_json(ledger, {"2000-01-01": [7]})
        assert refresh() == 0 and len(remote.requests) == 4
        assert cache.read_bytes() == first and not legacy.exists()
        assert stage() == 0 and page.read_bytes() == original_page

        remote.blobs["unit0.py"] += b"\nextra = 1\n"
        remote.commit()
        refuses(refresh)
        assert len(remote.requests) == 4  # A new commit does not bypass the daily quota.
        ledger = workspace / "runs.json"
        curate.write_json(ledger, {"2000-01-01": [7]})
        try:
            refresh(Path("/usr/bin/false"))
        except subprocess.CalledProcessError:
            pass
        else:
            raise AssertionError("expected a failed sandbox run")
        assert len(remote.requests) == 5 and cache.read_bytes() == first
        assert page.read_bytes() == original_page
        refuses(refresh)
        assert len(remote.requests) == 5  # The failed build consumed its reservation.
        assert stage() == 0 and cache.read_bytes() == first

        # Validation fails before a newer invalid pin can replace active data.
        curate.write_json(ledger, {"2000-01-01": [7]})
        with patch.object(curate, "map_offline", side_effect=lambda *_: validate_bundle(invalid)):
            refuses(refresh)
        assert len(remote.requests) == 6 and cache.read_bytes() == first
        assert not (chunk_root / curate.static_chunk_key({"commit": remote.head})).exists()
        assert all((active / part).read_bytes() == data for part, data in active_parts.items())
        assert stage() == 0 and page.read_bytes() == original_page

        # A newer valid candidate can also be interrupted before commit.
        curate.write_json(ledger, {"2000-01-01": [7]})
        with patch.object(curate, "write_json", side_effect=interrupt_snapshot_manifest):
            interrupted(refresh)
        assert len(remote.requests) == 7 and cache.read_bytes() == first
        assert all((active / part).read_bytes() == data for part, data in active_parts.items())
        assert stage() == 0 and page.read_bytes() == original_page

        # Approval loss withdraws before another mapping job can be reserved.
        curate.write_json(allowlist, {})
        refuses(refresh)
        assert len(remote.requests) == 7
        assert not cache.exists() and not page.exists() and not chunk_root.exists()
        assert "No maps available." in (workspace / "site/index.html").read_text()
        assert curate.read_json(withdrawals) == {SLUG: 7}
        assert not (workspace / "opt-outs.json").exists()
        curate.write_json(allowlist, {SLUG: APPROVAL})

        curate.write_json(ledger, {"2000-01-01": [7]})
        assert refresh() == 0 and len(remote.requests) == 8
        assert curate.read_json(cache)["commit"] == remote.head
        assert not page.exists()
        assert stage() == 0 and remote.head.encode() in page.read_bytes()

        remote.blobs["unit1.py"] += b"\nextra = 2\n"
        remote.commit()
        curate.write_json(ledger, {"2000-01-01": [7]})
        real_map = curate.map_offline

        def opt_out_during_map(*args):
            payload = real_map(*args)
            remote.blobs[MARKER] = b""
            remote.commit()
            return payload

        with patch.object(curate, "map_offline", side_effect=opt_out_during_map):
            refuses(refresh)
        assert len(remote.requests) == 9 and not cache.exists() and not page.exists()
        assert "No maps available." in (workspace / "site/index.html").read_text()
        refuses(refresh)
        assert not (workspace / "opt-outs.json").exists()
        assert curate.read_json(withdrawals) == {SLUG: 7}
        assert len(remote.requests) == 9  # Opt-out is checked before acquisition, too.

        # Recover the immutable ID from the withdrawal even if the approval
        # has already been removed, then reject an approval at a new slug.
        curate.write_json(allowlist, {})
        blocked_revoke(workspace, allowlist)
        denied = curate.read_json(workspace / "opt-outs.json")
        assert denied == {SLUG: 7}
        new_slug = "test/renamed"
        curate.write_json(allowlist, {new_slug: APPROVAL})
        with patch.object(curate, "api") as api:
            refuses(lambda: command("refresh", new_slug, "--mapper", str(binary),
                                    "--libraries", str(libraries)))
            api.assert_not_called()

    check_mixed_migration(root, assets, binary, libraries, allowlist, snapshot, bundle)


def check_mixed_migration(root, assets, binary, libraries, allowlist, snapshot, bundle):
    remote = SyntheticRemote(root / "mixed-remote")
    workspace = root / "mixed-stage"
    workspace.mkdir(mode=0o700)
    keep, opted_out, private = "test/keep", "test/opted-out", "test/private"
    ids = {SLUG: 7, keep: 8, opted_out: 9, private: 10}
    curate.write_json(allowlist, {slug: {**APPROVAL, "id": repo_id} for slug, repo_id in ids.items()})
    for slug, repo_id in ids.items():
        curate.save_snapshot(workspace, {**snapshot, "slug": slug, "repository_id": repo_id}, bundle)

    def api(query):
        owner, repo, *_ = query.split("/")
        slug = f"{owner}/{repo}"
        result = remote.api(SLUG + query[len(slug):])
        if query == slug:
            return {**result, "id": ids[slug], "full_name": slug,
                    "private": slug == private and (workspace / "opt-outs.json").exists()}
        return result

    def command(*args):
        with patch.object(sys, "argv", ["curate.py", *args, "--workspace", str(workspace)]):
            return curate.main()

    def stage():
        return command("stage", "--assets", str(assets))

    def refresh(mapper):
        return command("refresh", SLUG, "--mapper", str(mapper), "--libraries", str(libraries))

    site = workspace / "site"
    ledger = workspace / "runs.json"
    manifest = curate.snapshot_path(workspace, SLUG)
    commit = snapshot["commit"]
    chunk_key = curate.static_chunk_key(snapshot)
    source_chunks = curate.snapshot_chunks(workspace, SLUG) / chunk_key
    real_run = subprocess.run
    with (patch.object(curate, "ALLOWLIST", allowlist), patch.object(curate, "api", side_effect=api),
          patch.object(subprocess, "run", side_effect=lambda *args, **kw: remote.transport(real_run, *args, **kw))):
        assert stage() == 0
        page = site / SLUG / "index.html"
        prior = page.read_bytes().replace(f"/chunks/{chunk_key}/".encode(), f"/chunks/{commit}/".encode())
        page.write_bytes(prior)
        chunks = site / SLUG / "chunks"
        (chunks / chunk_key).rename(chunks / commit)
        prior_overview = chunks / commit / "map-0.part"
        overview = json.loads(prior_overview.read_bytes())
        del overview["bundle_version"], overview["symbol_edge_kinds"]
        prior_bytes = split_document(overview)[0]
        prior_overview.write_bytes(prior_bytes)
        legacy = source_chunks.rename(source_chunks.with_name(commit))
        (legacy / "map-0.part").write_bytes(prior_bytes)
        legacy_manifest = {key: value for key, value in snapshot.items() if key != "bundle_version"}
        curate.write_json(manifest, legacy_manifest)
        other = (site / keep / "index.html").read_bytes()
        try:
            refresh(Path("/usr/bin/false"))
        except subprocess.CalledProcessError:
            pass
        else:
            raise AssertionError("expected a failed legacy refresh")
        assert stage() == 1
        assert page.read_bytes() == prior and (site / keep / "index.html").read_bytes() == other

        curate.write_json(workspace / "opt-outs.json", {opted_out: ids[opted_out]})
        assert stage() == 2
        for slug in (opted_out, private):
            assert not (site / slug).exists() and not curate.snapshot_path(workspace, slug).exists()
            assert slug not in (site / "index.html").read_text()
        assert page.read_bytes() == prior and prior_overview.read_bytes() == prior_bytes
        assert (site / keep / "index.html").read_bytes() == other
        assert curate.read_json(manifest) == legacy_manifest
        assert curate.read_json(workspace / "withdrawn-repository-ids.json") == {opted_out: 9, private: 10}
        assert stage() == 1
        assert prior_overview.read_bytes() == prior_bytes

        curate.write_json(ledger, {"2000-01-01": [7]})
        assert refresh(binary) == 0 and len(remote.requests) == 2
        assert stage() == 0 and chunk_key.encode() in page.read_bytes()
        assert not legacy.exists() and not prior_overview.exists()
        assert (site / keep / "index.html").read_bytes() == other
        assert all(not (site / slug).exists() for slug in (opted_out, private))

        # Keep a legacy snapshot staged while the other map is withdrawn.
        keep_manifest = curate.snapshot_path(workspace, keep)
        keep_snapshot = curate.read_json(keep_manifest)
        del keep_snapshot["bundle_version"]
        curate.write_json(keep_manifest, keep_snapshot)
        kept = site / keep
        kept_page = kept / "index.html"
        kept_page.write_bytes(other.replace(f"/chunks/{chunk_key}/".encode(), f"/chunks/{commit}/".encode()))
        kept_chunks = kept / "chunks"
        (kept_chunks / chunk_key).rename(kept_chunks / commit)
        (kept_chunks / commit / "map-0.part").write_bytes(prior_bytes)
        retained = {
            path: digest for path, digest in site_fingerprint(site).items()
            if path.is_relative_to(keep)
        }
        approvals = curate.read_json(allowlist)

        for boundary, quota_blocks_retry in (("before", True), ("after", True), ("before", False)):
            published = site_fingerprint(site)
            requests = len(remote.requests)
            curate.write_json(allowlist, {name: entry for name, entry in approvals.items() if name != SLUG})
            interrupt_publication(workspace, lambda: refresh(binary), boundary)
            assert not manifest.exists() and not source_chunks.exists()
            if boundary == "before":
                assert site_fingerprint(site) == published
            else:
                assert not page.parent.exists()
            post_interrupt = site_fingerprint(site)

            # The same-day reservation still applies when eligibility recovers.
            curate.write_json(allowlist, approvals)
            if quota_blocks_retry:
                try:
                    refresh(binary)
                except curate.Refused as error:
                    assert str(error) == "this repository already had a remap attempt today (UTC)"
                else:
                    raise AssertionError("expected the recovered refresh to hit quota")
                assert not manifest.exists() and len(remote.requests) == requests
            else:
                curate.write_json(ledger, {"2000-01-01": [7]})
                assert refresh(binary) == 0 and len(remote.requests) == requests + 1
                assert manifest.exists()
            excluded = site_fingerprint(site)
            assert set(curate.catalog_rows(site)) == {keep} and not page.parent.exists()
            assert all(excluded[path] == digest for path, digest in retained.items())
            if boundary == "after":
                assert excluded == post_interrupt
            assert not (workspace / ".site-candidate").exists()
            assert curate.read_json(workspace / "opt-outs.json") == {opted_out: ids[opted_out]}

            if quota_blocks_retry:
                curate.write_json(ledger, {"2000-01-01": [7]})
                assert refresh(binary) == 0 and len(remote.requests) == requests + 1
                assert manifest.exists() and site_fingerprint(site) == excluded
            assert stage() == 1 and page.exists()


def blocked_revoke(workspace, allowlist):
    # Exec so the revoker opens its own lock instead of inheriting the holder's.
    probe = """
from pathlib import Path
import sys
import curate
curate.ALLOWLIST = Path(sys.argv.pop(1))
try:
    with curate.locked_workspace(Path(sys.argv[-1])):
        raise AssertionError("workspace was not locked")
except BlockingIOError:
    print("busy", flush=True)
sys.exit(curate.main())
"""
    with ExitStack() as processes:
        with curate.locked_workspace(workspace):
            child = processes.enter_context(subprocess.Popen(
                [sys.executable, "-B", "-c", probe, str(allowlist), "revoke", SLUG,
                 "--workspace", str(workspace)],
                cwd=Path(__file__).resolve().parent, stdout=subprocess.PIPE, text=True,
            ))
            assert child.stdout.readline().strip() == "busy"
            assert not (workspace / "opt-outs.json").exists()
        assert child.wait(timeout=10) == 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mapper", required=True, type=Path)
    parser.add_argument("--libraries", required=True, type=Path)
    args = parser.parse_args()
    assert curate.load_allowlist() == {}
    with tempfile.TemporaryDirectory() as directory:
        check_refresh(Path(directory), args.mapper, args.libraries)
    print("Synthetic Git acquisition, strict offline refresh, staging and withdrawal passed")
