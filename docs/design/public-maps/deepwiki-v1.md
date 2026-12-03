# Tolmap public maps v1 · December 4, 2026

**Start with Tolmap, small developer tools and the measured Magpie and T3 Code pins.** Use an edge Worker to deliver a small first view and let readers find a file by path, district or landmark.

**DeepWiki** uses `deepwiki.com/<owner>/<repo>`. Its directory searches repositories. Wiki pages offer a topic tree, generated diagrams and GitHub line citations, including T3 Code's event-sourcing architecture, Magpie's gateway and Orca's worktree UI. Public Ask Devin and the MCP offer repository Q&A. Advanced code search is documented for the Devin app. [Directory][deepwiki] · [T3 Code][dw-t3] · [Magpie][dw-magpie] · [Orca][dw-orca] · [Devin docs][dw-docs] · [Public MCP][dw-mcp]

**Freshness and withdrawal.** DeepWiki shows the indexed date and commit, accepts public repo submissions, offers email-gated refresh and documents auto-refresh for README badges. General refresh timing is unverified. Its tracker has removal requests and Cognition documents robots.txt for training and Devin-query crawlers. A repo opt-out marker, takedown timeline, cache deletion and reindex-prevention guarantees remain unverified. [Observed T3 Code page][dw-t3] · [Cognition README][dw-readme] · [Crawling policy][dw-bot] · [Removal requests][dw-removal]

**Tolmap** also links to a pinned commit. CI opened a district landmark and an exact non-landmark file at 390 and 1280 px, labeled tests and loaded zero district symbol chunks at startup. Direct file and spatial navigation complement DeepWiki's topic-oriented explanations. Tolmap documents a root opt-out marker and stable-ID revocation. The live withdrawal drill is pending. [Tolmap browser assertions][browser] · [Measured CI][ci] · [Curator procedure][curator]

## Scope and delivery

**Pilot queue.** Start with Tolmap, Aider and ripgrep under the routine source intake limits, alongside the separate measured pins for Magpie (8,141 mapped files and 5,742 tests) and T3 Code (7,899 mapped files and 2,525 tests). Of 20 pinned candidates, 12 fit the routine intake limits on paper, two use the separately approved pinned release intake, and six exceed routine intake and remain on hold. The routine allowlist starts empty. Orca stays on hold under every design. Its receiver refused the export at ≥68,097,188 bytes (68.10 MB, 64.94 MiB) and ≥71 parts. The 169.68 s run ended at refusal and audit. None of the serving options changes the 64 MiB export limit. [Twenty pinned candidates and size estimates][evidence] · [Orca CI][orca] · [Curator intake][curator] · [Pinned release][release]

**Refresh.** Use standard public GitHub runners for **$0** in runner fees. Check pins and eligibility daily (for example 03:41 UTC). Queue changed pins oldest first in one persistent ledger. Unchanged pins use zero map jobs. Each stable repository ID gets one attempt per UTC day and the curator gets four globally, including failures. Four 300 s receivers allow up to 20 minutes of receiver time per day, plus acquisition, validation and CI overhead. All 20 changed pins would take at least five quota days even after clearing intake limits. The two-map job took 17m10s including build and browser. Its guarded block took 197 s, and cold acquisition to preview took 103.276 s and 76.294 s per map. [Curator procedure][curator] · [Measured CI][ci] · [GitHub billing][billing] · [Schedule behavior][schedule]

## Serve a small map first

**Recommend private R2 behind the edge Worker.** Send district shapes first, then fetch search and district slices on demand. A fresh admission lookup before cached data adds latency, but avoids an origin trip and keeps map data outside historical frontend releases. Start within shared free allowances. Paid and overages require owner approval. [Design, cost and withdrawal evidence][evidence]

| Frontend always Workers Static Assets | Cold phone first usable, estimated | Monthly USD at 1k / 100k / 1M views |
| --- | --- | --- |
| Edge Worker + private R2 | ~1–2.4 s with a slim first view. A future larger map could use bounded slices. | $0 / $0 / $5 where allowances are available |
| Own-host API behind Cloudflare | ~1.2–3 s with a slim view. A larger map would also need origin capacity. | $0 on confirmed spare capacity or ~$6 fixed at each volume |
| Static maps + search-only Worker | The full static overview still transfers. A larger map needs a smaller or lazy-loaded overview. | $0 / $0 / $0 within daily limits, $5 if Paid is needed |

For Orca, all three need a validated export and an owner decision on admission. Judge visitor fit by first-view, search and district bytes plus browser CPU and memory. Judge corpus fit separately by storage, index size, retention and successful bounded refresh. [Orca by design][evidence]

**Visitor targets.** Use p75 at 390 px on slow 4G for cold navigation to a usable map **<1.5 s**, last keystroke to a selectable file result **<200 ms**, and district tap to readable details **<300 ms**. Record 1280 px broadband, warm browser and edge hit/miss cohorts separately. A 150 ms RTT plus 10 KB on 1.6 Mb/s already takes ~200 ms. The calibrated loopback run yielded **0/8 visitor rows**. Wire bytes, visitor timings and measured target comparisons are unavailable. [Measured static sizes and estimated backend timings][evidence]

**Open item.** Chromium aborted six Magpie overview parts before visitor sampling. Cause unknown. Recheck once a backend serves the map. [Visitor CI][visitor]

**Hosting and withdrawal.** Workers and Pages offer free direct static requests, 25 MiB per asset and 20,000 files on Free. Workers Paid allows 100,000 per version. Cache locality can change latency. Payload shape, compression and browser reuse determine transfer. Disable alternate Worker URLs, remove the active map and versioned data, purge caches, and verify affected paths and a control map in Fleet's live drill. [Hosting limits][cf-workers] · [Pages limits][cf-pages] · [Withdrawal steps and open checks][evidence]

[deepwiki]: https://deepwiki.com/
[dw-t3]: https://deepwiki.com/pingdotgg/t3code
[dw-magpie]: https://deepwiki.com/yetone/magpie
[dw-orca]: https://deepwiki.com/stablyai/orca
[dw-docs]: https://docs.devin.ai/work-with-devin/deepwiki
[dw-mcp]: https://docs.devin.ai/work-with-devin/deepwiki-mcp
[dw-readme]: https://github.com/CognitionAI/deepwiki#readme-badge
[dw-bot]: https://cognition.com/legal/bot-policy
[dw-removal]: https://github.com/CognitionAI/deepwiki/issues?q=is%3Aissue+remove
[browser]: https://github.com/onsager-ai/tolmap/blob/c4156772b374dcfe9abf3a90f16bf773a7c96204/.github/measurement/browser.mjs
[ci]: https://github.com/onsager-ai/tolmap/actions/runs/47214149033
[curator]: https://github.com/onsager-ai/tolmap/blob/1a83dff5500469b3186cdc35d312917927db9df3/docs/design/public-maps/curation.md
[billing]: https://docs.github.com/en/actions/concepts/billing-and-usage
[schedule]: https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule
[release]: https://github.com/onsager-ai/tolmap/blob/e05c01a92a62d056558b546d6b6bf617a6819b3d/docs/design/public-maps/curation.md#pinned-v1-publish-preparation
[evidence]: deepwiki-v1-evidence.md
[cf-workers]: https://developers.cloudflare.com/workers/platform/limits/#static-assets
[cf-pages]: https://developers.cloudflare.com/pages/platform/limits/
[orca]: https://github.com/onsager-ai/tolmap/actions/runs/47221531283/job/144664743224
[visitor]: https://github.com/onsager-ai/tolmap/actions/runs/47227077075/job/144684101420
