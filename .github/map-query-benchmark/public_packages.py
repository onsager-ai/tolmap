"""Archive the two previously reviewed public exports, byte for byte."""

import hashlib
import json
import os
import re
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


# The framed export digests and intake counts are from public CI run 47221839939.
# The digest covers the component IDs, chunk lengths and every JSON byte.
RECEIPTS = {
    "magpie": (8173, 21585793, "08a903707a373bd36722f2b84a4abd7f0ef0e7990fb8815fa9b40918eb0278f5"),
    "t3code": (28959, 32729099, "1cd925731924ec74a67853db706888d052061888f23d33f5c41dc531ee19dca4"),
}
MAX_ELIGIBLE_ENTRIES = 30_000
MAP_FIELDS = frozenset("""
    bundle_version symbol_edge_kinds test_files repo excluded_tests q names districts
    F N C E L S U roads lang coverage P footprint_centroids file_neighbourhoods
    neighbourhoods D
""".split())
SYMBOL_FIELDS = frozenset("""
    bundle_version incoming district files symbol_indices symbols edges kinds
    module_code_lines symbol_rings module_rings header_rings
""".split())


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def checked_inventory(inventory, name, intake, repo, tree, max_files, max_bytes):
    files = inventory(repo, tree, min(max_files, MAX_ELIGIBLE_ENTRIES), max_bytes)
    require(len(files) == RECEIPTS[name][0], f"{name}: eligible intake count changed")
    intake[name] = len(files)
    return files


def read_piece(path, limit):
    require(path.is_file() and not path.is_symlink(), "expected a regular map JSON file")
    with path.open("rb") as stream:
        data = stream.read(limit + 1)
    require(0 < len(data) <= limit, "map JSON size is outside the reviewed bound")
    return data


def archive(path, source, name, files, tests, mapper):
    map_data = read_piece(source / "map.json", mapper.MAX_PAGE)
    doc = json.loads(map_data)
    require(doc.keys() <= MAP_FIELDS and doc["repo"] == "map"
            and "references" not in doc["coverage"], f"{name}: unexpected map fields")
    require(len(doc["F"]) == files and len(doc["test_files"]) == tests,
            f"{name}: mapped file or test count changed")
    districts = doc["districts"]
    require(districts and all(re.fullmatch(r"0|[1-9][0-9]{0,9}", key) for key in districts),
            f"{name}: invalid district IDs")
    district_ids = sorted(map(int, districts))
    symbol_members = [f"symbols/{district}.json" for district in district_ids]
    members = ["map.json", *symbol_members]
    symbols = source / "symbols"
    require(not symbols.is_symlink() and {file.name for file in symbols.iterdir()}
            == {f"{district}.json" for district in district_ids},
            f"{name}: unexpected district symbol files")

    with ZipFile(path, "x") as package:
        package.writestr(ZipInfo(members[0]), map_data, ZIP_DEFLATED)
        for district, member in zip(district_ids, symbol_members, strict=True):
            data = read_piece(source / member, mapper.MAX_PAGE)
            symbols_doc = json.loads(data)
            require(symbols_doc.keys() <= SYMBOL_FIELDS and symbols_doc["district"] == district,
                    f"{name}: unexpected district symbol fields or ID")
            package.writestr(ZipInfo(member), data, ZIP_DEFLATED)

    # Audit the actual archive, including the order and contents of every member.
    # A new field, changed value or non-public content cannot match the public receipt.
    _, expected_bytes, expected_digest = RECEIPTS[name]
    payload_bytes = 0
    digest = hashlib.sha256()
    components = [0, *(district + 1 for district in district_ids)]
    with ZipFile(path) as package:
        require(package.namelist() == members, f"{name}: archive member list changed")
        for component, entry in zip(components, package.infolist(), strict=True):
            payload_bytes += entry.file_size
            require(0 < entry.file_size <= mapper.MAX_PAGE and payload_bytes <= expected_bytes,
                    f"{name}: archive payload exceeds the reviewed receipt")
            with package.open(entry) as stream:
                while chunk := stream.read(mapper.PART_BYTES):
                    digest.update(component.to_bytes(4, "big"))
                    digest.update(len(chunk).to_bytes(4, "big"))
                    digest.update(chunk)
    require((payload_bytes, digest.hexdigest()) == (expected_bytes, expected_digest),
            f"{name}: archive payload differs from the reviewed public receipt")
    with path.open("rb") as stream:
        return {
            "filename": path.name,
            "bytes": path.stat().st_size,
            "sha256": hashlib.file_digest(stream, "sha256").hexdigest(),
            "exportBytes": payload_bytes,
            "exportSha256": expected_digest,
        }


def write(root, curator):
    require(curator.CASES.keys() == RECEIPTS.keys(), "expected exactly two approved cases")
    pins = json.loads((root / "pins.json").read_text())
    inputs = json.loads((root / "inputs.json").read_text())
    intake = json.loads((root / "intake.json").read_text())
    require(pins.keys() == intake.keys() == RECEIPTS.keys(), "expected exactly two approved pins")
    mapper = curator.mapper
    manifest = {
        "version": 1,
        "workflow": {
            "repository": "onsager-ai/tolmap",
            "runId": int(os.environ["GITHUB_RUN_ID"]),
            "runAttempt": int(os.environ["GITHUB_RUN_ATTEMPT"]),
            "headSha": mapper.sha(os.environ["PACKAGE_HEAD_SHA"]),
            "workflowSha": mapper.sha(os.environ["GITHUB_WORKFLOW_SHA"]),
        },
        "mapperSha": mapper.sha(os.environ["PACKAGE_MAPPER_SHA"]),
        "fixtureWriterSha": "bfa3fa696289b5b9ee53f0dab38bbeb6603251b4",
        "packages": [],
    }
    upload = root / "upload"
    upload.mkdir()
    expected_inputs = []
    for name, (slug, repository, commit, _, _) in curator.CASES.items():
        files, tests = curator.MAPPED_COUNTS[name]
        row = {"name": name, "commit": commit, "files": files, "tests": tests}
        expected_inputs.append(row)
        require(pins[name]["commit"] == commit and intake[name] == RECEIPTS[name][0],
                f"{name}: source pin or eligible intake changed")
        attestation = archive(upload / f"{name}.zip", root / "maps" / name, name, files, tests, mapper)
        manifest["packages"].append(row | attestation | {
            "slug": slug,
            "repositoryId": repository,
            "tree": mapper.sha(pins[name]["tree"]),
            "eligibleEntries": intake[name],
        })
    require(inputs == expected_inputs, "measured input metadata differs from approved counts")

    data = json.dumps(manifest, indent=2, sort_keys=True).encode() + b"\n"
    (upload / "provenance.json").write_bytes(data)
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as summary:
        summary.write("## Audited public map packages\n\n```json\n")
        summary.write(data.decode())
        summary.write("```\n\n")
        summary.write(f"Provenance manifest SHA-256 `{hashlib.sha256(data).hexdigest()}`\n")
