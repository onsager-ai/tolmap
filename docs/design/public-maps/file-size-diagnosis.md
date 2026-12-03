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

For integration, the code uses reviewed mapper B `c588b6e` and leaves viewer C `3dd4e95` pinned in the measurement workflow. Pick up the fix commit on the reviewed integration base. The branch also includes the temporary diagnostic workflow descended from `192c2bb`.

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
