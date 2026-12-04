# Personal map query benchmark

This branch-specific public-runner workflow uses the normal compiled React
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
Private query responses specify `no-store`, so the warm pass still exercises
the server. The server and operating-system caches remain warm across runs
and across the untimed district selection preflight.

- Overview runs from navigation to an on-screen district label with a
  clickable target verified via `elementFromPoint`. The district flow taps the
  same target and asserts the resulting district name.
- Search starts with opening the search control and entering an exact test
  path. The result must be enabled and selectable. The end-to-end boundary
  adds the click and the appearance of the exact file card and its test label.
- District starts with a map tap and ends with a visible, enabled landmark
  button for that district. On the phone, the flow opens Details after the
  district card appears.

The setup phase loads a fresh overview for search and district. Each of the
two maps, two profiles, three actions, and two cache conditions has three
samples (72 action samples planned). Overview, search, and district each
require their own completed 200 query transfer. The overview fails validation
if it requests the full map, search, or district pieces. CDP joins events by
request ID and reports completed encoded transfer bytes, including headers as
accounted for by Chromium. Cancellations retain phase, operation, response
status, and separately observed body bytes. The byte totals include requests
that settle after the UI outcome. Background cancellations are
counted independently from the action query and cannot produce a pass when
the visible outcome fails. The idle server window lasts 750 ms. Linux
`/proc` captures server user + system CPU deltas, RSS at the boundary, RSS
sampled every 25 ms, and lifetime peak RSS. These process counters exclude
Chromium and the earlier indexer. With three repetitions, the nearest-rank
p75 equals the largest observation in each cell.
