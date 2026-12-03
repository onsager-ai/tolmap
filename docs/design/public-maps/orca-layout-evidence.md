# Orca layout and export measurement

One cold attempt at Orca pin `5c10df158dcaec633db63dac91eca93439369bca`
used candidate `e76af24a02729da92be7d98728d23e58c3ed696c`, based on
`198dc9c95cad6af520488ddc389a1d02248e6562`. The mapper used seed 7,
resolution 1.1, hand reference extraction and a fresh naming cache. The run
used 64 MiB scratch once and a 300-second receiver deadline. The
[prior run][prior] reached extraction with the same amount of scratch before
its 60-second receiver deadline. [CI job][job] · [Workflow][workflow]

The runner retained one CPU, the 598-second deadline with a one-second kill
window, 2 GiB charged memory and zero swap. Intake was limited to 40,000
eligible entries and 250 MiB, with a 20 MiB per-file limit, 32 MiB aggregate
export cap and 1 MiB parts. Eligibility used a read-only token. The pinned
tree was acquired anonymously, then mapped with read-only mounts and no
network. The production allowlist was empty. The job cost $0 on the standard
public runner and recorded zero artifacts. [CI job][job] · [Artifact inventory][artifacts]

## Result

Staging excluded 21 configuration files from 36,673 source candidates and
verified 36,652 source files and 43 resolver metadata files. Extraction
produced 33,297 graph files (18 Python, 28 Rust, 33,251 TypeScript) and used
48,451,584 bytes of scratch, including 48,451,156 spool bytes in three
segments. Map preparation reported 33,297 mapped files and 48,459,776
scratch bytes at completion. [CI job][job]

| Mapper interval | Wall seconds | Mapper CPU seconds | Mapper peak RSS at start → end (KiB) |
| --- | ---: | ---: | ---: |
| TypeScript parsing | 32.271 | 32.250 | 24,836 → 408,448 |
| Map preparation, including the three rows below | 44.117 | 44.110 | 510,444 → 564,636 |
| District layout | 0.083 | 0.083 | 520,792 → 520,792 |
| Region geometry | 11.283 | 11.282 | 520,792 → 564,636 |
| Footprints | 23.601 | 23.596 | 564,636 → 564,636 |
| Symbol cards, after map preparation | 23.642 | 23.639 | 816,548 → 816,548 |

Wall and process CPU are deltas between mapper markers. The district layout
markers were at 1,183,763,267,003 and 1,183,845,788,354 monotonic nanoseconds.
RSS is the mapper process high-water mark since launch. An unchanged reading
bounds the interval peak from above. Charged cgroup memory also includes
scratch, cache and other processes. [CI job][job]

The last phase was framed export. The receiver stopped 0.302 seconds after
export started and 109.630 seconds after mapper launch because the declared
parts exceeded 33,554,432 bytes in aggregate. The attempted payload was
at least 33,554,433 bytes. The receiver discarded the partial stream, so
the final size, part count and maximum, final omission attribution and
visitor omission line, and landmark and exact-file lookup at 390 and
1280 px remain unmeasured. [CI job][job]

The cold attempt took 127.52 wall seconds from acquisition through refusal,
with 115.129 Orca cgroup CPU-seconds and 1,339,801,600 peak charged bytes.
That measures the cost of the failed refresh attempt through its stop point.
The full guarded block, including cleanup, took 133 wall seconds, used
116.133 CPU-seconds and peaked at 1,341,820,928 charged bytes with zero
OOM events. [CI job][job]

Regions and footprints took 34.884 seconds combined. Even removing all of
that time would leave about 74.7 seconds before export refusal on this runner
if the other stages took the same time. Treat geometry scaling as separate
work from the observed export-size blocker. A single run provides no
calibrated implementation estimate or scaling curve. [CI job][job]

Formatting, release Clippy and tests, the mapper build, generated bindings,
offline parity, sandbox determinism, same-pin migration and withdrawal,
TypeScript, eligibility and both fixture viewer generations passed. Parity
matched 24/24 Flask and 23/23 HTTPX files, both with a modularity delta of
0.0000. The workflow concluded failure because of Orca's export refusal.
[CI job][job]

[job]: https://github.com/onsager-ai/tolmap/actions/runs/47191906189/job/144559393661
[workflow]: https://github.com/onsager-ai/tolmap/blob/e76af24a02729da92be7d98728d23e58c3ed696c/.github/workflows/public-map-measurement.yml
[prior]: https://github.com/onsager-ai/tolmap/blob/2b8ff9a8fd90c998f1dc547b7440712ad6282e48/docs/design/public-maps/orca-scratch-evidence.md
[artifacts]: https://api.github.com/repos/onsager-ai/tolmap/actions/runs/47191906189/artifacts
