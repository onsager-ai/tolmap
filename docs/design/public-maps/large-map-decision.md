# Public maps decision for December 4

**Keep the current caps and locate the write that hit the file limit.** Both large-repository attempts reached the mapper and stopped before producing a validated map. The withdrawal drill is pending owner authorization in the December 4 digest.

## What the CI run measured

The public standard runner used `t3/public-ci-map-measurement` at `3d5b1b944f89558f969ffc246106ca50a78ccbf4`, with reviewed mapper B `c588b6e` and viewer C `3dd4e95`. Wall and CPU time below cover eligibility, acquisition, staging and the failed mapper. CPU is cgroup usage and max RSS is from GNU `time`. [CI job][ci] · [Workflow and pins][workflow]

| Pinned repository | Verified staging | Wall / CPU | Mapper wall | Max RSS / cgroup peak |
| --- | --- | --- | --- | --- |
| [Magpie `7c6d09f`][magpie] | 8,170 source + 3 `go.mod` | 14.37 s / 7.369 CPU-s | 4.90 s | 80,996 KiB / 284 MiB |
| [T3 Code `4b81999`][t3] | 8,134 source + 45 tsconfig files | 12.76 s / 7.371 CPU-s | 3.18 s | 76,252 KiB / 352 MiB |

Both mappers exited with `SIGXFSZ` (153). The 20 MiB per-file limit covers scratch files and the exported stdout file. The log leaves the triggering write and stage unknown. Output size, successful map and refresh cost, and find-a-file usability at 390 and 1280 px remain unmeasured. [Orca `5c10df1`][orca] was gated on both cases passing. The bounded measurement spent 28 s wall and 14.945 CPU-s in aggregate, with a 357 MiB cgroup peak and zero OOM events. One-minute runner load moved from 1.75 to 1.52 on four vCPUs under a one-CPU job quota. These figures cover the failed measurement and exclude runner setup and builds. [CI job][ci] · [Job limits and sequencing][runner]

## Why T3 Code staged 8,134 of 28,557 candidates

The pinned CI walk reproduced the earlier 28,557 count before path filtering. It streamed the verified Git tree and saw 34,090 entries, including 18 symlinks and two submodule pointers. It counted regular blobs in modes `100644` and `100755` with `.py`, `.go`, `.ts`, `.tsx` or `.rs`, plus `go.mod` and `tsconfig*.json` metadata. All four supported languages were eligible. The walk finished within the 100,000-entry scan bound, with 28,959 candidates including metadata (225.2 MiB) against T3 Code’s 36,000-file / 300 MiB admission bounds. [CI inventory][ci] · [Pinned harness][inventory] · [Mapper predicates][filters]

The staging rules exclude dot-prefixed path components, `setup.py` and basenames containing `.config.`. CI counted 28,533 TypeScript-family, 13 Python and 11 Rust files before those rules, then verified 8,120 TypeScript-family, 3 Python and 11 Rust files. That accounts for all 20,423 excluded source candidates. Tsconfig metadata fell from 402 to 45. The log combines TS and TSX and gives no breakdown by path predicate. Agreement with the earlier listing is at the count level. Extraction and map coverage remain unknown. [CI inventory][ci] · [Mapper predicates][filters]

## Next decision and withdrawal

- **Diagnose under the same guards.** Estimate 2–4 hours for per-stage byte counters and a synthetic write at the cap, since the current exit signal gives no file or stage. If scratch triggered it, reduce scratch writes. If export triggered it, assess bounded packaging or chunking. Estimate 1–2 days for the applicable follow-up. Both are uncalibrated wall-clock estimates. Retain the sandbox, 10 CPU-minute and 2 GiB job guards and current file cap. Reassess per-repo caps, hierarchy and find-a-file after the evidence. The target is $0 for public standard CI and free static Pages, with zero Workers, R2 or Functions usage. Pages allows 25 MiB per asset and 20,000 files per free site. [GitHub billing][billing] · [Pages limits][limits] · [Static requests][pricing]
- **Withdraw on demand.** Exclude the repo from the publishable set, deploy the replacement, then delete every superseded deployment containing it, including deployments with aliases. Gate direct `pages.dev` access by redirecting the production hostname to the custom domain and restricting preview and hash URLs through Access. Purge the affected custom-domain URLs or prefixes. Verify withdrawn routes, path variants, assets and old deployment URLs no longer serve the map, and verify retained maps still load. [Deployment deletion][delete] · [Preview access][preview] · [Production redirect][redirect] · [Cache purge][purge]
- **Check eligibility daily.** Short cache headers limit cache freshness. If the curator is down for N days, Pages can still serve the last deployed files from origin throughout that outage. An external check every 15 minutes with 30 minutes of grace would target detection within 45 minutes of a missed daily due time. No monitor is in place, and alert delivery and acknowledgment have no guarantee. The live drill would test withdrawal and retained-map checks after owner authorization. [Pages headers][headers] · [Deployment retention][limits]

[ci]: https://github.com/onsager-ai/tolmap/actions/runs/47143035621/job/144383434356
[workflow]: https://github.com/onsager-ai/tolmap/blob/3d5b1b944f89558f969ffc246106ca50a78ccbf4/.github/workflows/public-map-measurement.yml
[inventory]: https://github.com/onsager-ai/tolmap/blob/3d5b1b944f89558f969ffc246106ca50a78ccbf4/.github/measurement/measure.py#L90-L135
[runner]: https://github.com/onsager-ai/tolmap/blob/3d5b1b944f89558f969ffc246106ca50a78ccbf4/.github/measurement/run.sh
[filters]: https://github.com/onsager-ai/tolmap/blob/c588b6ee783b4ab97b24f0485a8a152e3ac5de9b/scripts/curated-maps/mapper.py#L19-L107
[magpie]: https://github.com/yetone/magpie/commit/7c6d09f5c39baec0f49bf0eb518afc6824315456
[t3]: https://github.com/pingdotgg/t3code/commit/4b8199987cb63f82912b8f3dbe9de6a96cdb057b
[orca]: https://github.com/stablyai/orca/commit/5c10df158dcaec633db63dac91eca93439369bca
[billing]: https://docs.github.com/en/actions/concepts/billing-and-usage
[limits]: https://developers.cloudflare.com/pages/platform/limits/
[pricing]: https://developers.cloudflare.com/pages/functions/pricing/
[delete]: https://developers.cloudflare.com/api/resources/pages/subresources/projects/subresources/deployments/methods/delete/
[preview]: https://developers.cloudflare.com/pages/configuration/preview-deployments/#customize-preview-deployments-access
[redirect]: https://developers.cloudflare.com/pages/how-to/redirect-to-custom-domain/
[purge]: https://developers.cloudflare.com/cache/how-to/purge-cache/
[headers]: https://developers.cloudflare.com/pages/configuration/headers/
