# Public map file-size diagnosis

The December 4 diagnostic used one standard public GitHub Actions run at head `192c2bb3257dcc193d20f1ab8d23ed004778671d`. It continued the [original measurement branch at `3d5b1b9`][baseline] on a separate branch, with mapper B `c588b6e` and viewer C `3dd4e95`. The instrumentation applied to B reports only phase names, output destinations, offsets, and byte counts. The host reports the actual stdout file size and passes through only recognized diagnostics. [Diagnostic CI job][job] · [Original CI job][original]

The mapper retained Bubblewrap namespace and network isolation, the read-only source mount, 32 MiB aggregate scratch, the 20 MiB file cap including the anonymous stdout file, and the bounded export and validation code. The measurement retained its one-CPU quota and 598-second deadline with a one-second kill window, 2 GiB memory limit, and disabled swap. The run used GitHub's free standard public runner. [Workflow][workflow] · [Job guards][guards]

## Both mappers hit the file limit during symbol extraction

The failing operation in both cases was `SymbolSpool::insert_timed` calling `self.file.write_all(&bytes)` to append one serialized symbol record. The instrumented mapper recorded the file's current offset and the buffer length immediately before the call. Both writes started below 20,971,520 bytes and crossed that limit. Both Bubblewrap invocations returned 153 (`SIGXFSZ`) in the extraction phase, with zero bytes in the stdout file. Scratch disappeared with the sandbox, so the recorded end positions are requested sizes. [Diagnostic CI job][job] · [Write call][spool] · [Instrumentation][patch]

| Pinned input | Sandbox file | Offset (bytes) | Requested (bytes) | Requested end (bytes) | Over cap (bytes) |
| --- | --- | ---: | ---: | ---: | ---: |
| [Magpie `7c6d09f`][magpie] | `/tmp/tolmap-symbols-2-a9d54af9-14f0-4e47-90d9-40534155536f.spool` | 20,965,233 | 39,291 | 21,004,524 | 33,004 |
| [T3 Code `4b81999`][t3code] | `/tmp/tolmap-symbols-2-6d23c89f-c49e-4077-8026-0e5d1919cc68.spool` | 20,880,764 | 99,000 | 20,979,764 | 8,244 |

The measurement step reproduced both baseline failures, so the workflow concluded failure. The bounded block used 14.803 CPU-seconds and 375,734,272 bytes of peak charged memory with zero OOM kills. The mapper elapsed times were 4.82 s for Magpie and 3.17 s for T3 Code. Both stopped before map generation. Full spool size, later scratch high-water mark, and validated export size remain unknown. [Diagnostic CI job][job]

## T3 Code staging exclusions

CI walked metadata from the verified pinned Git tree before staging and before the mapper ran. It counted each eligible regular source path once, even when multiple paths shared a blob ID. It compared the eligible set to the reviewed staging predicate's output and checked `28,557 − 8,134 = 20,423`. The table uses mutually exclusive rule combinations. “Dot” means any path component starts with a dot, including the basename. “Config” means the basename contains the exact substring `.config.`. “Setup” means the basename is exactly `setup.py`. Root files share the `<root>` prefix. No path matched the setup rule, alone or in combination. [Diagnostic CI job][job] · [Reviewed filter][filter] · [Inventory implementation][inventory]

| Top-level prefix | Dot only | Setup only | Config only | Dot + config | Total |
| --- | ---: | ---: | ---: | ---: | ---: |
| `.github` | 2 | 0 | 0 | 0 | 2 |
| `.repos` | 20,149 | 0 | 0 | 255 | 20,404 |
| `<root>` | 0 | 0 | 1 | 1 | 2 |
| `apps` | 1 | 0 | 9 | 0 | 10 |
| `packages` | 0 | 0 | 3 | 0 | 3 |
| `scripts` | 0 | 0 | 2 | 0 | 2 |
| **Total** | **20,152** | **0** | **15** | **256** | **20,423** |

Resolver metadata is separate. The same walk found 402 eligible `tsconfig*.json` blobs and staged 45. All 357 exclusions came from the dot rule under `.repos`. T3 Code contributed zero `go.mod` files. [Diagnostic CI job][job]

- **Repository copies.** `.repos` accounts for 20,404 of 20,423 exclusions. The tree includes source layouts such as `.repos/effect/packages/platform/browser/src/BrowserCrypto.ts` and `.repos/alchemy-effect/packages/aws/scripts/build.ts`. Those names and parallel package trees are evidence of repository copies. The Git paths leave their exact vendoring or reference purpose unclear. [Diagnostic CI job][job]
- **Fixtures and generated-looking paths.** There are 1,423 excluded paths under explicit fixture directory names in `.repos`, including `packages/alchemy/test/Auth/fixtures/lock-holder.ts` within the Alchemy Effect copy. Another path-marker count found 20 exclusions with output-directory names, including `.repos/alchemy-effect/examples/cloudflare-neon-prisma-psl/src/prisma/generated/client.ts`. Marker counts can overlap. The build origin of individual files and the classification of other paths under `.repos` remain unclear. [Diagnostic CI job][job]
- **Application source.** The filter drops `apps/marketing/src/pages/.well-known/security.txt.ts`, an application route by its location and filename. The dot-prefixed directory causes the exclusion. It is the sole exclusion under the measured `apps/*/src` layout, and the run found none under `packages/*/src`. Nine other `apps` files match the basename config rule. Their roles beyond the config naming convention remain unclear. Path evidence establishes the route omission. Runtime reachability and map coverage were unmeasured. [Diagnostic CI job][job]

## Recommended follow-up

Estimate **1–2 wall-clock days, uncalibrated**, for a scratch-focused fix and guarded CI verification. Start by reducing the serialized symbol spool footprint while preserving the records and their deterministic read order. If a single spool still exceeds 20 MiB, assess bounded segments against the unchanged 32 MiB total and the subsequent symbol writes. The observed overages are lower bounds on how much of the complete spool must be saved. Validate the complete scratch and export path under the same guards before treating either corpus as publishable. Track the verified application route omission as a separate staging behavior decision. This run applied diagnostic instrumentation only. [Original CI job][original] · [Diagnostic CI job][job]

## Approved extraction fix

Decision `3cbc4675:1687` classifies the **20,404 supported source paths under T3 Code's root `.repos/` as intentional repository-copy exclusions**. The staging rule now targets that root and continues to exclude Git metadata directories and the existing setup and config basenames. Curated extraction walks the resulting source tree through dot directories, including the staged `apps/marketing/src/pages/.well-known/security.txt.ts` route. A synthetic mapper regression checks both staging and representation of that path.

The spool now writes deterministic 19 MiB segments. The curated path uses fast DEFLATE on each internal record, reclaims the spool after the last read, and omits the duplicate combined symbols file because the offline exporter uses the district files. The guarded run measures actual tmpfs allocation with the spool present, after it is reclaimed, and with the complete output. The aggregate 32 MiB tmpfs and 20 MiB export limits still apply.

For integration on the reviewed B + C base, pick up mapper commits `0587cdcb8673a87629b31e169cbc6c169be339c1` and `f2c133a2bb632052a9b4f312a49c1fadff77ec27`. The branch also carries the temporary measurement workflow descended from `192c2bb`, with viewer C `3dd4e95` pinned.

### Guarded CI result

The [public Actions job][fix-job] ran one cold refresh for each pinned input, with no prior naming cache, fixed seed 7, resolution 1.1, hand resolution, and the same Bubblewrap limits for scratch and export. The guarded cases use the experimental enrollment bounds of the measurement harness and the same one-CPU, 598-second, 2 GiB, no-swap cgroup as the baseline. CI passed both spool tests, source checks, and a sandbox regression in which an empty-source build failed between two byte-identical builds of the fixture. The fixture stages and maps the exact `.well-known` path and excludes a `.repos/` copy. The previous CI run stopped before measurement on a missing test-only import, corrected in `f2c133a`. [First CI run][compile-run]

| Quantity | Magpie, `7c6d09f` | T3 Code, `4b81999` |
| --- | ---: | ---: |
| Tracked paths | 12,655 | 34,090 |
| Verified staged source paths | 8,170 (8,167 Go, 1 Python, 2 TypeScript) | 8,137 (5 Python, 11 Rust, 8,121 TypeScript) |
| Verified staged source bytes | 62,897,020 | 97,601,519 |
| Resolver metadata | 3 files, 6,250 bytes | 45 files, 13,736 bytes |
| Stored spool | 4,943,696 bytes, 1 segment | 14,997,764 bytes, 1 segment |
| Allocated scratch just after map generation | 7,536,640 B | 21,508,096 B |
| Allocated scratch after spool release | 2,592,768 B | 6,508,544 B |
| Highest observed tmpfs allocation, after district files | 12,197,888 B | 25,833,472 B |
| Mapper elapsed wall time | 25.34 s | 42.30 s, stopped at export |
| Acquisition through staging and mapper, plus preview when available | 34.99 s | 53.60 s |
| Cgroup CPU for that case, including acquisition | 29.575 s | 46.747 s |
| Cgroup peak charged memory for that case | 526,491,648 B | 634,658,816 B |

Magpie validated **2,399 mapped files**, 29 districts and 38 landmarks. The map JSON was **2,586,481 bytes**, the export **12,132,434 bytes** (4,696,456 gzip bytes), and the rendered HTML 12,133,347 bytes. A real tap or click on the district label followed by the exact `build/assetpack/main.go` landmark reached its file details at both sizes. Chromium's loopback map was ready in 717 ms at 390 px and 706 ms at 1280 px. The two actions took 241 ms and 192 ms respectively, with 117 ms and 111 ms from the landmark action to the file details. The page exposed 38 distinct landmark paths across 29 districts and zero search controls. The browser exercised one landmark path per width. The remaining mapped paths had no verification in this run.

T3 Code staged the pinned `.well-known` route. Its staging counts reconcile as **28,557 supported source candidates − 20,420 exclusions = 8,137 staged**, including three paths restored by the tighter rule. The intentional `.repos/` exclusion accounts for 20,404 sources and 357 resolver metadata files. The other 16 source exclusions match the existing config basename rule. T3 Code finished writing the map and district files within the scratch guard. During bounded export validation, after accounting for **19,380,715 bytes** of map and earlier district files, `/tmp/out/map.symbols/3.json` required **1,653,435 bytes**. The sum **21,034,150 bytes** crossed the **20,971,520-byte** cap by **62,630 bytes** at that district. This is a lower bound on the full export size. The mapper discarded its **19,380,868** bytes of partial stdout. Final map coverage and browser navigation, including the real route in the map, remain unverified. Orca was skipped by the gate.

The standard public Ubuntu 24.04 runner had four vCPUs. Its one-minute host load was 1.19 before Magpie, 0.97 before T3 Code, and 0.92 at the end. The guarded block used 79.705 CPU-seconds in 95 seconds, peaked at 679,907,328 bytes of charged memory and recorded zero OOM kills. Outer `time` reported the Bubblewrap launcher (2,240 KiB RSS, 0.00 CPU seconds for each mapper). Mapper-process CPU and RSS therefore remain unmeasured. The experiment cost **$0** on standard public Actions and used a runner-only loopback preview. Pages had **$0** incurred, with no deployment. Git repositories, map exports, and the preview tree stayed on the disposable runner. [CI evidence][fix-job]

## Magpie omission audit

A bounded GitHub tree read at the pinned Magpie commit matched the collector’s directory and filename predicates against the staged set. The first non-test directory exclusion takes precedence because the extractor counts tests with a second walk that still applies all other directory rules.

| Disposition of staged source | Paths |
| --- | ---: |
| Go test files | 5,742 |
| Go paths under `third_party` | 28 |
| TypeScript fixture under `testdata` | 1 |
| Eligible after collection | 2,399 |
| **Total** | **8,170** |

The eligible count is 2,397 Go, one Python, and one TypeScript file, matching the prior map’s per-language totals. The Go exclusions under `third_party` are under `jsonschema` and `yaml.v3`. The TypeScript fixture is under `internal/plugin/testdata/pi`. Three Go resolver metadata files are separate from the 8,170 source paths. These counts establish enumeration-level attribution. The integrated workflow verifies the staged-to-map partition against actual graph and layout counts and measures each exported component and both navigation paths. [Pinned tree][magpie] · [Previous mapper job][fix-job]

## Guarded chunked export and omission copy

The earlier chunked run used `4a7192432f7952ff46f4a360a05624adfae732f2`. Magpie and T3 Code completed the map and both named navigation paths at 390 and 1280 px. Orca reached 30,001 eligible source and metadata entries and 144,851,436 eligible bytes before the 30,000-entry guard stopped the inventory. The run did not establish Orca's full inventory or build a map. The later `8dc2ae94666922f503e61f11d28c0b78a2a5855a` workflow stopped at GitHub's anonymous HTTP 403 rate limit before mapping. [Earlier chunked run](https://github.com/onsager-ai/tolmap/actions/runs/47161147421) · [Rate-limited run](https://github.com/onsager-ai/tolmap/actions/runs/47163157808)

| Earlier chunked export | Magpie | T3 Code |
| --- | ---: | ---: |
| Payload, overview, districts (B) | 12,132,250 / 2,586,481 / 9,545,769 | 25,671,766 / 6,497,580 / 19,174,186 |
| Parts, overview parts, subdivided districts | 32 / 3 / 0 | 81 / 7 / 4 |
| Largest part, largest district (B) | 1,048,576 / 1,006,241 | 1,048,576 / 4,555,094 |
| Loopback ready at 390 / 1280 px (ms) | 507 / 504 | 1,801 / 1,817 |
| Framed payload SHA-256 | `f408115a7f72c3c71d93de0c0b6d9a88746e640fc9d9349c9bd14e9d8e1a9a6a` | `45bc6d64dc4bc4f47ba9fa7515a2fb009f3e287568aca9a6eb0c37637870c321` |

The guarded rerun uses `e379ad03c2d3efce68dc01b24cfde1a79decf505` from `t3/chunked-map-export-viewer`. Git verifies that the Rust mapper and browser product source trees match `8dc2ae94666922f503e61f11d28c0b78a2a5855a` exactly. The rerun applies the candidate curator and browser checks to those sources with one map build per pin. The workflow file at that revision has SHA-256 `1fe0ae3d50b1378c01b7a90f4987744cab9014672d84d5a47bc600a53f4c9aef`. [Guarded rerun](https://github.com/onsager-ai/tolmap/actions/runs/47168029712/job/144473404878) · [Workflow source](https://github.com/onsager-ai/tolmap/blob/e379ad03c2d3efce68dc01b24cfde1a79decf505/.github/workflows/public-map-measurement.yml)

Decision `3cbc4675:1707` sets Orca's measurement admission at 40,000 eligible entries and 250 MiB. The guarded acquisition, mapping and browser loop retains one CPU, a 598-second deadline plus a one-second kill window, 2 GiB charged memory and no swap. Bubblewrap retains 20 MiB per file, 32 MiB total scratch and the 32 MiB export byte limit with at most 1 MiB per part. The built-in Actions token has `contents: read` and is available only to the separate GitHub API eligibility invocation. Git acquisition is anonymous. The production allowlist is empty. No deployment was performed. The standard public runner carries an expected Actions charge of $0. [Guarded rerun](https://github.com/onsager-ai/tolmap/actions/runs/47168029712/job/144473404878)

The independent review failed the curator and browser checks at `842e2af648ac49ea3666d876a5513e73a92ee075`, which has the same product and test inputs as `e379ad0`. Duplicate symbol edges and conflicting edge counts across district copies can pass validation. The desktop browser assertion can match both a district name and its count subtitle. The real-corpus result below is evidence from the measured cases, with independent acceptance still blocked.

### Observed rerun results

| Pinned input | Magpie `7c6d09f` | T3 Code `4b81999` | Orca `5c10df1` |
| --- | ---: | ---: | ---: |
| Tracked paths | 12,655 | 34,090 | 39,545 |
| Supported sources before staging | 8,170 | 28,557 | 36,673 |
| Source paths removed at staging | 0 | 20,420 | 21 |
| Verified staged source paths | 8,170 | 8,137 | 36,652 |
| Verified staged source bytes | 62,897,020 | 97,601,519 | 170,530,491 |
| Resolver metadata staged, excluded | 3, 0 | 45, 357 | 43, 0 |
| Mapped files, districts, landmarks | 2,399 / 29 / 38 | 5,374 / 65 / 69 | No export |
| Stage-to-map tests, other source omissions | 5,742 / 29 | 2,525 / 238 | Unmeasured |
| Payload, overview, district bytes | 11,384,526 / 1,838,757 / 9,545,769 | 23,324,285 / 4,150,099 / 19,174,186 | No export |
| Parts, overview parts, subdivided districts | 31 / 2 / 0 | 78 / 4 / 4 | No export |
| Largest part, largest district (B) | 1,048,576 / 1,006,241 | 1,048,576 / 4,555,094 | No export |
| Preview HTML, complete static site (B) | 1,139 / 12,065,593 | 1,152 / 24,005,407 | No preview |
| Mapper elapsed (s), cgroup CPU (s) | 25.54 / 28.624 | 42.62 / 48.251 | 27.99 / 33.558 |
| Case peak charged memory (B) | 525,086,720 | 604,925,952 | 827,318,272 |
| Loopback ready at 390 / 1280 px (ms) | 438 / 483 | 1,993 / 1,899 | No preview |
| Framed payload SHA-256 | `aa4ba682f2577621ce1d62cd337b88e89531a085c8eb22ad179d577eeae55a10` | `44420fb296e7134a8a9d25c5c785b965f5a2fac23e35530a986bc653b99e2f58` | No export |

Magpie's 29 other omissions were 28 `third_party` paths and one `testdata` path. T3 Code's 238 were 215 fixture paths, 12 vendor paths, one example and 10 TypeScript declarations. Those staged omissions are disjoint from the pre-staging exclusions, which were 20,404 repository copies and 16 configuration source files for T3 Code. Resolver metadata was counted separately. The exact test counts reconciled with the mapper and the verifier found no excluded test paths in either map. The browser read “This map leaves out 5,742 test files and 29 other source files.” for Magpie and “This map leaves out 2,525 test files and 238 other source files.” for T3 Code at both widths. Neither overview requested district chunks before interaction. [Guarded rerun](https://github.com/onsager-ai/tolmap/actions/runs/47168029712/job/144473404878)

| Verified browser route | Named target | 390 / 1280 px, interaction (ms) |
| --- | --- | ---: |
| Magpie landmark in `update & cli` | `build/assetpack/main.go` | 357 / 196 |
| Magpie non-landmark search | `internal/access/account_groups.go` | 298 / 280 |
| T3 Code landmark in `mobile & features` | `apps/mobile/src/i18n/messages.ts` | 309 / 273 |
| T3 Code non-landmark search | `apps/marketing/src/pages/.well-known/security.txt.ts` | 322 / 311 |

Chromium used two taps or clicks for the landmark routes and two taps or clicks plus a text entry for the search routes. The tests reached the exact file-detail headings. Loading and interaction timings use the runner's loopback server. They exclude public network and CDN latency. [Guarded rerun](https://github.com/onsager-ai/tolmap/actions/runs/47168029712/job/144473404878)

**Orca passed admission and staging, then the offline mapper returned exit 1.** The pinned inventory had 36,716 eligible entries and 170,603,146 eligible bytes. Staging removed 21 config paths and verified 36,652 source files plus 43 resolver metadata files. The last mapper diagnostics recorded Python at 18 and Rust at 28 for each of enumeration, parsing, and resolution. TypeScript and export diagnostics were absent, so the underlying mapper error and staged-to-map omissions are unknown. The runner discarded raw mapper stderr after reporting the approved diagnostics. Orca took 50 seconds overall and had zero cgroup OOM events. There is no measured Orca payload, page, browser result, or export checksum. [Guarded rerun](https://github.com/onsager-ai/tolmap/actions/runs/47168029712/job/144473404878)

The guarded job used 119.988 CPU-seconds in 155 seconds and peaked at 873,865,216 charged bytes with zero OOM kills. The last observed sandbox allocation at layout was 4,947,968 bytes for Magpie and 15,007,744 bytes for T3 Code. The 32 MiB sandbox mount enforced the overall limit. The logs do not establish the later tmpfs high-water marks. The measurement run uploaded zero artifacts. An obsolete general workflow at the baseline was cancelled. Its third-party fixture upload step was skipped, and its artifact list contained no regenerated fixtures. [Guarded rerun](https://github.com/onsager-ai/tolmap/actions/runs/47168029712/job/144473404878) · [Cancelled fixture job](https://github.com/onsager-ai/tolmap/actions/runs/47163175620/job/144471277129)

The replacement workflow passed fmt, Clippy, Rust tests, the mapper build, generated bindings, sandbox setup, deterministic synthetic mapper checks, static viewer build, Chromium installation, and authenticated identity and opt-out checks for all three pins. Flask parity passed at 24/24 and HTTPX at 23/23, both with modularity delta 0.0000. The offline curator workflow passed on the measured head. The static curator, TypeScript check and first-party fixture browser passed on `842e2af`, with byte-identical product and fixture-check sources at the measured head. That fixture showed the unknown-count message, zero startup district requests, then fetched district 0 on zoom and selected `src/parcels.rs::solve` at 390, 728 and 1280 px. The only failed replacement-workflow step was the real-corpus measurement. Independent review and Orca mapping remain blocked. [Guarded rerun](https://github.com/onsager-ai/tolmap/actions/runs/47168029712/job/144473404878) · [Offline curator](https://github.com/onsager-ai/tolmap/actions/runs/47168029689) · [Static and browser checks](https://github.com/onsager-ai/tolmap/actions/runs/47167550628)


## Third attempt at `d660d16`

Decision `3cbc4675:1708` scoped this attempt to two review findings. The curator checks the exporter’s directed `(source, target, kind)` key. It requires one copy in each distinct endpoint district and equal occurrence counts for mirrored copies. A rejected export leaves the previous snapshot in place. The browser probe selects the weighted district-name label on desktop, where the unweighted file-count subtitle shares its hit key. The code and measurement head is `d660d16b8e96bee578bbec48b773689d19d6c4a6`. [Code change][third-code] · [Measurement job][third-job]

The guarded workflow and its SHA-256 above stayed the same. It used a standard public GitHub-hosted runner with expected Actions cost of $0. The separate eligibility step alone had the built-in `contents: read` token. Acquisition remained anonymous. The measurement retained the 20 MiB per-file limit, 32 MiB aggregate scratch and export limits, 1 MiB parts, one CPU, a 598-second deadline plus a one-second kill window, 2 GiB charged memory and disabled swap. The production mapper kept its 60 CPU-seconds and 256 MiB address-space limits. Orca retained the measurement-only cap of 40,000 eligible entries and 250 MiB. The measurement uploaded zero artifacts. The separate fixture workflow uploaded viewer assets and first-party browser screenshots. [Measurement workflow][third-workflow] · [Measurement job][third-job] · [Fixture job][third-fixture]

The offline mapper checks passed, including the valid local and mirrored edges, refusal of duplicate, missing, wrong and inconsistent copies, and preservation of the active snapshot after a rejected refresh. The guarded job passed formatting, Clippy, Rust tests, generated bindings, the sandbox smoke test and public eligibility for all three pins. Offline parity passed at 24/24 for Flask and 23/23 for HTTPX, both with modularity delta 0.0000. The static viewer fixture passed type checking and verified district, file and symbol cards at 390, 728 and 1280 px. The public measurement step failed on Orca. [Offline mapper checks][third-offline] · [Fixture job][third-fixture] · [Measurement job][third-job]

| Pinned input | Magpie `7c6d09f` | T3 Code `4b81999` | Orca `5c10df1` |
| --- | ---: | ---: | ---: |
| Tracked paths / staged source paths | 12,655 / 8,170 | 34,090 / 8,137 | 39,545 / 36,652 |
| Mapped files / districts / landmarks | 2,399 / 29 / 38 | 5,374 / 65 / 69 | Export unavailable |
| Staged test / other source omissions | 5,742 / 29 | 2,525 / 238 | Unmeasured |
| Export payload / overview parts / total parts | 11,384,526 B / 2 / 31 | 23,324,285 B / 4 / 78 | Export unavailable |
| Mapper / archive-to-preview / browser wall time (s) | 26.71 / 35.01 / 2.99 | 44.97 / 55.17 / 6.17 | 30.42 / 50.35 to failure / unmeasured |
| Case CPU (s) / peak charged memory (B) | 30.219 / 525,099,008 | 51.055 / 602,157,056 | 37.193 / 827,289,600 |
| Loopback ready at 390 / 1280 px (ms) | 495 / 503 | 1,902 / 1,912 | Unmeasured |
| Framed payload SHA-256 | `aa4ba682f2577621ce1d62cd337b88e89531a085c8eb22ad179d577eeae55a10` | `44420fb296e7134a8a9d25c5c785b965f5a2fac23e35530a986bc653b99e2f58` | Export unavailable |

Magpie and T3 Code reproduced the `e379ad0` payload hashes and omission breakdowns above. The browser verified the omission text and zero startup district requests at both widths. Each landmark route used two taps or clicks and each search route used two taps or clicks plus text entry. The probe waited for the exact district and file detail headings. The timing covers runner loopback only. [Measurement job][third-job]

| Verified route | Named file | Interaction at 390 / 1280 px (ms) |
| --- | --- | ---: |
| Magpie landmark in `update & cli` | `build/assetpack/main.go` | 357 / 226 |
| Magpie non-landmark search | `internal/access/account_groups.go` | 217 / 271 |
| T3 Code landmark in `mobile & features` | `apps/mobile/src/i18n/messages.ts` | 317 / 288 |
| T3 Code non-landmark search | `apps/marketing/src/pages/.well-known/security.txt.ts` | 393 / 382 |

Orca passed the 40,000-entry admission check again. The pinned inventory contained 36,716 eligible entries and 170,603,146 eligible bytes. After excluding 21 config source paths, staging verified 36,652 source paths and 43 resolver metadata files. The last approved mapper diagnostics showed 18 Python files and 28 Rust files enumerated, parsed and resolved. The mapper then returned exit 1 before any TypeScript, graph or export diagnostic. The underlying error and mapped omissions remain unknown. Orca produced no validated export or browser timing. The bounded run used 129.281 CPU-seconds in 156 wall seconds and peaked at 873,512,960 charged bytes, with zero cgroup OOM kills. The last observed tmpfs allocation at layout was 4,947,968 bytes for Magpie and 15,007,744 for T3 Code. A later tmpfs peak was unmeasured. [Measurement job][third-job]

[third-code]: https://github.com/onsager-ai/tolmap/commit/d660d16b8e96bee578bbec48b773689d19d6c4a6
[third-job]: https://github.com/onsager-ai/tolmap/actions/runs/47169441236/job/144478426468
[third-workflow]: https://github.com/onsager-ai/tolmap/blob/d660d16b8e96bee578bbec48b773689d19d6c4a6/.github/workflows/public-map-measurement.yml
[third-offline]: https://github.com/onsager-ai/tolmap/actions/runs/47169441176
[third-fixture]: https://github.com/onsager-ai/tolmap/actions/runs/47169441322

[baseline]: https://github.com/onsager-ai/tolmap/tree/3d5b1b944f89558f969ffc246106ca50a78ccbf4
[original]: https://github.com/onsager-ai/tolmap/actions/runs/47143035621/job/144383434356
[job]: https://github.com/onsager-ai/tolmap/actions/runs/47148021674/job/144401359321
[workflow]: https://github.com/onsager-ai/tolmap/blob/192c2bb3257dcc193d20f1ab8d23ed004778671d/.github/workflows/public-map-measurement.yml
[guards]: https://github.com/onsager-ai/tolmap/blob/192c2bb3257dcc193d20f1ab8d23ed004778671d/.github/measurement/run.sh
[patch]: https://github.com/onsager-ai/tolmap/blob/192c2bb3257dcc193d20f1ab8d23ed004778671d/.github/measurement/mapper-diagnostics.patch
[inventory]: https://github.com/onsager-ai/tolmap/blob/192c2bb3257dcc193d20f1ab8d23ed004778671d/.github/measurement/measure.py
[spool]: https://github.com/onsager-ai/tolmap/blob/c588b6ee783b4ab97b24f0485a8a152e3ac5de9b/src/symbols.rs#L219-L238
[filter]: https://github.com/onsager-ai/tolmap/blob/c588b6ee783b4ab97b24f0485a8a152e3ac5de9b/scripts/curated-maps/mapper.py#L78-L88
[magpie]: https://github.com/yetone/magpie/commit/7c6d09f5c39baec0f49bf0eb518afc6824315456
[t3code]: https://github.com/pingdotgg/t3code/commit/4b8199987cb63f82912b8f3dbe9de6a96cdb057b
[fix-job]: https://github.com/onsager-ai/tolmap/actions/runs/47153429527/job/144420841451
[compile-run]: https://github.com/onsager-ai/tolmap/actions/runs/47152631585
