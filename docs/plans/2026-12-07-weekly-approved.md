# Tolmap weekly plan — 2026-12-07

Approved weekly goal: **Make owned repos easier to maintain and earn outside Tolmap user participation.** Week starting 2026-12-07. The mean of four capped KR fractions is **0.4625 / 1.0** (metric input status: unconfigured). This plan records acceptance cases and evidence; it does not claim new case acceptance.

The goal's next step set a deadline of 2026-12-09 23:59 UTC, which has passed. The live record still shows this week as current. Any work below is therefore a recorded remaining item, not a claim that the deadline moved.

## Key results

Each repository counts once per KR.

| KR | Current / target | Counting rule and remaining work |
| --- | --- | --- |
| KR1 — Reproducible findings across owned repos | 16 / 20 | Find up to four additional confirmed findings outside the existing 16, each with a source pin and reproduction. Existing next step: inspect the pinned audit scope across up to four owned repos outside the current set. |
| KR2 — Reviewed green merged fixes across owned repos | 7 / 15 | Count only after linking a finding, review, merged PR, and green CI in an eligible repo; each repo once. Follow up confirmed audit items in eligible owned repos outside the seven counted repos, then count each repo only after its finding, review, merged PR, and green CI are linked. |
| KR3 — Verified original findings gone on merged commits | 7 / 12 | Record a live phone and desktop result if verified. For each newly merged fix in an uncounted repo, replay the original finding at the exact merge SHA. |
| KR4 — Distinct outside human authors opening issues or PRs | 0 / 3 | Recheck public Tolmap issues and PRs opened since week start; verify outside human authorship, deduplicate by GitHub login, and attach each qualifying item URL. No qualifying outside author is currently recorded. |

The KR counts and current mean above are the live values. Prior evidence recorded as “already counted” remains excluded from additional counts.

## Tolmap performance acceptance cases

Large-repository viewer measurements use the publicly pinned map commit `4b8199987cb63f82912b8f3dbe9de6a96cdb057b` recorded in [PR #479](https://github.com/onsager-ai/tolmap/pull/479). The reference control had 66/74 passing gates and these eight failures. Preserve passing gates; use one cause per PR and exact-head Duhem QA before merge. These cases are not evidence of acceptance until the stated measurement is attached.

1. **PERF-1 — Phone cold startup task:** at most 200 ms; control 209 ms. Evidence: pinned run measurement and gate result.
2. **PERF-2 — Phone warm task:** at most 200 ms; control 263.89 ms. Evidence: pinned run measurement and gate result. PR #492 explicitly records that its matched benchmark ended before producing a score; the target and preservation of the 66 passing gates remain unverified. Keep its stated rollback trigger: revert if Duhem observes user-visible slowness in the next regular phone journey after merge.
3. **PERF-3 — 1440 px desktop warm task:** at most 200 ms; control 240.66 ms. Evidence: pinned run measurement and gate result.
4. **PERF-4 — 1280 px desktop gesture FPS:** at least 50 FPS; control 41.6 FPS. Evidence: pinned run measurement and gate result.
5. **PERF-5 — 1280 px desktop warm-pan FPS:** at least 50 FPS; control 42.7 FPS. Evidence: pinned run measurement and gate result.
6. **PERF-6 — 1440 px desktop gesture FPS:** at least 50 FPS; control 41.2 FPS. Evidence: pinned run measurement and gate result.
7. **PERF-7 — 1440 px desktop warm-pan FPS:** at least 50 FPS; control 41.2 FPS. Evidence: pinned run measurement and gate result.
8. **PERF-8 — 1440 px desktop frames over 50 ms:** below 5%; control 5.11%. Evidence: pinned run measurement and gate result.

Hover work is deferred; #491 is closed. #479 is closed unmerged, and its replacement gate remains paused.

## Held and future cases

#463 is parked as a reference after the independent review found incorrect freshness and interruption states. Current status behavior stays in place. Close #463 when a replacement implementation PR opens.

9. **MAP-FRESHNESS — Freshness and interruption contract (decision 3484):** after the viewer priority work, write a short contract that defines freshness as a timestamped observation and derives interruption from a consistent reread after acquiring the lock. Obtain Brooks review on the contract before implementing it in a replacement PR.
10. **MAP-463-A — Reconnect refetch (decision 3474):** define and verify when a pinned snapshot refreshes its freshness observation after reconnect. This remains a separate future case.
11. **MAP-463-B — Attempt attribution (decision 3474):** specify and verify how an indexing attempt is attributed to the commit it targeted. This remains a separate future case, with the persisted format undecided.

## Plan governance

This plan follows the approved-plan and CODEOWNERS policy (owner decision 3342, Dec 9). Review changes against the pinned plan commit. A reviewer must record every removed or narrowed line in a Contract Delta and cite the owner reversal for each; without those citations the review fails. Route any narrowing to Coase. A 0.x.0 release must list every acceptance case with evidence or an owner-approved deferral; otherwise ship as a patch release. Package, CI, and release checks do not count toward a KR.
