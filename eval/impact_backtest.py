#!/usr/bin/env python3
"""Compare diff-derived grep with Tolmap uses on two committed trees."""

import argparse
from collections import defaultdict
import hashlib
import json
from pathlib import Path
import re
import subprocess
import tempfile
import time


FILE_LIMIT = 9_500_000
# Member accesses, named keys/declarations and dashed selector fragments.
ATOM = re.compile(
    r"\.([A-Za-z_$][\w$-]*)|\b([A-Za-z_$][\w$-]*)\s*:"
    r"|\b(?:class|const|def|enum|function|interface|let|type|var)\s+([A-Za-z_$][\w$-]*)"
    r"|\b([A-Za-z_][\w]*(?:-[\w]+)+)\b"
)
QUOTED = re.compile(r"""(["'`])((?:[^\\]|\\.)*?)\1""")
HUNK = re.compile(r"^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@")
TEST_PATH = re.compile(
    r"(?:^|/)(?:__tests__|tests?|fixtures?|specs?|qa)(?:/|$)"
    r"|(?:^|/)(?:test_|spec_)|(?:[._](?:test|spec|fixture))\."
)


def git(repo, *args):
    return ["git", "-C", str(repo), "--no-pager", "--literal-pathspecs", *args]


def output(repo, *args):
    return subprocess.check_output(git(repo, *args)).decode("utf-8", "replace")


def atoms(line):
    words = {value for match in ATOM.finditer(line) for value in match.groups() if value}
    words.update(match[2] for match in QUOTED.finditer(line) if match[2].strip())
    return words


def changes(repo, base, head):
    paths = output(repo, "diff", "--name-only", "-z", "--no-renames", base, head)
    edits = {}
    removed, added = set(), set()
    for path in filter(None, paths.split("\0")):
        edit_path = git(
            repo, "diff", "--no-renames", "--no-ext-diff", "--no-textconv",
            "--no-color", "--unified=0", base, head, "--", path,
        )
        old, new = set(), set()
        old_rows, new_rows = set(), set()
        with subprocess.Popen(edit_path, stdout=subprocess.PIPE) as patch:
            old_line = new_line = None
            for raw in patch.stdout:
                if len(raw) > FILE_LIMIT:
                    raise SystemExit(f"Diff line exceeds byte limit: {path}")
                line = raw.decode("utf-8", "replace").rstrip("\n")
                if match := HUNK.match(line):
                    old_line, new_line = map(int, match.groups())
                elif old_line is not None and line.startswith("-"):
                    old.update(atoms(line[1:]))
                    old_rows.add(old_line)
                    old_line += 1
                elif new_line is not None and line.startswith("+"):
                    new.update(atoms(line[1:]))
                    new_rows.add(new_line)
                    new_line += 1
            if patch.wait():
                raise SystemExit(f"Cannot read diff for {path}")
        edits[path] = (old_rows, new_rows)
        removed.update(old - new)
        added.update(new - old)
    return edits, removed, added


def tree_files(repo, revision):
    rows = output(repo, "ls-tree", "-r", "-l", "-z", revision).split("\0")
    return {
        path: int(size)
        for entry in rows if entry
        for metadata, path in [entry.split("\t", 1)]
        for mode, kind, _, size in [metadata.split()]
        if kind == "blob" and mode != "120000"
    }


def grep_locations(tree, terms, paths, *, whole_word=False):
    locations = set()
    if not terms or not paths:
        return locations
    with tempfile.TemporaryFile(mode="w+", encoding="utf-8") as patterns:
        patterns.write("\n".join(sorted(terms)) + "\n")
        options = ["--word-regexp"] if whole_word else []
        command = ["rg", "--no-config", "--threads", "1", "--hidden",
                   "--no-ignore", "--json", "--fixed-strings", *options, "-f", "-"]
        # Keep the argument vector bounded for repositories with many small files.
        ordered_paths = sorted(paths)
        for start in range(0, len(ordered_paths), 128):
            patterns.seek(0)
            batch = ordered_paths[start:start + 128]
            with subprocess.Popen(command + ["--", *batch], stdin=patterns,
                                  stdout=subprocess.PIPE, cwd=tree) as search:
                for row in search.stdout:
                    event = json.loads(row)
                    if event["type"] == "match":
                        data = event["data"]
                        locations.add((data["path"]["text"], data["line_number"]))
                    elif event["type"] == "end" and event["data"]["binary_offset"] is not None:
                        path = event["data"]["path"]["text"]
                        locations = {location for location in locations if location[0] != path}
                if search.wait() not in (0, 1):
                    raise SystemExit(f"rg failed at {tree}")
    return locations


def graph_locations(tree, revision, graph_dir, files, edits, side):
    """Use definition intervals plus incoming uses. Locate spellings in the caller."""
    source = graph_dir / f"{revision}.json"
    if not source.is_file():
        return {"available": False}, set()
    if source.stat().st_size > FILE_LIMIT:
        raise SystemExit(f"Graph exceeds byte limit: {source}")
    wire = source.read_bytes()
    graph = json.loads(wire)
    nodes = {node["file"] for node in graph["nodes"]}
    if nodes - files.keys():
        raise SystemExit(f"Graph paths absent from claimed tree: {source}")
    touched = {
        (path, name)
        for path in edits
        for name, _, first, last in graph["symbols"].get(path, [])
        if any(first <= line <= last for line in edits[path][side])
    }
    uses = {(caller, owner, name) for caller, owner, name in graph["uses"]
            if (owner, name) in touched}
    incoming = {(caller, owner) for caller, owner, _ in graph["imports"]
                if owner in edits and edits[owner][side] and caller != owner}
    matches = set()
    for caller, owner, name in sorted(uses):
        if not 0 < files[caller] <= FILE_LIMIT:
            continue
        for path, line in grep_locations(tree, {name}, [caller], whole_word=True):
            matches.add((path, line, owner, name))
    return {
        "available": True,
        "sha256": hashlib.sha256(wire).hexdigest(),
        "sources": graph.get("sources") or [[graph["pkg"], graph["lang"]]],
        "nodes": len(nodes),
        "mapped_changed_paths": sorted(nodes & edits.keys()),
        "mapped_test_fixture_paths": sum(bool(TEST_PATH.search(path)) for path in nodes),
        "uses": len(graph["uses"]),
        "selected_uses": len(uses),
        "changed_symbols": len(touched),
        "incoming_import_pairs": sorted(incoming),
    }, matches


def group(locations):
    result = defaultdict(list)
    for path, line in sorted(locations):
        result[path].append(line)
    return result


def pinned_tree(root, revision):
    tree = root / f"tree-{revision}"
    if (output(tree, "rev-parse", "HEAD").strip() != revision
            or output(tree, "status", "--porcelain", "--untracked-files=no")):
        raise SystemExit(f"Expected clean tracked files at {revision}: {tree}")
    return tree


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("repo", type=Path)
    parser.add_argument("base")
    parser.add_argument("head")
    parser.add_argument("--graph-dir", type=Path, required=True)
    parser.add_argument("--worktree-dir", type=Path, required=True)
    args = parser.parse_args()
    repo = args.repo
    base, head = (output(repo, "rev-parse", f"{rev}^{{commit}}").strip()
                  for rev in (args.base, args.head))
    start = time.perf_counter()
    base_tree = pinned_tree(args.worktree_dir, base)
    head_tree = pinned_tree(args.worktree_dir, head)
    edits, old, new = changes(repo, base, head)
    files = tree_files(repo, head)
    paths = {path for path, size in files.items() if 0 < size <= FILE_LIMIT}
    tests = {path for path in paths if TEST_PATH.search(path)}
    after_diff = time.perf_counter()
    grep = grep_locations(head_tree, old | new, paths)
    after_grep = time.perf_counter()
    # AWB #312 is a manual instruction. This is its broad, mechanical proxy.
    stale = grep_locations(head_tree, old, tests)
    after_stale = time.perf_counter()
    graph_base, before = graph_locations(
        base_tree, base, args.graph_dir, tree_files(repo, base), edits, 0,
    )
    graph_head, after = graph_locations(head_tree, head, args.graph_dir, files, edits, 1)
    graph = {(path, line) for path, line, _, _ in after}
    after_graph = time.perf_counter()
    edited = {(path, line) for path, (_, changed) in edits.items() for line in changed}
    print(json.dumps({
        "base": base,
        "head": head,
        "head_tree": output(repo, "rev-parse", f"{head}^{{tree}}").strip(),
        "parents": output(repo, "show", "-s", "--format=%P", head).split(),
        "changed_files": sorted(edits),
        "seeds": {"old": len(old), "new": len(new), "union": len(old | new)},
        "grep_paths": len(paths),
        "test_fixture_paths": len(tests),
        "oversize_paths": sorted(path for path, size in files.items() if size > FILE_LIMIT),
        "seconds": {
            "diff_and_scope": round(after_diff - start, 4),
            "grep": round(after_grep - after_diff, 4),
            "awb_proxy": round(after_stale - after_grep, 4),
            "graph": round(after_graph - after_stale, 4),
        },
        "graph_base": graph_base,
        "graph_head": graph_head,
        "counts": {
            "grep": len(grep),
            "grep_unedited": len(grep - edited),
            "grep_tests": sum(path in tests for path, _ in grep),
            "awb_proxy": len(stale),
            "awb_proxy_unedited": len(stale - edited),
            "graph_head": len(graph),
            "graph_head_unedited": len(graph - edited),
            "graph_head_only": len(graph - grep),
            "graph_head_only_unedited": len(graph - grep - edited),
        },
        "grep_hits": group(grep),
        "awb_proxy_hits": group(stale),
        "graph_base_candidates": sorted(before),
        "graph_head_candidates": sorted(after),
        "graph_head_only": group(graph - grep),
    }, separators=(",", ":")))


if __name__ == "__main__":
    main()
