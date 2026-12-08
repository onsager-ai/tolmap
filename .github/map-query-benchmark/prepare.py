"""Reuse the reviewed offline acquisition and mapper. Materialize private runner fixtures."""
from functools import partial
import json
import os
from pathlib import Path
import sys
import tempfile

action, original, root, runner = sys.argv[1:]
original, root, runner = map(Path, (original, root, runner))
benchmark = Path(__file__).resolve().parent
os.umask(0o077)
os.chdir(original)
sys.path.insert(0, str(original / ".github/curated-release"))
import prepare

pins = root / "pins.json"
if action == "eligibility":
    prepare.eligibility(pins)
    sys.exit(0)
if action in ("public-maps", "public-packages"):
    sys.path.insert(0, str(benchmark))
    import public_packages
if action == "public-packages":
    public_packages.write(root, prepare)
    sys.exit(0)
if action not in ("maps", "public-maps"):
    raise SystemExit("unsupported fixture preparation action")

inventory = prepare.inventory
verified = json.loads(pins.read_text())
inputs = []
intake = {}
for name, (_, _, commit, _, _) in prepare.CASES.items():
    if action == "public-maps":
        prepare.inventory = partial(public_packages.checked_inventory, inventory, name, intake)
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
if action == "public-maps":
    (root / "intake.json").write_text(json.dumps(intake))
