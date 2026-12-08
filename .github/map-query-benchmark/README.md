# Personal map query benchmark

This successor PR's public-runner workflow uses the normal compiled React
bundle and serves it with the candidate's `tolmap web` on loopback. The browser
uses the same overview, search, and district queries as the installed viewer.

Fixture acquisition uses the two previously reviewed public pins and the
offline mapper at `e05c01a92a62d056558b546d6b6bf617a6819b3d`. The runner checks
public identity, default and pinned opt-out markers, the pinned trees, source
and test counts, blob hashes, and the existing intake and mapper ceilings.
The offline stream has a 64 MiB aggregate cap, 1 MiB parts, and a 300 s
receiver deadline per map. The mapper has 32 MiB of scratch and a 20 MiB
per-file ceiling, and the acquisition and indexing phase, including the piece writer, runs under a one CPU,
2 GiB cgroup. The real snapshot store and piece writer install the resulting
files on the runner. This isolates the serving measurement from the indexer and
preserves the tests-included corpus without changing default CLI extraction.
The workflow deletes source, maps, profiles, and logs. It publishes numeric
measurements and bounded failure classifications in the job log and summary.

## Measurement boundaries

| Profile | Viewport | Added latency | Download | Upload | Client CPU |
| --- | --- | ---: | ---: | ---: | ---: |
| Slow 4G | 390 × 844 | 150 ms | 200,000 B/s | 93,750 B/s | 4× throttle |
| Broadband | 1280 × 820 | 25 ms | 5,000,000 B/s | 1,250,000 B/s | 1× |

Chromium CDP sets the network and client CPU profiles. The tolmap server uses
the runner's CPU without CDP throttling. Each action and repetition uses its
own fresh browser profile for the cold pass and relaunches Chromium over that
same profile for the warm pass. The cold pass primes the same action, with no
service worker or in-memory JavaScript state carried into the warm pass.
Snapshot district and symbols queries specify `private, max-age=3600, immutable`,
so the warm pass can reuse their browser-cached responses. Search and non-snapshot
queries specify `private, no-store` and still exercise the server on the warm pass.
The server and operating-system caches remain warm across runs and across the
untimed district selection preflight.

- Overview runs from navigation to an on-screen district label with a
  clickable target verified via `elementFromPoint`. It records the first visible
  appearance of the HTML map loader and checks that it stays visible through
  the React loading stage up to the first rendered map frame.
- Search starts with opening the search control and entering an exact test
  path. The result must be enabled and selectable. The end-to-end boundary
  adds the click and the appearance of the exact file card and its test-file marker.
  Click-to-card time is also reported on its own.
- District starts with a map tap and ends with a visible, enabled landmark
  button for that district. On the phone, Details raises the existing sheet.
  No district transfer may start in this phase. The flow subsequently taps
  the landmark and times the exact file card with import counts separately.
- District detail starts at the key-files disclosure and ends when the saved
  district response supplies the ranked file rows.

Setup loads a fresh overview for actions after navigation. Each of the two maps,
two profiles, four actions, and two cache conditions has three samples (96
planned). The phone limit is 1 s for startup feedback and 3 s for an actionable
district. Approximate targets are 4 s cold and 1.5 s warm for the first view,
and 350 ms for an actionable search result.

Each required query must complete successfully and show the same URL on the cold
and warm passes. The overview may fetch the overview piece and supporting assets
without fetching the whole map, search, or district detail. Per-request log rows
carry a same-origin URL (the search term is hashed), cache disposition, status,
and the allowlisted response headers. CDP joins events by request ID and records
wire bytes as accounted for by Chromium, including headers. Same-origin Resource
Timing supplies encoded and decoded body sizes, including representations
reused from cache. Cancellations retain phase, operation, response status, and
separately observed partial encoded body bytes. Action byte totals include requests
that settle after the UI outcome and keep landmark-to-file transfers in their
own phase. Background cancellations are
counted independently from the action query and cannot produce a pass when
the visible outcome fails. The idle server window lasts 750 ms. Linux
`/proc` captures server user + system CPU deltas, RSS at the boundary, RSS
sampled every 25 ms, and lifetime peak RSS. These process counters exclude
Chromium and the earlier indexer. With three repetitions, the nearest-rank
p75 equals the largest observation in each cell.

## Saved-view parity and response encodings

The same candidate server serves a second instance with the production viewer
built from the exact PR base SHA. Its whole-map read sees the same retained
snapshot. The 96 latency samples run first in a 700 s phase. A separate 300 s
phase runs the encoding and saved-view checks, and either phase can fail the
job. At both viewports, with no network or CPU throttling in the second phase,
the two viewers compare file geometry and color
in churn, complexity, packages, a selected folder, and the Compare shell.
The churn probe also compares the result of two taps on the same file footprint.
The candidate uses real held district requests to confirm a visible pending state,
preserved card content after a failed request, and a successful retry. These
checks exercise the viewer using the real server. The synthetic Compare workflow
still covers comparisons with an available report.

Each browser visit has a 75 s deadline and up to 5 s for browser close. The
saved-view check uses Chromium's Resource Timing to require a successful decoded
transfer of the exact whole-map URL, compares its decoded byte count across
viewers, and then checks rendered geometry. The log names the viewer and step
so a deadline identifies what stalled.

The full-detail benchmark uses district 0 on both pins, as in the previously
measured 5.78 s Magpie and 8.78 s T3 Code baselines. Panel-open timing remains a
separate row. In the verification phase, real HTTP probes request identity,
Brotli, and gzip, verify equal decoded bytes and the response cache headers, and
record CPU and body size by encoding. Identity includes file read, validation,
and serialization. Top-level decoded field sizes indicate which district data
accounts for the transfer independently of the encoder.

## Viewer performance gate

The `perf` phase runs one fresh Chromium profile per viewport against
the candidate viewer on loopback. It selects T3 Code at
`4b8199987cb63f82912b8f3dbe9de6a96cdb057b` (7,899 mapped files) for the
zoom and memory regression. If the T3 Code case is absent, it uses the case
with the most mapped files. Browser caches start cold. The server and OS
caches may be warm from the earlier phases. Neither profile shapes network
traffic.

| Profile | Viewport | CPU | Usable overview | FPS per gesture |
| --- | --- | --- | --- | --- |
| Desktop | 1440 × 900 | 1× | < 3,000 ms | ≥ 50 |
| Phone | 390 × 844 | 4× CDP throttle | < 5,000 ms | ≥ 30 |

Overview timing ends at a hittable district with fonts loaded and no file
geometry. Both profiles wheel-zoom around district 0, pan with mouse or
touch input, and use Fit map to zoom out. Each gesture must have fewer than
5% of animation-frame intervals over 50 ms. The longest observed main-thread
task from navigation through the interaction phases must be at most 200 ms.
The first file footprints must appear within 1,000 ms of the first settled
frame. The phase reports frame histograms and completed same-origin transfer
bytes and request counts for each stage.

The phone's sampled JS heap and the renderer's peak RSS must each stay below
300 MB. CDP samples heap at interaction boundaries. Linux `/proc` supplies
the browser's renderer RSS and its high-water mark when available. After
forced GC, the fitted overview must use less heap than the zoomed map after
forced GC. The benchmark then opens the key-file detail of five distinct
districts from the index and returns to the fitted overview after each.
Post-GC samples may grow by at most 10 MB of heap and 50 DOM or SVG nodes
over the pre-cycle sample. The gate also rejects increases after every
closure across the five samples, ignoring heap steps of 256 KiB or less.
