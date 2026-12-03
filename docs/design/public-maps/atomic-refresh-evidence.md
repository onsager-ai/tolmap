# Atomic curator withdrawal and refresh evidence

The measurement candidate is `ad852e780dcd09da1a452c0ac62a75253b90faaf` on `t3/curated-atomic-refresh-retry`, based on `aa81b71bf76da6200f259142bd2bda0e2f23b2f9`. The workflow uses the push branch and checks out the event SHA anonymously. The workflow file at the measured head has SHA-256 `67fe95b4a41bc48f6d3b1de098865b9e15b48895b03df45cd6ad5ec598fbf666`. [Candidate](https://github.com/onsager-ai/tolmap/commit/ad852e780dcd09da1a452c0ac62a75253b90faaf) · [CI job][job] · [Workflow][workflow]

The previous exact-head job passed the Rust and deterministic sandbox gates, then stopped at the stale corrupt-bundle assertion. Actual staging raised `mapper.Refused: symbols do not match map districts` during candidate assembly. Browser setup, public eligibility checks, and corpus measurements were skipped on that head. [Previous job](https://github.com/onsager-ai/tolmap/actions/runs/47181402243/job/144521367392)

The guarded public Actions job uses the standard hosted Ubuntu runner with expected incremental cost of $0. The measurement driver has one CPU, a 598-second deadline and one-second kill window, 2 GiB charged memory, and no swap. The offline mapper side retains its 60 CPU-seconds and 256 MiB address-space limits, 20 MiB per file, 32 MiB aggregate scratch and export, and parts of at most 1 MiB. The built-in read-only token is confined to the public eligibility check and the Git acquisition is anonymous. Generated maps, corpus checkouts, and screenshots stay on the runner. The production allowlist was empty. [Workflow][workflow] · [Measurement driver](https://github.com/onsager-ai/tolmap/blob/ad852e780dcd09da1a452c0ac62a75253b90faaf/.github/measurement/run.sh)

## Exact-head gates

The December 3 UTC run concluded at 19:33:21. Rust format, Clippy, release tests and build, generated bindings, Bubblewrap setup, deterministic mapping, same-pin migration and withdrawal, TypeScript, Chromium setup, and pinned repository eligibility passed. Offline parity passed for Flask at 24/24 files and HTTPX at 23/23, both with modularity delta 0.0000. GitHub reported zero uploaded artifacts. [CI job][job] · [Artifact inventory](https://api.github.com/repos/onsager-ai/tolmap/actions/runs/47183342506/artifacts)

The refresh suite covered refusal of a corrupt current bundle with identical last-good site bytes. It exercised real CLI refresh after SIGKILL immediately before and after exchange, restoring eligibility between attempts. The staged route and catalog row disappeared before refresh hit a same-day quota refusal or saved a new private snapshot. The retained unversioned map bytes were identical. The static suite separately exercised stage, refresh and revoke across both boundaries, and the original Flask viewer opened `src/flask/app.py` at 390 and 1280 px after withdrawal of the Tolmap page and its old chunk URLs. [CI job][job]

The pinned Tolmap viewer drew the dashed incoming `main.rs::main` reference after a touch or click on `polyglot.rs::run` in both load orders at 390 and 1280 px. The source-first case held the target descriptor until the source card was hit-testable after zoom. The target-first case held the source descriptor until selection and confirmed the line appeared only once the source arrived. The adapter retained its independent checks for `schema.rs::symbol_edge_kinds` in both orders. The browser also verified the overview, district, file and symbol cards, landmark navigation at 390, 728 and 1280 px, and desktop activation from the keyboard. [CI job][job]

## Pinned corpus measurements

| Measurement | Magpie `7c6d09f` | T3 Code `4b81999` | Orca `5c10df1` |
| --- | ---: | ---: | ---: |
| Candidate / excluded before staging / staged source files | 8,170 / 0 / 8,170 | 28,557 / 20,420 / 8,137 | 36,673 / 21 / 36,652 |
| Mapped files / districts / landmarks | 2,399 / 29 / 38 | 5,374 / 65 / 69 | No export |
| Staged test / other / generated omissions | 5,742 / 29 / 0 | 2,525 / 238 / 0 | Unmeasured |
| Payload / overview bytes | 9,456,379 / 1,838,909 | 23,128,868 / 4,150,251 | Unmeasured |
| Total / overview parts | 31 / 2 | 78 / 4 | Unmeasured |
| Last observed mapper scratch at layout (bytes) | 4,947,968 | 15,007,744 | Unmeasured |
| Archive to preview or failure / mapper launcher / browser (s) | 32.74 / 25.13 / 6.15 | 51.34 / 42.39 / 5.26 | 45.67 / 28.21 / skipped |
| Case CPU seconds / peak charged bytes | 28.137 / 524,795,904 | 47.672 / 602,734,592 | 33.682 / 827,834,368 |
| Browser ready at 390 / 1280 px (ms) | 421 / 481 | 1,588 / 1,607 | Skipped |
| Framed payload SHA-256 | `c774e0c93a083d5ae26ca77e0b9b2fcb76063d8f1c3db990e0d06333833ebe09` | `4d62830718fd8694a4a469e6319e0b867d6b80c8d211ad084766e66ef17e6913` | No export |

Magpie's other staged omissions were 28 third-party files and one test-data file. T3 Code's were 215 fixture files, 12 vendor files, one example, and 10 TypeScript declarations. Both browsers confirmed those omission counts at both widths and recorded zero district requests at startup. The largest part was 1,048,576 bytes for each successful export. Static viewer assets were 391,061 bytes raw and 103,798 bytes with gzip level 6. [CI job][job]

| Verified path | Named target | 390 / 1280 px interaction (ms) |
| --- | --- | ---: |
| Magpie landmark in `update & cli` | `build/assetpack/main.go` | 271 / 202 |
| Magpie exact file search | `internal/access/account_groups.go` | 284 / 235 |
| T3 Code landmark in `mobile & features` | `apps/mobile/src/i18n/messages.ts` | 305 / 264 |
| T3 Code exact file search | `apps/marketing/src/pages/.well-known/security.txt.ts` | 309 / 308 |

Landmark routes took two taps or clicks. Search took two taps or clicks plus text entry. The browser measured loopback timings with exact file-detail headings. [CI job][job]

Orca passed admission and staging. The mapper resolved 18 Python files and 28 Rust files and reported `language=ts step=parse status=storage_full` before TypeScript resolution or export. The measured sandbox has a 32 MiB writable tmpfs, and the parse path writes the symbol spool there. The log reports the OS error kind. It gives no failing allocation size, exact write or failure-time scratch occupancy. Case charged-memory peak was 827,834,368 bytes with zero OOM kills. The full guarded block used 118.151 CPU-seconds in 142 wall seconds and peaked at 874,422,272 charged bytes, with zero OOM kills. Orca's failure was the only red step. It reproduced the phase observed on the older source-owned head. This run ended after the single guarded attempt. [CI job][job] · [Earlier run](https://github.com/onsager-ai/tolmap/actions/runs/47178029829/job/144509199933)

Live Pages withdrawal, historical deployment deletion and cache purge remain unverified. The measurements and both viewer generations used loopback on the runner. [CI job][job]

[job]: https://github.com/onsager-ai/tolmap/actions/runs/47183342506/job/144528354224
[workflow]: https://github.com/onsager-ai/tolmap/blob/ad852e780dcd09da1a452c0ac62a75253b90faaf/.github/workflows/public-map-measurement.yml
