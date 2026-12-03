"""Exercise the release limits and operations with synthetic maps."""

import io
import os
from pathlib import Path
import struct
import sys
import tempfile
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import prepare

import curate
from check_mapper import symbol_edge_documents
import mapper


def refuses(action, message):
    try:
        action()
    except mapper.Refused as error:
        assert message in str(error)
        return
    raise AssertionError("expected refusal")


def receive(bundle, **limits):
    with io.BytesIO() as stream:
        stream.write(mapper.MAGIC)
        for component, parts in bundle.items():
            for part in parts:
                stream.write(struct.pack(">II", component, len(part)))
                stream.write(part)
        stream.write(struct.pack(">II", mapper.END, 0))
        stream.seek(0)
        return mapper.receive_bundle(stream.read, **limits)


def pad(parts, size):
    data = b"".join(parts).ljust(size, b" ")
    return [data[offset:offset + mapper.PART_BYTES] for offset in range(0, len(data), mapper.PART_BYTES)]


def export_boundary():
    bundle = {key: mapper.split_document(doc) for key, doc in symbol_edge_documents().items()}
    limit = prepare.RELEASE_MAX_EXPORT
    assert limit == 64 * mapper.MIB and mapper.MAX_EXPORT == 32 * mapper.MIB
    assert mapper.MAX_SCRATCH == 32 * mapper.MIB and mapper.MAX_PAGE == 20 * mapper.MIB
    assert mapper.PART_BYTES == mapper.MIB and prepare.RECEIVER_DEADLINE == 300
    # Keep the actual total exactly at the ceiling with several sub-32 MiB
    # components. Exercise the framing and the validator independently.
    large = {
        **bundle, 0: pad(bundle[0], 16 * mapper.MIB), 1: pad(bundle[1], 24 * mapper.MIB),
        2: pad(bundle[2], limit - 40 * mapper.MIB - sum(map(len, bundle[3]))),
    }
    refuses(lambda: receive(large), "map export exceeds total byte limit")
    refuses(lambda: mapper.validate_bundle(large), "map export exceeds total byte limit")
    assert receive(large, max_export=limit) == large
    over = {**large, 3: [bundle[3][0] + b" "]}
    refuses(lambda: receive(over, max_export=limit), "map export exceeds total byte limit")
    refuses(lambda: mapper.validate_bundle(over, max_export=limit), "map export exceeds total byte limit")
    too_many_parts = {**bundle, 1: pad(bundle[1], 32 * mapper.MIB + 1)}
    refuses(lambda: receive(too_many_parts, max_export=limit), "too many parts in map component")
    refuses(lambda: mapper.validate_bundle(too_many_parts, max_export=limit), "invalid map component sizes")
    print("Curated frames and validation accept exactly 64 MiB, reject one byte more and keep the 32-part component limit.")
    return bundle, large


def check_operations(workspace, assets, bundle, large):
    approvals = prepare.release_approvals()
    retired, retained = approvals
    tree = "a" * 40
    date = "2026-01-01"
    for slug, approval in approvals.items():
        curate.save_snapshot(workspace, {
            "slug": slug, "repository_id": approval["id"], "commit": approval["commit"],
            "date": date, "tree": tree, "languages": approval["languages"],
        }, large if slug == retained else bundle)
    retained_snapshot = curate.read_json(curate.snapshot_path(workspace, retained))
    refuses(lambda: curate.load_chunks(workspace, retained_snapshot), "snapshot exceeds total export limit")
    for altered in ({"languages": ["go"]}, {"commit": "b" * 40}):
        pin = curate.Pin(approvals[retained]["commit"], tree, date, {})
        refuses(lambda: curate.verified_snapshot({**retained_snapshot, **altered},
                                                 approvals[retained], pin), "stored map approval differs")

    def eligibility(slug, repo_id, commit, api):
        assert approvals[slug]["id"] == repo_id and approvals[slug]["commit"] == commit
        api(slug)
        return tree, date

    def anonymous(_slug, *, token):
        assert token is None, "empty token should use anonymous eligibility"

    def operate(command, argument):
        with patch.dict(os.environ, {"CURATED_ELIGIBILITY_TOKEN": ""}):
            assert prepare.operate(command, workspace, argument) == 0

    with (patch.object(prepare, "check_eligibility", side_effect=eligibility),
          patch.object(curate, "api", side_effect=anonymous)):
        operate("stage", assets)
        site = workspace / "site"
        before = prepare.site_manifest(site / retained)
        old_inode = site.stat().st_ino
        retired_snapshot = curate.snapshot_path(workspace, retired)
        retired_snapshot.write_bytes(b"broken")
        operate("revoke", retired)
        assert site.stat().st_ino != old_inode
        assert not retired_snapshot.exists() and not (site / retired).exists()
        assert curate.read_ids(workspace / "opt-outs.json") == {retired: approvals[retired]["id"]}
        assert prepare.site_manifest(site / retained) == before
        operate("stage", assets)
        assert curate.catalog_rows(site).keys() == {retained}
        assert prepare.site_manifest(site / retained) == before
    print("Release operations withdraw a corrupt target and retain and regenerate a 64 MiB map with an empty token.")


if __name__ == "__main__":
    bundle, large = export_boundary()
    with tempfile.TemporaryDirectory() as scratch:
        check_operations(Path(scratch), Path(sys.argv[1]), bundle, large)
