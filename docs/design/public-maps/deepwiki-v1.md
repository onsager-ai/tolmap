# Tolmap public maps v1 · December 4, 2026

**Start with Tolmap, a few small developer tools and the two measured agent harnesses.** Use the short GitHub-shaped route and make the reason to visit concrete: find a file by path, then see its district, neighbors and symbols. Keep Orca and larger tools in the queue until their pins clear the export and refresh checks and have an approved intake path.

**DeepWiki already covers these users.** At `deepwiki.com/<owner>/<repo>`, the home search finds repositories, and a wiki has a topic tree, generated explanations and diagrams, and links into GitHub source lines. Public Ask Devin answers repository questions. The public MCP offers wiki structure, contents and Q&A. Advanced code search is documented for Ask Devin in the Devin app. Indexed examples include T3 Code's event-sourcing architecture, Magpie's gateway, Orca's worktree UI, and the Codex, OpenCode and Aider internals. [Directory][deepwiki] · [T3 Code][dw-t3] · [Magpie][dw-magpie] · [Orca][dw-orca] · [Devin docs][dw-docs] · [Public MCP][dw-mcp]

**Freshness and withdrawal.** DeepWiki shows an indexed date and commit (T3 Code Nov 24, Magpie Nov 18, Orca Nov 24 in the observed pages). Its UI offers email-gated refresh, Devin documents public URL submission, and Cognition says README badges trigger auto-refresh. The general public refresh interval and any service guarantee are unverified. Cognition publishes robots.txt controls for model-training and Devin-query crawling. Its tracker contains removal requests. A GitHub repository opt-out marker, takedown SLA and cache deletion or reindex-prevention guarantees remain unverified. [Observed T3 Code page][dw-t3] · [Cognition README][dw-readme] · [Crawling policy][dw-bot] · [Removal requests][dw-removal]

**Where Tolmap earns the click.** Both products show the source commit and link to GitHub. DeepWiki also cites individual lines. Tolmap's measured browser path opens a district landmark and an exact, non-landmark file at 390 and 1280 px, labels mapped test files, and loads no district symbol data at startup on either measured map. That supplies direct file and spatial navigation alongside DeepWiki's topic-oriented explanations and Q&A. Tolmap also documents a root opt-out marker, stable-ID revocation and removal of retained deployments, with live withdrawal verification still a launch gate. [Tolmap browser assertions][browser] · [Measured CI][ci] · [Curator procedure][curator]

## Proposed repository list

All counts are at the linked commits. **Files** means regular tracked blobs. **Source** shows supported extensions before and after the tests-included staging filters. After filtering, this is a ceiling on inputs that can become map files. The payload and cold time columns use measured values where marked. [Pins, licenses, DeepWiki checks and estimate method](deepwiki-v1-evidence.md)

| Repository and pin | Files | Source | Map MiB / cold s | Queue |
| --- | ---: | ---: | ---: | --- |
| [onsager-ai/tolmap](https://github.com/onsager-ai/tolmap/commit/1a83dff5500469b3186cdc35d312917927db9df3) | 1,535 | 461 → 458 | ~1.1–1.8 / 8–27 | Pilot |
| [Aider-AI/aider](https://github.com/Aider-AI/aider/commit/5dc9490bb35f9729ef2c95d00a19ccd30c26339c) | 685 | 151 → 151 | ~0.36–0.60 / 6–23 | Pilot |
| [BurntSushi/ripgrep](https://github.com/BurntSushi/ripgrep/commit/3e85c6c148fdce38a99ceeb9d2780dc7b03b4a4f) | 230 | 105 → 105 | ~0.25–0.42 / 5–22 | Pilot |
| [yetone/magpie](https://github.com/yetone/magpie/commit/7c6d09f5c39baec0f49bf0eb518afc6824315456) | 12,655 | 8,170 → 8,170 | **20.59 / 103.276** | Pinned release |
| [pingdotgg/t3code](https://github.com/pingdotgg/t3code/commit/4b8199987cb63f82912b8f3dbe9de6a96cdb057b) | 34,070 | 28,557 → 8,137 | **31.21 / 76.294** | Pinned release |
| [onsager-ai/duhem](https://github.com/onsager-ai/duhem/commit/ac6729c6ca979063d44f86e7748405bf8681dcc1) | 769 | 417 → 416 | ~0.99–1.7 / 8–26 | Next |
| [onsager-ai/semon](https://github.com/onsager-ai/semon/commit/dabe44d4456480b2bbb8f683d2d694735060d630) | 920 | 395 → 395 | ~0.94–1.6 / 8–26 | Next |
| [onsager-ai/ostrom](https://github.com/onsager-ai/ostrom/commit/1f23548b87b7a3500491fca37c0ab3c48b48153a) | 319 | 207 → 207 | ~0.49–0.83 / 6–23 | Next |
| [onsager-ai/agent-workbench](https://github.com/onsager-ai/agent-workbench/commit/6a95942fb7e1840bcd1e16817789a133b5655a25) | 209 | 6 → 6 | ~0.01–0.02 / 5–21 | Next, sparse source |
| [ast-grep/ast-grep](https://github.com/ast-grep/ast-grep/commit/6af5cdc473fa838039a23a4b43819eaa9a610074) | 335 | 182 → 182 | ~0.43–0.73 / 6–23 | Next |
| [j178/prek](https://github.com/j178/prek/commit/4bd4560b9babfe9767c99153f18733cc2073b910) | 375 | 250 → 250 | ~0.60–1.0 / 7–24 | Next |
| [stablyai/orca](https://github.com/stablyai/orca/commit/5c10df158dcaec633db63dac91eca93439369bca) | 39,545 | 36,673 → 36,652 | >32 / 127.52 to refusal¹ | Hold, provisional |
| [openai/openai-agents-python](https://github.com/openai/openai-agents-python/commit/2c98a7a756b555cda601c986c1f00905b140f053) | 1,716 | 1,040 → 1,038 | ~2.5–4.2 / 13–35 | Hold, intake |
| [pydantic/pydantic-ai](https://github.com/pydantic/pydantic-ai/commit/aca91ff2c1d4e9cb87acbcb84810c7de396186e3) | 7,226 | 3,052 → 3,051 | ~7.3–12.2 / 29–63 | Hold, intake |
| [openai/codex](https://github.com/openai/codex/commit/0fce23f169002c1a4c81b8b5ee21aba831f8e523) | 10,727 | 7,355 → 7,354 | ~17.5–29.5 / 63–123 | Hold, intake |
| [anomalyco/opencode](https://github.com/anomalyco/opencode/commit/f7e9630ba7896c811dad0d20b3e080c8afcb94f8) | 15,839 | 8,951 → 8,924 | ~21.3–35.7 / 76–145 | Hold, intake |

Bold figures are measured. Magpie mapped 8,141 files (5,742 tests) and T3 Code mapped 7,899 (2,525 tests). Other ranges are low-confidence scenarios using the staged count as the map file ceiling. The approved budget is 64 MiB (67,108,864 bytes) and the cold refresh target is 300 s per map. The routine curator on main caps source intake at 1,000 blobs and 25 MiB before language and path filtering. The pinned release uses separate intake bounds. The production allowlist starts empty. [Curator procedure][curator] · [Pinned release procedure][release]

¹ Orca is provisional. The earlier mapper counted 33,297 files with its previous test policy and stopped at the 32 MiB export guard after 127.52 s. A separate tests-included run will establish the result against the approved cap. Its input has over four times as many staged files as either comparable pin. [Earlier Orca CI][orca-prior]

**Refresh budget.** Use standard runners in the public Tolmap repository for **$0** in GitHub Actions runner fees. Check eligibility and default-branch pins daily, off the hour (for example 03:17 UTC), and serialize changed pins through one persistent curator ledger, oldest first. Unchanged pins use zero mapping jobs. The existing limit is one attempt per stable repo ID per UTC day and four globally, including failures. At full load that means at most 20 minutes/day of the 300 s per-map refresh budget, plus setup, queue, verification and cleanup. Nine candidates fit the routine intake limits at these pins. Refreshing all nine takes at least three UTC quota days if all change. All 16 would take at least four even after resolving intake limits. The reference job took 17m10s including toolchain, builds, tests and browser work. The guarded two-map block took 197 s, with 103.276 s and 76.294 s from cold acquisition to preview. Schedule and persistent-runner wiring remain operator work. [Curator procedure][curator] · [Measured CI][ci] · [GitHub billing][billing] · [GitHub scheduled events][schedule]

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
[release]: https://github.com/onsager-ai/tolmap/blob/6155cbfb0ef18c753345150cd671430dc6aa807c/docs/design/public-maps/curation.md#pinned-v1-publish-preparation
[orca-prior]: https://github.com/onsager-ai/tolmap/actions/runs/47191906189/job/144559393661
