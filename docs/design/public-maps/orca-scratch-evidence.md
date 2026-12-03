# Orca scratch measurement

GitHub Actions checked out candidate `198dc9c95cad6af520488ddc389a1d02248e6562` anonymously from the `t3/orca-scratch-measurement` push. It extends the reviewed `ad852e780dcd09da1a452c0ac62a75253b90faaf` base, whose Orca run stopped in the TypeScript parse phase with `storage_full`. The new run uses the same Orca pin, `5c10df158dcaec633db63dac91eca93439369bca`. [CI job][job] · [Previous job][previous]

The workflow file has SHA-256 `63e66821d56bc29b49015e26659492aa1011873c9f3395a2f8fba7fe567ce14a`. The standard hosted public runner uses the free GitHub Actions allowance. The job uses a read-only token for eligibility, stages the pinned tree from an anonymous Git fetch, and keeps the production allowlist empty. The shared cgroup retains one CPU, a 598-second deadline with a one-second kill window, 2 GiB of charged memory, and zero swap. The measurement retains its 40,000-entry and 250 MiB intake limits. Each offline attempt retains the 60-second receiver deadline, read-only mounts, network isolation, 20 MiB per-file limit, 32 MiB aggregate export cap, and 1 MiB parts. The measurement launcher uses the cgroup for CPU and memory, and the production launcher retains its existing per-process limits. [Workflow][workflow] · [Measurement driver][driver]

## Result

The 32 MiB attempt ended after 30.10 seconds in TypeScript parsing. An anonymous symbol-spool file failed a 1,207-byte write with `ENOSPC` (errno 28) at offset 13,631,488 bytes. The open file measured 13,631,488 bytes and the attempted end was 13,632,695 bytes, below the 20 MiB file ceiling. The scratch filesystem had capacity of 33,554,432 bytes, zero bytes available and 2,045,933 free inodes. The write hit the aggregate byte limit. [CI job][job]

The workflow retried once at 64 MiB with the same staged files in the same guarded pass. Extraction completed with 33,297 graph files (18 Python, 28 Rust, 33,251 TypeScript) and occupied 48,451,584 scratch bytes, including 48,451,156 bytes of spool data in three segments. The receiver then timed out at its 60-second deadline, after extraction and before the layout-complete marker or a received export. The run ended there. The two attempts and intake used 96.998 Orca cgroup CPU-seconds and peaked at 1,085,771,776 charged bytes. The whole guarded block used 114 wall seconds, 98.041 CPU-seconds and 1,087,782,912 peak charged bytes, with zero OOM events. The timeout stopped the timed launcher before it produced a retry timing record. [CI job][job]

Intake counted 36,673 source candidates, with 21 configuration files excluded during staging and 36,652 source files staged alongside 43 resolver metadata files. The missing export left payload size, part count and maximum, final omission attribution and line, overview-only startup, and landmark and exact-file lookup at 390 and 1280 px unmeasured for Orca. [CI job][job]

## Exact-head checks

Formatting, release Clippy and tests, build, generated bindings, offline parity, deterministic sandbox builds, same-pin migration and withdrawal, TypeScript, eligibility and the fixture browser checks passed. Parity matched 24/24 Flask files and 23/23 HTTPX files, both with modularity delta 0.0000. Fixture browser checks exercised both viewer generations. The public run concluded with failure from the Orca timeout and recorded zero artifacts. The workflow kept source, generated maps and browser outputs on the disposable runner and ran no deployment. [CI job][job] · [Artifact inventory](https://api.github.com/repos/onsager-ai/tolmap/actions/runs/47187933574/artifacts)

[job]: https://github.com/onsager-ai/tolmap/actions/runs/47187933574/job/144545032039
[previous]: https://github.com/onsager-ai/tolmap/actions/runs/47183342506/job/144528354224
[workflow]: https://github.com/onsager-ai/tolmap/blob/198dc9c95cad6af520488ddc389a1d02248e6562/.github/workflows/public-map-measurement.yml
[driver]: https://github.com/onsager-ai/tolmap/blob/198dc9c95cad6af520488ddc389a1d02248e6562/.github/measurement/run.sh
