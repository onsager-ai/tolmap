# DeepWiki and Tolmap v1 evidence

GitHub public repository metadata observed December 3 UTC, December 4 in China. The three named harnesses use the recorded CI pins. The other pins were default-branch heads at the time of measurement. All listed repositories were public and unarchived. No root `.tolmap-opt-out` appeared at the counted pins or at the observed default heads. Licenses are GitHub's SPDX values with the two ripgrep license files and the three older pinned harness licenses checked at source. Check license obligations and present-day repository identity, visibility, source limits and owner preferences before adding any allowlist entry. “Unconfirmed” means the public wiki page could not be retrieved using read-only lookups. [Git trees API][trees] · [ripgrep license files][ripgrep]

| Repository at counted pin | GitHub ID | License | Intake files / bytes | DeepWiki date and pin |
| --- | ---: | --- | ---: | --- |
| [onsager-ai/tolmap](https://github.com/onsager-ai/tolmap/commit/1a83dff5500469b3186cdc35d312917927db9df3) | 1376176983 | MIT | 470 / 4,676,080 | Unconfirmed |
| [Aider-AI/aider](https://github.com/Aider-AI/aider/commit/5dc9490bb35f9729ef2c95d00a19ccd30c26339c) | 638629097 | Apache-2.0 | 151 / 1,338,435 | [2026-05-23 / 5dc949](https://deepwiki.com/Aider-AI/aider) |
| [BurntSushi/ripgrep](https://github.com/BurntSushi/ripgrep/commit/3e85c6c148fdce38a99ceeb9d2780dc7b03b4a4f) | 53631945 | MIT OR Unlicense | 105 / 1,989,897 | [2026-07-09 / f2f3d0](https://deepwiki.com/BurntSushi/ripgrep) |
| [yetone/magpie](https://github.com/yetone/magpie/commit/7c6d09f5c39baec0f49bf0eb518afc6824315456) | 1383809012 | MIT | 8,173 / 62,903,270 | [2026-11-18 / 69233d](https://deepwiki.com/yetone/magpie) |
| [pingdotgg/t3code](https://github.com/pingdotgg/t3code/commit/4b8199987cb63f82912b8f3dbe9de6a96cdb057b) | 1153130349 | MIT | 28,959 / 236,151,694 | [2026-11-24 / 3b3b66](https://deepwiki.com/pingdotgg/t3code) |
| [onsager-ai/duhem](https://github.com/onsager-ai/duhem/commit/ac6729c6ca979063d44f86e7748405bf8681dcc1) | 1232026590 | Apache-2.0 | 418 / 4,287,056 | Unconfirmed |
| [onsager-ai/semon](https://github.com/onsager-ai/semon/commit/dabe44d4456480b2bbb8f683d2d694735060d630) | 1390033295 | Apache-2.0 | 402 / 11,692,116 | Unconfirmed |
| [onsager-ai/ostrom](https://github.com/onsager-ai/ostrom/commit/1f23548b87b7a3500491fca37c0ab3c48b48153a) | 1313461810 | MIT | 209 / 3,110,048 | Unconfirmed |
| [onsager-ai/agent-workbench](https://github.com/onsager-ai/agent-workbench/commit/6a95942fb7e1840bcd1e16817789a133b5655a25) | 1429205423 | MIT | 7 / 15,788 | Unconfirmed |
| [ast-grep/ast-grep](https://github.com/ast-grep/ast-grep/commit/6af5cdc473fa838039a23a4b43819eaa9a610074) | 509566212 | MIT | 184 / 1,404,426 | [2026-09-06 / fc2b15](https://deepwiki.com/ast-grep/ast-grep) |
| [j178/prek](https://github.com/j178/prek/commit/4bd4560b9babfe9767c99153f18733cc2073b910) | 868811259 | MIT | 250 / 3,097,723 | [2026-09-15 / 3ed3a8](https://deepwiki.com/j178/prek) |
| [stablyai/orca](https://github.com/stablyai/orca/commit/5c10df158dcaec633db63dac91eca93439369bca) | 1183888342 | MIT | 36,716 / 170,603,146 | [2026-11-24 / d55ba3](https://deepwiki.com/stablyai/orca) |
| [openai/openai-agents-python](https://github.com/openai/openai-agents-python/commit/2c98a7a756b555cda601c986c1f00905b140f053) | 946380199 | MIT | 1,040 / 18,334,418 | [2026-10-20 / 64cd5d](https://deepwiki.com/openai/openai-agents-python) |
| [pydantic/pydantic-ai](https://github.com/pydantic/pydantic-ai/commit/aca91ff2c1d4e9cb87acbcb84810c7de396186e3) | 818331198 | MIT | 3,053 / 68,738,633 | [2026-12-03 / 111537](https://deepwiki.com/pydantic/pydantic-ai) |
| [openai/codex](https://github.com/openai/codex/commit/0fce23f169002c1a4c81b8b5ee21aba831f8e523) | 965415649 | Apache-2.0 | 7,357 / 95,524,222 | [2026-11-24 / f64f00](https://deepwiki.com/openai/codex) |
| [anomalyco/opencode](https://github.com/anomalyco/opencode/commit/f7e9630ba7896c811dad0d20b3e080c8afcb94f8) | 975734319 | MIT | 9,013 / 81,291,872 | [2026-11-29 / e1d864](https://deepwiki.com/anomalyco/opencode) |

## Reproduce the counts

For each link above, resolve the full commit to its tree and enumerate tree metadata. Count regular blobs (Git modes `100644` and `100755`), including each tracked path to a shared blob. Exclude symlink blobs, submodule pointers and directories. Supported source is a regular blob ending in `.py`, `.go`, `.ts`, `.tsx` or `.rs`, case sensitive. Intake includes those paths plus `go.mod` and `tsconfig*.json`, measured before filters. The second source count applies the measured tests-included staging predicates, which exclude root `.repos/`, parent directories named `.git`, `setup.py` and basenames containing `.config.`. Tests stay in the source count. Parsed and mapped totals can be lower because of declarations, parser omissions, generated-file handling and other extractor rules. Source outside the listed languages is outside this map scope.

Take the recursive response only if GitHub reports `truncated: false`. Otherwise enumerate the direct tree and repeat the same check independently for each subtree. Any truncated direct tree makes the result incomplete. The metadata collector bounded each response below 9 MB and fetched no clones or content for counts. Cross-checks against the CI tree walk matched Magpie, T3 Code and Orca. T3 Code's 34,090 leaf entries include 18 symlinks and two submodule pointers, yielding 34,070 regular files. [Git trees API][trees] · [Measured staging predicates][mapper] · [Measured CI][ci] · [Earlier Orca CI][orca-prior]

This compact reproduction emits the five count inputs in table order of dependency (regular, supported, staged, intake files, intake bytes). Run with an authenticated GitHub CLI for request headroom. Repository and full commit are the two arguments.

```bash
python3 - OWNER/REPO FULL_COMMIT <<'PY'
import json
import subprocess
import sys
from pathlib import PurePosixPath

repo, pin = sys.argv[1:]

def api(path):
    with subprocess.Popen(["gh", "api", f"repos/{repo}{path}"],
                          stdout=subprocess.PIPE) as request:
        data = request.stdout.read(9_000_001)
        if len(data) > 9_000_000:
            request.kill()
            return None
        if request.wait():
            raise RuntimeError(f"GitHub request failed for {path}")
        return json.loads(data)

def entries(tree, prefix=""):
    direct = f"/git/trees/{tree}"
    result = api(direct + "?recursive=1")
    if result and result["truncated"] is False:
        for row in result["tree"]:
            if row["type"] != "tree":
                yield prefix + row["path"], row
        return
    result = api(direct)
    if result is None or result["truncated"] is not False:
        raise RuntimeError(f"incomplete direct tree {tree}")
    for row in result["tree"]:
        path = prefix + row["path"]
        if row["type"] == "tree":
            yield from entries(row["sha"], path + "/")
        else:
            yield path, row

tree = api(f"/commits/{pin}")["commit"]["tree"]["sha"]
regular = supported = staged = intake = intake_bytes = 0
for path, row in entries(tree):
    if row["mode"] not in ("100644", "100755"):
        continue
    regular += 1
    parts = PurePosixPath(path).parts
    name = parts[-1]
    code = PurePosixPath(name).suffix in (".py", ".go", ".ts", ".tsx", ".rs")
    supported += code
    if code or name == "go.mod" or (name.startswith("tsconfig") and name.endswith(".json")):
        intake += 1
        intake_bytes += row["size"]
    if code and parts[0] != ".repos" and ".git" not in parts[:-1]:
        staged += name != "setup.py" and ".config." not in name
print(regular, supported, staged, intake, intake_bytes)
PY
```

## Export size and cold timing

| Reference case | Staged source | Mapped files (tests) | Raw payload bytes | Cold acquisition to preview |
| --- | ---: | ---: | ---: | ---: |
| Magpie | 8,170 | 8,141 (5,742) | 21,585,793 | 103.276 s |
| T3 Code | 8,137 | 7,899 (2,525) | 32,729,099 | 76.294 s |
| Orca, previous test policy | 36,652 | 33,297 (unverified test count) | ≥33,554,433, refused | 127.52 s to refusal |

The successful cases ran once on one CPU with a 2 GiB memory limit and zero swap under standard public Ubuntu 24.04 Actions. Compare raw overview and district payloads against 67,108,864 bytes. HTML, assets, HTTP compression and wire framing have separate sizes. The 300 s receiver timer is inside the cold measurement. Cold acquisition-to-preview excludes checkout of Tolmap, toolchain setup, compilation, eligibility preflight, browser and cleanup. The full job and guard durations come from separate Actions job timestamps. The CI log labels the values `export_payload_bytes`, `cold_refresh_to_preview_s`, and `aggregate wall_s_resolution_1s`. [Workflow at c415677][workflow] · [Measured CI][ci] · [Earlier Orca CI][orca-prior]

For unmeasured rows use staged source count `N` as a working upper bound on mapped files. The successful pins retained roughly 97–100% of staged paths. For a planning scenario, multiply `N` by 2,500–4,200 raw bytes per staged file and divide by 1,048,576 for MiB. Estimate cold seconds as `5 + 0.008 × N` to `20 + 0.014 × N`. The observed exports were about 2,642 and 4,022 bytes per staged file. The observed cold times were about 12.6 and 9.4 milliseconds per staged file, including fixed overhead. The time band includes a small acquisition and preview allowance. These are low-confidence planning ranges based on two single runs. Edge and symbol density, language mix, generated bindings, large blobs and fetch and layout time can move the result outside the bands. Six inputs in Agent Workbench also make its pilot value uncertain. Direct extrapolation to Orca yields roughly 87–147 MiB and 298–534 s, beyond the scale of either reference case. The prior cutoff only provides a measured lower bound. The separate tests-included Orca result is pending.

[trees]: https://docs.github.com/en/rest/git/trees#get-a-tree
[ripgrep]: https://github.com/BurntSushi/ripgrep/blob/3e85c6c148fdce38a99ceeb9d2780dc7b03b4a4f/COPYING
[mapper]: https://github.com/onsager-ai/tolmap/blob/c4156772b374dcfe9abf3a90f16bf773a7c96204/scripts/curated-maps/mapper.py
[workflow]: https://github.com/onsager-ai/tolmap/blob/c4156772b374dcfe9abf3a90f16bf773a7c96204/.github/workflows/public-map-measurement.yml
[ci]: https://github.com/onsager-ai/tolmap/actions/runs/47214149033
[orca-prior]: https://github.com/onsager-ai/tolmap/actions/runs/47191906189/job/144559393661
