"""Reuse the reviewed offline acquisition and mapper. Materialize private runner fixtures."""
import json
import os
from pathlib import Path
import sys
import tempfile

action, original, root, runner = sys.argv[1:]
original, root, runner = map(Path, (original, root, runner))
os.umask(0o077)
os.chdir(original)
sys.path.insert(0, str(original / ".github/curated-release"))
import prepare

prepare.CASES = {"t3code": prepare.CASES["t3code"]}

pins = root / "pins.json"
if action == "eligibility":
    prepare.eligibility(pins)
    sys.exit(0)
if action != "maps":
    raise SystemExit("unsupported fixture preparation action")

verified = json.loads(pins.read_text())
inputs = []
for name, (_, _, commit, _, _) in prepare.CASES.items():
    with tempfile.TemporaryDirectory(dir=root) as scratch:
        _, bundle, _ = prepare.prepare_snapshot(name, Path(scratch), runner, verified[name])
        output = root / "maps" / name
        symbols = output / "symbols"
        symbols.mkdir(parents=True)
        for component, parts in bundle.items():
            target = symbols / f"{component - 1}.json" if component else output / "map.json"
            prepare.mapper.require(sum(map(len, parts)) <= prepare.mapper.MAX_PAGE,
                                   "retained file exceeds per-file fixture bound")
            with target.open("wb") as stream:
                stream.writelines(parts)
    files, tests = prepare.MAPPED_COUNTS[name]
    inputs.append(dict(name=name, commit=commit, files=files, tests=tests))
(root / "inputs.json").write_text(json.dumps(inputs))
