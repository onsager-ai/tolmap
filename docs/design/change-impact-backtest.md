# Back-testing change impact before push

Six historical heads across three PRs provide eight primary failure sites. The
experiment asks whether a read-only diff scan points to the repair site and
whether an actual Tolmap reference graph adds a useful line. CI logs, the
following commits, and npm registry state served only as evaluation evidence.
The scanner received two commits, their tracked source, and their graph dumps.
No historical repository scripts, builds, tests, or typecheckers ran locally or
on the measurement host.

## Revisions and CI evidence

`O` denotes `onsager-ai/ostrom` and `A` denotes
`onsager-ai/agent-workbench`. Each linked PR job checked out GitHub's synthetic
merge. Its logged checkout and GitHub commit metadata agree with the listed
parents, and its tree matches the corresponding exact head tree. For the manual
release workflow, GitHub reports the head directly. The corpus includes the
first-parent and cumulative PR diffs when they differ.

| PR | Failed head | First parent | PR base | CI checkout and failure | Repair evidence |
| --- | --- | --- | --- | --- | --- | --- |
| O #930 | `77e04a3a819e16d616b257625ff7edb50d5dcb09` | `1f23548b87b7a3500491fca37c0ab3c48b48153a` | same | `918aaffb55dad1edd1178c154b6aad7a434d9237`, [typecheck](https://github.com/onsager-ai/ostrom/actions/runs/47227260864/job/144684738714), TS2739 on a fixture | [021fade7](https://github.com/onsager-ai/ostrom/commit/021fade75f5650b197b7124106384608448c0c0e) supplies three fields |
| O #930 | `021fade75f5650b197b7124106384608448c0c0e` | `77e04a3a819e16d616b257625ff7edb50d5dcb09` | `1f23548b87b7a3500491fca37c0ab3c48b48153a` | `be8fcb84f60484de7563fb5c2df0a38120e7a9bb`, [npm test](https://github.com/onsager-ai/ostrom/actions/runs/47228391070/job/144688643198), three dashboard assertions | [5f9139ca](https://github.com/onsager-ai/ostrom/commit/5f9139ca5d839e0006a2ec9d5d5a623cb9c525f3) updates all three tests |
| O #930 | `5f9139ca5d839e0006a2ec9d5d5a623cb9c525f3` | `021fade75f5650b197b7124106384608448c0c0e` | `1f23548b87b7a3500491fca37c0ab3c48b48153a` | `2704924a23bc56aff5b0ae4a1b3703b9ea564bec`, [typecheck](https://github.com/onsager-ai/ostrom/actions/runs/47229471261/job/144692424881), TS2345 after asserting a value is undefined | [979524ad](https://github.com/onsager-ai/ostrom/commit/979524ad4d7fdbde61dffa29716de228e150c2e3) checks the live DOM after polling, [green CI](https://github.com/onsager-ai/ostrom/actions/runs/47230179829) |
| A #298 | `4ac9580e777ade82273bec6f2c00524dfce4bf92` | `ec660f30f3e03e106629de986099290d3dba097a` | `8bda5d8d9646364ee2508cab0b234c763c3a62c7` | `021f1340de644282c0ab2bf59fc4b73b543c460f`, [retained tests](https://github.com/onsager-ai/agent-workbench/actions/runs/47144223566/job/144387685539), expected denial was absent | [c457d2fc](https://github.com/onsager-ai/agent-workbench/commit/c457d2fc2e58ca7ff418781bbe75736ed6ef93c4) drops the new guard and its tests in favor of documentation, [green CI](https://github.com/onsager-ai/agent-workbench/actions/runs/47145233813) |
| A #309 | `85a6ba4b411fe24f4832ed591ecdf1e3ba98d39c` | `505081bf56eb8252b2c66f35cf3c350b21d459d0` | same | `5fa91591f4988d92a854e3c9052a10a7572a26eb`, [retained tests](https://github.com/onsager-ai/agent-workbench/actions/runs/47154479237/job/144424611917), top-level allowlist rejects new `.duhem` directory | [d00a89f2](https://github.com/onsager-ai/agent-workbench/commit/d00a89f2e6e4187027a1dde856bf42d5c57a1c38) moves config under `.github`, [green CI](https://github.com/onsager-ai/agent-workbench/actions/runs/47156372757) |
| A #309 | `d00a89f2e6e4187027a1dde856bf42d5c57a1c38` | `85a6ba4b411fe24f4832ed591ecdf1e3ba98d39c` | `505081bf56eb8252b2c66f35cf3c350b21d459d0` | head, [Release dry run](https://github.com/onsager-ai/agent-workbench/actions/runs/47156393900/attempts/2), npm rejects an already published version | [84e7e8cc](https://github.com/onsager-ai/agent-workbench/commit/84e7e8cc64f7e3499c4abba2a6a9b55fc2e8af66) makes the dry run offline, [green Release run](https://github.com/onsager-ai/agent-workbench/actions/runs/47163599338) |

AWB #298's earlier [40f49741 PR run](https://github.com/onsager-ai/agent-workbench/actions/runs/47140259448)
and [ec660f30 push run](https://github.com/onsager-ai/agent-workbench/actions/runs/47142414488)
show failure at run level with successful or cancelled jobs. The PR check on
`ec660f30` [passed](https://github.com/onsager-ai/agent-workbench/actions/runs/47142430706).
The logs do not establish a failing assertion for those two runs. The
`4ac9580e` push [also failed the retained tests](https://github.com/onsager-ai/agent-workbench/actions/runs/47144212371).
AWB #309's `85a6ba4b` push [also failed the retained tests](https://github.com/onsager-ai/agent-workbench/actions/runs/47154459229).
Owner-decision workflow startup failures have no test execution evidence.

Ostrom's independent PWA runs show one error for each of the six base Home
browser configurations. The changed candidate and base were both exercised
with the candidate audit's Home selector for the new layout. The candidate Home
audit at `021fade7` reports zero findings and zero errors at the six sizes and
themes. These browser outcomes have a different oracle from the three unit
assertions. They are outside the eight-site total. The selector change is
visible at `scripts/pwa-gate-audit.mjs:10` and
`qa/ostrom-pwa.vd.yml:17`. [77e04a3a PWA](https://github.com/onsager-ai/ostrom/actions/runs/47227261074/job/144684739115)
· [021fade7 PWA](https://github.com/onsager-ai/ostrom/actions/runs/47228391080/job/144688642808)
· [5f9139ca PWA](https://github.com/onsager-ai/ostrom/actions/runs/47229470980/job/144692424120)

## Line evidence

A broad grep seed comes from an edited line and appears on only one side of
that file's diff. The lexical patterns pick up member accesses, named keys
and declarations, dashed words and quoted strings. Broad grep searches both
old and new seeds as fixed substrings across the head. The old-terms proxy
searches old seeds only in paths resembling tests, specs, QA or fixtures.

A hit is actionable here when the matched expression gives a reviewer a
specific contract or stale expectation to inspect. Common substrings and
matches on lines just added by the patch establish reachability. The eight
sites below come from CI and the repairs. The remaining matches were counted
without estimating precision for the whole output.

| Head and failure | Exact head locations and judgment |
| --- | --- |
| `77e04a3a` missing spend fields | Broad grep and the old-terms proxy reached `src/platform/store.test.ts:1902–1904`. The call to `upsertSpendRollup` nominates the new fixture for review. Hits on present keys such as `scopeKind` and `observedAt` are incidental. The unchanged type at `src/platform/types.ts:568` requires `coverage`, `snapshotId`, and `asOf` at `:578–580`. The graph and both grep modes missed their absence. The unrelated invalid-input cases at `src/platform/store.test.ts:568` also matched. |
| `021fade7` empty decision card | The first-parent run missed the dashboard test. Cumulative grep and the proxy reached `src/platform/dashboard.test.ts:2606–2609` and `:2652` via generic tokens such as `attention` and `digest`. The selector and text still served other states. The graph gave no line in this test. |
| `021fade7` offline Home label | The first-parent run missed it. Cumulative grep and the proxy reached the stale expectation `src/platform/dashboard.test.ts:3417` via `Ship the platform`. The CI assertion at `:3428` matched generic terms only. The identical literal at `:2302` is deliberately checked for absence on Home. The graph gave no line in this test. |
| `021fade7` freshness counts and state | Cumulative broad grep reached `src/platform/dashboard.test.ts:3925` via the exact newly added label and `:3926` via `dot st-waiting`. The proxy reached both through broader substrings. These lines point to the stale assertions. The scan cannot deduce blocker attribution. The first-parent run and graph missed the test. |
| `5f9139ca` narrowed variable used after polling | Cumulative grep and the proxy reached `src/platform/dashboard.test.ts:2651` through incidental terms such as `attention`. First-parent broad grep matched only `a` there. The first-parent proxy and graph gave no line. Focused grep for the removed expected text found `:2651` and `:2792`. The latter is a separate assertion the repair kept. The compiler diagnosed the narrowing at `:2651` after the new undefined assertion at `:2607`. |
| `4ac9580e` outbound hook assertion | Both broad grep comparisons reached `tests/policy-hook.test.mjs:3309` because the patch adds the literal test description there. The cumulative proxy also hit it, while the first-parent proxy missed. The hits provide no evidence that actual and expected diverge. Nearby `:3310` matched with no failure reported there. The graph covers neither the test nor the hook. |
| `85a6ba4b` package layout | Broad grep reached the new config reference at `.github/workflows/ci.yml:56` and the unchanged list and directory read at `tests/layout.test.mjs:63–64` through generic terms such as `package.json` and `name`. The proxy reached `:63` only. Both missed the assertion at `:65`. The test rejects the new path through directory enumeration and contains no `.duhem` reference. The graph covers neither file. |
| `d00a89f2` npm dry run | Broad grep marked `.github/workflows/release.yml:102` in both comparisons through common workflow fragments and `package.json:3` through `version` in the cumulative diff. These are incidental to the registry condition. The proxy and graph gave no dry-run line. Registry state is outside the detector inputs. |

The graph added two locations across ten comparisons, both on the first-parent
diff for `021fade7`. `src/platform/store.ts:25` is the import and `:2849` is the
call to `analyticsSpendDigest`. The function changed at
`src/platform/spend-digest-cost.ts:248` while its name at `:205` stayed stable.
That is caller context for the timestamp change, incidental to the three
dashboard failures. The cumulative graph repeatedly selected
`src/platform/cli.ts:17` and `:1034` via `dispatchPlatformRequest`. Both were
already grep hits and neither points to a repair. The graph contributed
**zero actionable failure sites out of eight**.

At the eight CI or repair anchors in the cumulative comparisons, broad grep
reached seven lines and the proxy six. This is an upper bound on useful
recall because it includes incidental matches. The layout assertion was
absent from both outputs. Broad grep also reached the QA selector
`qa/ostrom-pwa.vd.yml:17` through `.home-lanes`, and reached `:25` through
generic tokens even though that expectation remained on the Lanes page.

AWB [#312 at its wording commit](https://github.com/onsager-ai/agent-workbench/commit/5a59c3e31ae1a65e448c324c4c042bc932460a18)
asks workers to grep removed or renamed UI text, selectors, API fields or
types in tests and fixtures. It provides a human checklist. The automated
proxy uses the broad grep seed extractor but keeps only old-side terms and
test or fixture paths.

A focused review of the removed Home terms searched for `Pulse`, `pulse-row`,
`pulse-goal`, `Release Engineering`, `No active lanes.`, and
`Ship the platform`. Fixed-string grep under `**/*.test.*` and `qa/**` returned
19, 19, and 18 lines on the three Ostrom heads. On `021fade7` it found the
stale offline expectation at `:3417` alongside the intentional absence
assertion at `:2302`. The removed expected text on the immediate `5f9139ca`
diff yielded the two locations above. The AWB incidents concern a behavior
assertion, a directory addition and a registry-dependent dry run. No removed
or renamed term from those edits identifies the failure. The old `.duhem`
path on the `d00a89f2` diff also yields zero hits under its `tests/`.
These examples illustrate the checklist retrospectively with seeds from the
diffs. The detector and measured proxy never consume the selected terms.

## Runtime and coverage

The [run matrix](../../eval/impact_backtest_results.tsv) records all ten input
pairs, exact head trees, graph digests, candidate line counts, scope, median
warm timings and a SHA-256 of the non-timing report. All 30 runs agreed within each pair after
dropping timings. Across six cumulative runs, broad grep emitted 225,561 line
hits and the proxy emitted 62,044. The graph yielded 66 head candidates, all
of which broad grep already returned. Across all ten comparisons, the totals
were 321,546, 68,134 and 68, with two incremental graph lines. These are sums
per diff and can include a source line again at a successive head.

| Repository | Cold worktree per SHA | Cold extraction per SHA | Warm diff and scope | Warm broad grep | Warm old-terms grep | Warm graph and line lookup |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Ostrom | 0.08–0.12 s | 1.35–1.70 s | 0.055–0.250 s | 0.089–2.642 s | 0.011–0.348 s | 0.038–0.092 s |
| AWB | 0.05–0.12 s | 0.05–0.07 s | 0.051–0.118 s | 0.251–1.351 s | 0.017–0.153 s | 0.008–0.014 s |

Cold uses a fresh detached worktree and new extraction without Tolmap's
extraction cache. It excludes the one-time public source fetch (1.16 s Ostrom,
1.00 s AWB) and binary download (0.26 s). Warm values are ranges of three-run
medians with existing worktrees and graphs. They include process startup for
the stage. The shared host ran one low-priority job at a time, single-threaded
and paced between snapshots and comparison batches. A transient CPU-quota
scope request was rejected by automatic approval review. No enforced CPU
quota was measured. Treat the timings as indicative.

Ostrom indexed 122 files with 1,072 resolved uses on each head. Six mapped
paths match the broad test/fixture path heuristic, which includes support code.
The failing `*.test.ts` files, HTML dashboard and QA YAML are outside the graph.
AWB fell below Tolmap's automatic source floor. Explicit TypeScript scope at
`.` indexed five files and eleven uses, with no changed or test/fixture paths
mapped. Its `.mjs` policy hook and tests, YAML workflows and specs have grep
evidence only.

Tolmap's `uses` entries name source file, definition file and symbol. They
omit the original reference line. The prototype associates edited lines with
overlapping definition intervals and finds whole-word spellings of the symbol
in the resolved source file. A candidate can be an import, comment or shadowed
name. Import edges without symbols stay at file granularity. Graph coverage is
a lower bound. Aliases, dynamic references and omitted definitions can evade
it. Grep locates physical lines, with lexical collisions, escaped strings,
generated names and absent keys limiting what it can infer.

## Decision

Keep the AWB manual pre-push grep for concrete removed or renamed names and
retain existing typecheck, test and release jobs. Two Ostrom heads demonstrate
independent type errors, one due to absent required fields and one due to
control-flow narrowing. Test and release execution supply the behavior and
registry evidence for the other heads.

The graph adds focused caller context within supported TypeScript, with zero
incremental failure sites here. Broad automatic grep adds too many incidental
lines for routine pre-push output. The evidence supports keeping the prototype
offline. A new Tolmap pre-push checker or fast CI workflow would add no demonstrated
failure detection to these cases.

## Reproduce offline

The [scanner](../../eval/impact_backtest.py) uses Git, ripgrep and Python's
standard library. Measurement used Git 2.53.0, ripgrep 15.1.0, Python 3.14.4
and the public Linux x64 npm `tolmap@0.2.3` binary. It scopes grep to tracked
regular files up to 9,500,000 bytes and also bounds each graph to that size.
No tracked files exceeded the limit in these runs. The graph filename
declares the revision and the scanner checks paths against that tree.

Prepare the pinned public objects and tooling in scratch before running
offline. These shallow fetch depths retain the required history.

```sh
git init --bare ostrom.git
git --git-dir=ostrom.git fetch --depth=5 https://github.com/onsager-ai/ostrom 979524ad4d7fdbde61dffa29716de228e150c2e3
git init --bare agent-workbench.git
git --git-dir=agent-workbench.git fetch --depth=10 https://github.com/onsager-ai/agent-workbench \
  c457d2fc2e58ca7ff418781bbe75736ed6ef93c4 \
  84e7e8cc64f7e3499c4abba2a6a9b55fc2e8af66 \
  5a59c3e31ae1a65e448c324c4c042bc932460a18
```

The [npm archive](https://registry.npmjs.org/tolmap/-/tolmap-0.2.3.tgz) has
SHA-1 `f3d19b8cb8191a8dc8318910032795f3683a6ddc`. Its `package/lib/tolmap`
has SHA-256 `07d00e67000598fe8381f409cfa2493a2765384a90dae8c155888834ede90169`.
Use the packaged libraries via `LD_LIBRARY_PATH` when running that payload
directly. Set `RAYON_NUM_THREADS=1`, `OMP_NUM_THREADS=1`, and
`OPENBLAS_NUM_THREADS=1` for comparable measurements.

For each unique base and head in the matrix, make a detached worktree and
extract with the hand resolver. Use `--all-sources` for Ostrom and
`--pkg . --lang ts` for AWB. In this example, `tolmap` resolves to the pinned
release and `$prototype` is the absolute path to the scanner.

```sh
base=1f23548b87b7a3500491fca37c0ab3c48b48153a
head=77e04a3a819e16d616b257625ff7edb50d5dcb09
for sha in "$base" "$head"; do
  git --git-dir=ostrom.git worktree add --detach "tree-$sha" "$sha"
  /usr/bin/time -f 'elapsed %e s, peak RSS %M KiB' tolmap dump-graph "tree-$sha" --all-sources --out "$sha.json"
done
timeout 15 python3 "$prototype" ostrom.git "$base" "$head" --graph-dir . --worktree-dir .
```

The output includes separate line locations for the grep modes and graph
candidates, import file pairs and coverage counts. To verify the matrix's
report digest, remove the `seconds` key, serialize the result using Python
`json.dumps(value, sort_keys=True, separators=(",", ":"))`, and hash the
UTF-8 bytes. The graph digest can vary with the release, extraction scope,
retained Git history or worktree basename. Match the setup above to reproduce
the checksums. Keep raw reports and graphs in scratch.
