# Tolmap rolling outcome plan — 2026-12-13

This plan supersedes the [Dec 7 approved weekly plan](2026-12-07-weekly-approved.md) at commit `9c664410e5b05d42065ae775124bd60b46b9ae30`. It applies the Dec 13 capital-intent direction for objectives and key results, carries forward the recovery milestones from decisions 3520 and 3792, and follows the approved-plan policy in decision 3342.

Score each stretch key result (KR) from 0 at baseline to 1 at target. Report missing or stale evidence as `unknown`. Report committed acceptance separately, with a binary result for each case and a record of whether independent evidence arrived by its deadline. Dates below use UTC, with January dates in 2027 and December dates in 2026.

## Objective 1 — Own-repo maintainability stays verified and large-repo viewing meets acceptance on time

Primary capital is delivery capability. Organization target O4. Portfolio objective P1.

### KR1.1 — Independently verified maintainability defects stay fixed on main across owned repositories

Count each repository once from the frozen Dec 7 maintainability audit set. The baseline is **7 repositories** where the original defect was verified gone as of Dec 10. The carried recovery milestone is **12 distinct repositories by Dec 17 23:59 UTC** under decision 3520. The stretch score is `(verified - 7) / 5`, capped to the range `[0, 1]`. Report any follow-up through Dec 20 23:59 UTC separately from the Dec 17 score.

The first signal is at least **one additional, previously uncounted repository by Dec 15 23:59 UTC**. Count it after an independent replay of the original defect at the exact merge SHA confirms the fix with green CI and no regression. Keep the audit source pin, the finding, the review, the merge SHA, the CI result, and the replay receipt together. Record live phone and desktop results where verified. Previously counted evidence adds zero to movement.

The bet is that replaying the original defect on the merged commit will distinguish durable fixes from patches that pass review and CI alone. Progress depends on eligible fixes reaching main with enough time for independent replay. For Tolmap-authored fixes in Tolmap-owned repositories, submit the exact-SHA replay request to independent QA 4–6 hours before the Dec 17 cutoff. The author cannot verify their own fix. For fixes in other repositories, use an independent reviewer or replay receipt from the owning team, or independent QA. Preserve test and linter requirements.

### KR1.2 — Large-repository viewer performance and memory gates pass on the pinned fixture

Use the fixture commit `4b8199987cb63f82912b8f3dbe9de6a96cdb057b` recorded in [PR #479](https://github.com/onsager-ai/tolmap/pull/479). Measure matched gates passed out of 74 on the exact head with at least 90% CPU idle, using the locked gate set from decision 3176. The baseline is **66 / 74** on `5731a023`. The eight failures are `PERF-1` through `PERF-8`. The matched benchmark for PR #492 ended before producing a score, so movement at `a8cb26c` is `unknown` until the next clean run.

The target is **74 / 74 by Dec 20 23:59 UTC**, with zero regressions across the 66 gates that passed at baseline. The stretch score is `(passed - 66) / 8`, capped to `[0, 1]`, and is zero if any baseline-passing gate regresses. The first signal is due **Dec 15 23:59 UTC** and covers PR #494 for `PERF-1` and PR #492 for `PERF-2`.

Use one cause per PR and independent exact-head QA before merge under decision 3199. Keep the app budgets locked unless a change is approved. Preserve zero startup-progress gap frames, phone zoom RSS below 300 MB, and all eight Fit Map / five-cycle retention gates. Stop after three CI failures on a PR. Revert PR #492 if independent QA observes user-visible slowness in the next regular phone journey after merge.

Hover work stays deferred, with #491 closed. PR #479 closed unmerged and its replacement gate stays paused.

### KR1.3 — Due Tolmap acceptance cases pass on time

This is direct committed acceptance for O4. Measure the share of due cases with independent QA or architecture review evidence of PASS by their pinned deadline. The original Dec 9 23:59 UTC deadline remains on record at **0% (0 / 8)**.

The rolling window runs from **Dec 14 00:00 UTC through Dec 27 23:59 UTC**. The target is **at least 90% on time**, which requires **9 / 9** committed cases. For each performance case, attach the pinned run measurement and gate result.

| Case | Acceptance threshold and control | Deadline (UTC) |
| --- | --- | --- |
| `PERF-1` | Phone cold startup task ≤ 200 ms. Control 209 ms. | Dec 15 23:59 |
| `PERF-2` | Phone warm task ≤ 200 ms. Control 263.89 ms. Include verification of PR #492. | Dec 16 23:59 |
| `PERF-3` | 1440 px desktop warm task ≤ 200 ms. Control 240.66 ms. | Dec 20 23:59 |
| `PERF-4` | 1280 px desktop gesture ≥ 50 FPS. Control 41.6 FPS. | Dec 20 23:59 |
| `PERF-5` | 1280 px desktop warm-pan ≥ 50 FPS. Control 42.7 FPS. | Dec 20 23:59 |
| `PERF-6` | 1440 px desktop gesture ≥ 50 FPS. Control 41.2 FPS. | Dec 20 23:59 |
| `PERF-7` | 1440 px desktop warm-pan ≥ 50 FPS. Control 41.2 FPS. | Dec 20 23:59 |
| `PERF-8` | Fewer than 5% of 1440 px desktop frames exceed 50 ms. Control 5.11%. | Dec 20 23:59 |
| `MAP-FRESHNESS` | After viewer priority work, write the freshness and interruption contract. Define freshness as a timestamped observation and derive interruption from a consistent reread after acquiring the lock. Obtain architecture review of the contract before implementation and open the replacement implementation PR that closes #463 (decision 3484). | Dec 27 23:59 |

Decision 3474 carries two future cases without due dates:

- **`MAP-463-A` — Reconnect refetch.** Define and verify when a pinned snapshot refreshes its freshness observation after reconnect.
- **`MAP-463-B` — Attempt attribution.** Specify and verify how an indexing attempt is attributed to its target commit. The persisted format remains undecided.

PR #463 is parked as a reference after independent review found incorrect freshness and interruption states. Keep current status behavior and close #463 when the replacement implementation PR opens.

## Objective 2 — Earn independent outside developer use and substantive feedback on Tolmap

Primary capital is reputation. Organization target O3. Portfolio objective P4.

| Checkpoint | Deadline (UTC) |
| --- | --- |
| Interim baseline recheck | Dec 18 23:59 |
| Submit the public demo and launch for approval after `PERF-1` through `PERF-8` closeout and rollout | Dec 22 23:59 |
| 14-day first-signal read | Jan 5 23:59 |
| 30-day observation read | Jan 21 23:59 |

Report on these fixed dates even if launch slips. Deduplicate every qualifying external outcome in the organization’s shared O3 outcome ledger so joint launches receive credit once.

### KR2.1 — Distinct outside humans with substantive Tolmap use or feedback

The baseline is **0 distinct outside humans as of Dec 13**. The target is **at least 3 by Jan 21 23:59 UTC**, with the interim recheck on Dec 18 and the first signal on Jan 5. The stretch score is `min(1, count / 3)`.

Verify outside human authorship or use, attach a link to the evidence, and count each GitHub login or other external identity once. Recheck public Tolmap issues and PRs for qualifying contributions. Stars, views, bots, spam, and internal posts add zero to this count.

### KR2.2 — Distinct external repositories mapped by outside users

The production baseline is `unknown` pending a read-only query using data without personally identifying information by **Dec 16 23:59 UTC**. The target is **at least 5 distinct external non-fixture public repositories above baseline by Jan 21 23:59 UTC**, with a first signal on Jan 5. Score the increase above baseline divided by five, capped to `[0, 1]`, when the baseline and count are verified.

Exclude organization-owned and owner-owned repositories, all repositories listed in `data/fixtures.toml`, and the fixture pinned at `4b819998`. Also exclude mappings initiated by owner, team, or bot GitHub OAuth accounts through `AddRepositorySheet.tsx`, even when the mapped repository belongs to a third party. Run all internal and QA mappings on staging. Log and subtract any emergency production smoke tests. If production metadata cannot distinguish outside actors, keep the hosted count `unknown` and count only externally corroborated runs as evidence.

## Supporting Activity

Find additional maintainability issues and follow up on confirmed audit findings. Open and merge single-cause viewer PRs, write the freshness contract, open its replacement PR, publish releases, and prepare owner-approved demos. These activities contribute zero directly to KR scores.

## Monitored Cost Efficiency and Stop/Revise Triggers (Boundary B)

Compare spend and quota use per independently verified acceptance case for Objective 1 and per verified external O3 outcome for Objective 2 against the Dec 7–13 baseline window. Monitor these ratios without a hard cap. Report the ratio as `unknown` if any contributing step is unpriced or the denominator is zero or missing.

Stop or revise the relevant work if KR1.2 shows zero verified gate movement on Dec 15–16, KR1.1 shows zero verified additional repositories by Dec 17, or KR2.1 or KR2.2 shows zero verified movement by Jan 5. Missing or stale evidence remains `unknown` at those checkpoints.

## Plan governance

Under decision 3342, review changes against the pinned approved plan with the review ownership set in CODEOWNERS. A reviewer must record every removed or narrowed line in a Contract Delta and cite the owner reversal for each. Without those citations the review fails. Route any narrowing to the Chief of Staff. A 0.x.0 release must list every acceptance case with evidence or an owner-approved deferral. Otherwise ship as a patch release. Package, CI, and release checks contribute zero directly to KR scores.

## Contract Delta

Compared with the [Dec 7 approved weekly plan](2026-12-07-weekly-approved.md) at `9c664410e5b05d42065ae775124bd60b46b9ae30`:

| Dec 7 provision | Dec 13 disposition | Governing direction |
| --- | --- | --- |
| Single weekly goal, historical four-KR mean of 0.4625 with unconfigured inputs, and expired Dec 9 deadline | Two objectives tied to capital, organization targets, and portfolio objectives. Individual stretch scores and binary acceptance replace the weekly mean. Missing or stale evidence reports as `unknown`. The missed deadline stays visible at 0 / 8 and the new rolling window has separate pinned deadlines. The historical scores remain in the Dec 7 plan. | Dec 13 capital-intent outcome direction, decisions 3520 and 3792 for recovery, decision 3342 for lineage |
| KR1, 16 / 20 reproducible findings, and KR2, 7 / 15 reviewed green merged fixes | Finding and fixing issues move to Supporting Activity. The public plan replaces the activity targets with verified fixes on main, matched viewer gates, and on-time acceptance. The source pin, finding, review, exact merge SHA, and green CI remain evidence for verified fixes. | Dec 13 capital-intent outcome direction, decisions 3520 and 3792 |
| KR3, 7 / 12 verified findings gone, counting each repo once and excluding already-counted evidence | KR1.1 retains the 7 / 12 recovery baseline and target and pins the carried milestone to Dec 17 23:59 UTC. It freezes the Dec 7 audit set, requires an independent non-author verifier at the exact merge SHA, adds the Dec 15 signal, and reports follow-up through Dec 20 separately. | Decisions 3520 and 3792 |
| KR4, 0 / 3 distinct outside human authors of issues or PRs | KR2.1 retains the baseline and target and credits substantive use or feedback with outside identity verification. It sets the Dec 18 interim recheck, Dec 22 launch approval submission, Jan 5 first signal, and Jan 21 observation. It adds shared O3 deduplication and pairs the human count with the verified external repository count in KR2.2. | Dec 13 capital-intent outcome direction, decisions 3520 and 3792 |
| Eight performance acceptance cases and the 66 / 74 pinned control | KR1.2 scores matched viewer gate progress and KR1.3 gives every case a deadline. `PERF-1` is due Dec 15, `PERF-2` Dec 16, and `PERF-3` through `PERF-8` Dec 20, all at 23:59 UTC. Preserve the fixture pin, case controls, locked budgets, passing gates, one cause per PR, exact-head pre-merge QA, and the PR #492 rollback trigger. Keep the PR #492 delta `unknown` until a clean run. The dispositions of #479, #491, and hover work carry forward. | Decisions 3176 and 3199, and the Dec 13 capital-intent outcome direction |
| Held `MAP-FRESHNESS`, two future cases, and parked PR #463 | `MAP-FRESHNESS` has a Dec 27 23:59 UTC deadline after viewer work. Its freshness and interruption contract, architecture review before implementation, and replacement PR carry forward. `MAP-463-A`, `MAP-463-B`, and parking PR #463 until the replacement implementation PR opens carry forward. | Decisions 3484 and 3474 |
| Approved-plan review, release evidence, and KR exclusions | Keep CODEOWNERS review, pinned comparison, the owner-reversal requirement for removals or narrowing, escalation to the Chief of Staff, the 0.x.0 release rule, and exclusion of package, CI, and release checks from KR scoring. Add cost-per-outcome monitoring and fixed stop or revise dates. | Decision 3342 and the Dec 13 capital-intent outcome direction under Boundary B |
