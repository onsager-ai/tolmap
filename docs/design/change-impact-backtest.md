# Back-testing change impact before push

Do not build a Tolmap stale-reference checker or affected-test selector.
Direct Tolmap imports added no known failing test file beyond the files
already changed in the diff. Keep the existing grep and typecheck guidance.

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

## Follow-up on test selection

The follow-up starts from seven requested pull requests. Five are public.
The private evidence has separate access controls. One private case stopped
at independent review while its PR heads had green CI. It contributes review
evidence and a passing CI comparison. It contributes zero known CI failures
to test recall.

For each historical head, the PR comparison uses the PR's original branch
point and the submitted head. The immediate parent comparison shows what
would have been visible in the last push alone. CI can test a synthetic merge
or a separately pinned baseline. The oracle records the tested tree and that
run's base independently. A failed compile step has no failing test file.
Browser profiles, repeated jobs and multiple assertions in a file count once
per exact head and test-bearing file. The all-files denominator includes
browser entry points and inline Rust tests. The conventional-path denominator
includes only files the shared path predicate admits.

The selectors run on identical tracked paths from the submitted diff before the
CI labels are joined. They all start with changed test paths that survive at
head. The shared candidate predicate recognizes code files under `tests`,
`test`, `__tests__`, `specs`, `spec` or `e2e` directories, and conventional
`test_`, `spec_`, `.test.`, `.spec.` and related filename forms in the
[scanner](../../eval/impact_backtest.py). Fixtures and helpers that look like
test paths can still enter the pool.

- Naming adds candidates whose test marker can be removed to give the exact
  stem of a changed non-test file. Two directories can contain the same stem.
- Import grep adds candidates with an import, include or require line
  containing a changed non-test stem as a token. The rule sees lexical
  matches, including collisions, and does not recurse through helpers.
- The experimental Tolmap rule adds test paths returned by direct
  `tolmap deps --direction in` from a map built at the exact head. It makes
  no transitive walk. The scanner checks membership against the map's file
  list because the pinned release can return zero rows for unmapped paths.
  It probes every changed path. Deleted and unmapped inputs add no
  dependent files. Each lookup has room for the entire tracked tree, and
  the scanner rejects a truncated response.

Tolmap 0.2.3 ships `check` and `deps`. Its top-level help, `check --help`,
and the [CLI usage skill](../../skills/tolmap-use/SKILL.md) expose no
affected-tests command. The shipped selector is N/A. The experiment uses
the CLI's actual direct imports, with a test-path filter applied to its
output. The `check --report-only` JSON provides changed paths, district
impact, coverage and out-of-graph paths. An exit of 0 indicates an advisory
report was produced. Those fields supply structural context. They carry no
prediction about whether a test passes.

The stale-reference comparison also searches the current test paths for
old-side diff terms, reusing the original lexical extractor. Broad matches
at a failed test's name, retained field or shared token count as location
evidence only. A concrete stale assertion requires an old expectation
that conflicts with the candidate contract.

### Public failures and controls

The matrix gives full submitted heads, first parents, branch points, CI
checkouts and tree identities. Rank a structural signal as partly useful
when it shows the changed production area or an import boundary. A verdict
of yes for pre-push replay requires running the relevant test and observing
the same failure. CI-only evidence of a failure is labeled separately.

| Case and head | First CI failure and source evidence | What the diff could tell a reviewer before push |
| --- | --- | --- |
| Ostrom #931 `315a4bcd` | The PWA gate rejects the candidate after its audit finds 14 dark Home findings per viewport and 2 light / 20 dark Analytics findings per viewport. Base Analytics has zero. The workflow invokes the browser audit at `scripts/pwa-gate/run.sh:81`. [PWA job](https://github.com/onsager-ai/ostrom/actions/runs/47237941524/job/144721740931) | **No** for selecting the failing browser gate or predicting contrast. The visual-file route in the workflow supplies a direct signal at `run.sh:30`. A selected unit test is a different oracle. |
| Ostrom #931 `8f980247` | Repeating the PWA gate leaves 14 dark Home findings per viewport. Analytics findings are zero. The audit samples SVG fill where a line needs its stroke at `scripts/pwa-gate-audit.mjs:130`. The following patch fixes both the audit and SVG line attributes. It has green regular CI. [PWA job](https://github.com/onsager-ai/ostrom/actions/runs/47241293410/job/144733133063) · [follow-up patch](https://github.com/onsager-ai/ostrom/commit/f58c3f761faf5ac346ee3ae8e69219ef62cb436c) | **No** for the browser gate. Selecting a dashboard unit test supplies no evidence about computed SVG colors. The audit's conditional and the line element need semantic review or browser execution. The next head's regular CI does not establish a rerun of the same PWA job. |
| Ostrom #934 `3a46d519` | Preflight reports 74 failures in `src/platform/dashboard.test.ts`. The first at `:1186` calls the preview helper at `:1103`. Its fake `DateTimeFormat` is a class while the browser code calls the native API as a function. [Preflight job](https://github.com/onsager-ai/ostrom/actions/runs/47248613670/job/144758206119) | **Yes** for file selection through the changed test. The changed fake and invocation offer a concrete review site. No removed text or renamed field is needed to cause the failure. |
| Ostrom #934 `0c67e567` | Linux Node 24.22.2 returns `UTC+0` where `src/platform/api.test.ts:128` and `src/platform/store.test.ts:2320` expect `UTC`. The subsequent patch handles the zero-offset ICU label. [CI job](https://github.com/onsager-ai/ostrom/actions/runs/47251839066/job/144769525623) · [repair](https://github.com/onsager-ai/ostrom/commit/dcfcc4fa4f133a65304d0f391531619fa041a1cc) | **Yes** for selection from the cumulative PR diff. The old expectation remains the intended contract. Grep cannot establish the environment's returned label. The matrix also records the last-push comparison. |
| AWB #315 `3d0b430a` and `7b145501` | The installed-layout observation test at `tests/policy-hook.test.mjs:1727` parses empty stdout at `:1748`. Linux, macOS and Windows report the same retained-suite failure. The green patch removes the fixture's `agent_id` input and asserts nonempty output before parsing. [First Linux job](https://github.com/onsager-ai/agent-workbench/actions/runs/47247190881/job/144753347167) · [second Linux job](https://github.com/onsager-ai/agent-workbench/actions/runs/47248900410/job/144759197326) · [green patch](https://github.com/onsager-ai/agent-workbench/commit/5033523a31b25c5da34737e6d3587a55ae0eb9a6) | **Yes** for file selection on both cumulative diffs, because the test itself changed. The explicit map covers neither the hook nor its test. The empty result depends on the fixture path through the hook. A literal hit on the test description is incidental. |
| Kirzner #286 `35c41247`, `39feece8`, `7341722d` | Clippy stops on E0277 at `src/campaigns_track/publish_bluesky.rs:106` on the first two heads. The next head stops on E0716 at `src/main.rs:1690`. [First job](https://github.com/onsager-ai/kirzner/actions/runs/47245165163/job/144746479634) · [second job](https://github.com/onsager-ai/kirzner/actions/runs/47245380923/job/144747221475) · [third job](https://github.com/onsager-ai/kirzner/actions/runs/47245565642/job/144747833673) | **Partly** for structural orientation in changed, mapped Rust. The conversion and borrow diagnostics require type analysis. N/A for test selection because no test assertion ran. |
| Kirzner #286 `ee6060fd` | The inline test unwrap at `src/campaigns_track/publish_bluesky.rs:523` receives an invalid reply reference. The repair changes the test CIDs. CI ran on a newer base than the PR branch point. [Cargo job](https://github.com/onsager-ai/kirzner/actions/runs/47246574583/job/144751240416) · [repair](https://github.com/onsager-ai/kirzner/commit/4d1ca24c4ce064be11463ade6284b874ce07ef58) | **Partly** for identifying changed Rust. The inline test shares the production path, which the test-path predicate excludes. A reference to the fixture text gives no evidence of CID validity. |
| Tolmap #457 `0e7a9590` | Three workflows hit the same web compile failure. The first diagnostic is TS2345 at `web/src/components/SearchBox.tsx:79`. Additional diagnostics at `web/src/data/mapPieces.ts:77` onward use an unnarrowed result union. [Storybook job](https://github.com/onsager-ai/tolmap/actions/runs/47232802609/job/144704001308) · [Curated job](https://github.com/onsager-ai/tolmap/actions/runs/47232802662/job/144704001758) · [image job](https://github.com/onsager-ai/tolmap/actions/runs/47232802428/job/144704000685) | **Partly** for changed web paths and direct imports. No assertion ran. Typecheck supplies the union diagnostic. The missing Storybook artifact follows the failed build. |
| Tolmap #457 `3cc03c38` | The benchmark's ignored fixture test `map_pieces::benchmark_fixture::install` rejects a repeated SQLite location. The registration at `src/map_pieces.rs:457` uses the same path for each fixture. The control checks out a separate baseline. [Benchmark job](https://github.com/onsager-ai/tolmap/actions/runs/47233855425/job/144707669473) · [passing benchmark](https://github.com/onsager-ai/tolmap/actions/runs/47237264651) | **Partly** for changed Rust. All path selectors omit the inline benchmark test. The benchmark is invoked by a dedicated workflow with multiple fixtures and an explicit test filter. |
| Tolmap #457 `3f1466cc` | Rust fails with E0308 at `src/service/personal_web.rs:333`. The field wants `String` and `id.clone()` returns `&str`. The trimmed mapper and benchmark builds show the same compilation failure. [Mapper job](https://github.com/onsager-ai/tolmap/actions/runs/47236733369/job/144717705455) · [benchmark job](https://github.com/onsager-ai/tolmap/actions/runs/47236728909/job/144717693561) · [image job](https://github.com/onsager-ai/tolmap/actions/runs/47236733152/job/144717704479) | **Partly** for changed Rust. The first diagnostic comes from compilation, so test recall is N/A. |
| Tolmap #457 `8649a22e` | Both profiles detect an extra overview request after opening pinned Source at `web/scripts/check-comparison-browser.mjs:83`. Actual requests are `[null, null]` and the fixture expects `[null]`. [Desktop job](https://github.com/onsager-ai/tolmap/actions/runs/47242394783/job/144740321034) · [phone job](https://github.com/onsager-ai/tolmap/actions/runs/47242394783/job/144740321031) | **No** for selection by the frozen test-path rule. The browser harness and route mocks observe a network request count, which an import lookup cannot decide. The two profiles count once. |

The passing comparisons include the AWB and Kirzner repair heads, the
Tolmap benchmark repair, and Ostrom #934's green preflight, check and PWA
jobs. Each green result verifies the suite that ran. Relevance for the
additional selected files remains unadjudicated. [Ostrom #934 CI](https://github.com/onsager-ai/ostrom/actions/runs/47255004281)

### Native runner capability

The historical manifests and failing steps establish the runner in use.
Node's test runner accepts explicit filenames and name filters. Python
`unittest` accepts discovery patterns and `-k`. Cargo accepts target and test
name filters. None of those runners exposes a Git-changed or
source-related test selector in the measured projects, so native recall,
extras and selector timing are N/A. Installing an alternative runner would
measure a different project configuration.

Ostrom's workflow has its own fixed preflight list and a Git-diff dispatch
rule for the PWA audit. AWB's `node .github/validate.mjs tests` runs its
retained list. Tolmap's viewer and benchmark workflows name their own
harnesses and arguments. These routes are evidence for how CI reached a
failure. The runner's ability to execute a file supplied by a selector
adds no independent selection evidence.

### Recall, additional selections and coverage

The public cumulative diffs comprise 14 failed heads and five passing
controls. The failed heads contain ten unique head/test-file pairs with
observed failures. Five fit the frozen file predicate. The other five are
browser entry points or inline Rust tests. Five separate compile-only heads
have no failing test file.

| Selector | Public recall, all files | Public recall, conventional paths | Additional files on 14 failed heads | Selected files on five passing controls |
| --- | ---: | ---: | ---: | ---: |
| Changed test paths alone | 5/10 | 5/5 | 15 | 9 |
| Naming | 5/10 | 5/5 | 23 | 12 |
| Import grep | 5/10 | 5/5 | 143 | 65 |
| Direct Tolmap reverse rule | 5/10 | 5/5 | 15 | 9 |
| Shipped Tolmap or project-native related tests | N/A | N/A | N/A | N/A |

An additional selection is a head/file outside the verified failure set.
It may be relevant, an incidental match, a helper, or a file that the cited
gate never ran. The counts measure extra selection work. They provide no
estimate of unrelated tests or false positives. Import grep's 48 files on
an Ostrom #934 cumulative diff, for instance, include many matches to
generic import tokens. Naming also selects `src/store/store.test.ts`
because `src/platform/store.ts` changed. The API and store assertions in
CI are both under `src/platform`.

Across the two private cases and the public cases together, the three
non-map rules each find 6/11 confirmed head/file pairs and 6/6 with
conventional paths. Counting the two inconclusive browser gates as
rejected gate entries expands the all-file denominator to 13 and leaves
the numerator at six. The experimental Tolmap result stays 5/10 on the
public cases where a map could be built. The private repository fell below
the automatic source floor. The explicit supported-language build also
failed because its extraction yielded no graph to blend. Mark reverse
selection N/A for that repository. Independent review sites have a
separate evidence set and are outside both recall denominators.
On all 17 rejected heads, the three non-map rules select 17, 25 and 145
additional files, respectively. These counts include selected helpers
and files without an outcome label.

The 19 public head maps contain no path admitted by the frozen test-path
predicate. In Ostrom #934 the advisory report maps four changed production
files and reports six paths outside the graph on each cumulative diff.
The direct lookups find 36 unique incoming files there, while the three
failing test-file pairs all come from the shared changed-test term. Ostrom
#931 and AWB #315 have no mapped changed path in their cumulative diffs.
Kirzner and Tolmap report mapped production files and incoming imports.
The `0e7a9590` incoming query for `web/src/data/mapPieces.ts` returns
`web/src/components/SearchBox.tsx`, which imports it at line 2 and calls
`useMapPieceSearch` at line 76. That identifies the direct caller the
compiler later flags. The query cannot infer the union narrowing needed
at line 79.

The immediate-parent comparisons add no known failing test beyond the
changed files. They expose a practical difference in context. The newest
Ostrom #931 edit alone selects zero tests by all three file rules, while the
cumulative diff selects two. Kirzner's last failing push leaves its inline
failure anchor outside the last diff. The incoming query for
`src/campaign/bluesky.rs` reaches `src/campaigns_track/publish_bluesky.rs`,
whose inline test still falls outside the file predicate.
The old-term pass reaches one of the two Ostrom zero-offset assertion
anchors in the cumulative diff. The expected `UTC` value is still correct.
The other public benchmark, browser, compiler and fixture anchors have
zero old-term line hits in their cumulative comparisons. None establishes a
concrete stale identifier that Tolmap adds beyond grep.

### Selection and index wall time

These ranges cover three-run medians across the public PR and parent
comparisons. Naming, import grep, and direct Tolmap probes were timed in
separate stages after the identical Git diff and test-path census. The
direct query includes startup for every `deps` subprocess. The map
membership check used to classify empty results is reported from the
recorded map file list.

| Public case | Warm naming | Warm import grep | Warm Tolmap probe | Uncached head map build |
| --- | ---: | ---: | ---: | ---: |
| AWB #315 | 0.00012–0.00037 s | 0.017–0.034 s | 0.015–0.120 s | 0.172–0.227 s |
| Kirzner #286 | 0.00008–0.00015 s | 0.058–0.090 s | 0.029–0.233 s | 3.282–3.527 s |
| Ostrom #931 | 0.00066–0.00158 s | 0.151–0.211 s | 0.056–0.213 s | 5.483–7.535 s |
| Ostrom #934 | 0.00049–0.00225 s | 0.026–0.047 s | 0.053–0.391 s | 5.355–5.861 s |
| Tolmap #457 | 0.00020–0.00199 s | 0.025–0.125 s | 0.048–2.296 s | 8.636–15.991 s |

The shared diff and census took 0.010–0.073 s. The launcher, checkout
validation and JSON output added 0.202–0.453 s to a three-method invocation.
Observed detached worktree creation took 0.057–0.922 s after fetch.
Public source fetches took 1.15–3.88 s. The advisory `check` took
0.341–14.638 s and is separate from the indexed `deps` probes.
These are shared-host measurements with one low-priority measurement
job. They do not include a fresh package download or test execution.

### Test execution and environment

Focused public replays ran sequentially on a shared Linux host using CI's
Node releases and explicit filenames or a test-name filter. Each command ran
three times. The host OS and suite scope differ from the original Actions
jobs. A reproduction below means the same assertion or exception appeared
under the focused command. Wall time includes runner startup.

| Head | Focused test scope | Exits, three runs | Median wall time | Observed replay |
| --- | --- | --- | ---: | --- |
| `3a46d519` | Dashboard file, Node 24.22.2 | 1, 1, 1 | 17.296 s | The first CI exception and all 74 dashboard failures recur. |
| `0c67e567` | API and store files, Node 24.22.2 | 1, 1, 1 | 45.235 s | Both CI assertions receive `UTC+0`. |
| `dcfcc4fa` | Same API and store files | 0, 0, 0 | 42.659 s | The 127 focused tests pass. |
| `3d0b430a` | Installed-layout test by name, Node 22.20.0 | 1, 1, 1 | 0.948 s | The same empty-stdout JSON error recurs. |
| `7b145501` | Same installed-layout test | 1, 1, 1 | 1.373 s | The same JSON error recurs. |
| `5033523a` | Same installed-layout test | 0, 0, 0 | 1.354 s | The repair passes. |

The Node 24 and Node 22 archives took 2.435 s and 4.660 s to unpack on
the replay host. Warm empty Node startup medians were 0.093 s and 0.074 s.
Ostrom's one `npm ci --ignore-scripts --no-audit --no-fund` took 35.426 s.
The three Ostrom heads have identical lockfiles and share that installation.
The focused AWB fixture uses the repository and Node without an install.
The private conventional test assertion also reproduced under an explicit
test filter. Neither the private browser gates nor the review cases were
replayed.

On `0c67e567`, the naming selector's six-file set completed three runs
with exit 1 and a median of 86.298 s. The direct Tolmap rule selected four
files, the same set as the changed-test baseline. Import grep selected 48.
The shared-host replay stopped before repeat measurements finished for
the four-file set and before the 48-file set ran. Their execution wall
times are N/A. This study cannot rank those sets by end-to-end test time.

Original Actions step durations provide separate measurements for the
unreplayed jobs. The Ostrom #931 PWA steps took 291 s and 313 s including
previews, the pinned Duhem sidecar and Chromium audit. The Kirzner Cargo
step took 54 s including compile, and its runner reported 0.31 s of test
execution. The Tolmap benchmark fixture installation step took 223 s.
Its runner reported 0.54 s for the failing fixture test. The Tolmap viewer's
comparison checks took 5 s on desktop and 4 s on phone after setup.
These snapshots were available as CI logs. Reproducing them on the
measurement host would require their pinned browser and app runtimes or,
for the Rust cases, the build and fixture setup. Their focused replay
times are unmeasured. Compiler-only jobs likewise stay outside the focused
test timings.

### Reproduce the follow-up

Use the same pinned Tolmap package and thread settings as the original
scan. The public heads and bases are in the matrix's `test-selection` rows.
Its `stale-references` rows keep the ten original comparisons and report
digests. A dash means that a metric does not apply or was unavailable.

```sh
git -C "$repo" worktree add --detach "$scratch/tree-$head" "$head"
tolmap build "$scratch/tree-$head" --all-sources --name head --out "$scratch/map"
tolmap check "$scratch/tree-$head" --base "$base" --head "$head" \
  --all-sources --report-only --format json
python3 "$prototype" "$repo" "$base" "$head" --worktree-dir "$scratch" \
  --select-tests --map "$scratch/map/head.json"
```

The public AWB comparisons use `--pkg . --lang ts` for `build` and
`check` after automatic detection falls below the source floor. When a
map is unavailable, omit `--map` and the scanner reports a null reverse
selection. Run the selector three times on the same worktree and map.
The matrix digest uses the same sorted, compact JSON encoding as the
original study with `seconds` removed. The `check` times cover the full
advisory comparison and remain separate from selection.

The Ostrom focused runs used `node --test --test-timeout=60000
--test-concurrency=1` with `src/platform/dashboard.test.ts` on the first
head and `src/platform/api.test.ts src/platform/store.test.ts` on the
next and repair heads. The AWB runs used the equivalent of
`node --test --test-name-pattern='worker\.dispatch observes repository would-deny'
tests/policy-hook.test.mjs`. The historical CI jobs linked above give the
original broader invocations and environment.
