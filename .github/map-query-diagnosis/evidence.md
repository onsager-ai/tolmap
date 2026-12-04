# T3 Code map performance diagnosis

## Interim evidence

The two-case diagnostic run is still awaiting a terminal result. GitHub reported
an Actions incident and stale logs. The instrumented server and exact mapper
built successfully. The latest published step is the viewer build and Chromium
installation, which started at 01:45:32 UTC. The run has not published a timing
artifact. No browser timeline, UI result or Brotli size can yet be verified.
[Diagnostic run](https://github.com/onsager-ai/tolmap/actions/runs/47242415464)
· [GitHub incident](https://stspg.io/ty2lj8g7ps5q)

The original run uses the frozen product at
`093b54644397906df19fc834ec1b072b7a49531c` and the diagnostic commit
`c6edbd9ba415d9975d4dd5b6deaff85ff5fc9910`. The diagnostic branch
`t3/map-performance-diagnosis` was verified at
`ff0886954ac80b7b83e52c49fe573d89e2b7b0ba`. GitHub registered the original
push after the trigger-only recovery push was published. The duplicate was
canceled while queued with zero job steps.
[Canceled duplicate](https://github.com/onsager-ai/tolmap/actions/runs/47242681136)

## Baseline observations

T3 Code district 0, 7,899 mapped files and 2,525 test files, frozen candidate
`093b546`. Each cell contains three observations, so the nearest-rank p75 is
the slowest observation. Sizes are Chromium's accounted wire bytes.
[Baseline job](https://github.com/onsager-ai/tolmap/actions/runs/47237264651/job/144719494790)

| Profile and action | Cold p75 ms | Warm p75 ms | Cold p75 bytes | Warm p75 bytes |
| --- | ---: | ---: | ---: | ---: |
| Slow 4G, first usable map | 4,253.1 | 1,548.4 | 614,077 | 118,622 |
| Slow 4G, exact search result | 340.3 | 345.7 | About 0.5 KB for the query alone | About 0.5 KB |
| Slow 4G, search through file card | 3,504.7 | 3,482.2 | 527,222 | 472,690 |
| Slow 4G, district through first landmark | 9,171.7 | 9,236.1 | 1,366,266 | 1,366,266 |
| Broadband, first usable map | 461.1 | 313.5 | 614,072 | 118,622 |
| Broadband, exact search result | 148.0 | 145.9 | About 0.5 KB for the query alone | About 0.5 KB |
| Broadband, search through file card | 528.3 | 538.7 | 509,048 | 472,690 |
| Broadband, district through first landmark | 833.4 | 836.5 | 1,365,949 | 1,365,949 |

The slow-4G viewport was 390 × 844 with 150 ms added latency, 200,000 B/s
download, 93,750 B/s upload and 4× Chromium CPU throttling. Broadband was
1280 × 820 with 25 ms latency, 5,000,000 B/s download, 1,250,000 B/s upload and
1× CPU. Warm cases relaunched Chromium on the same disk profile after the cold
case, with HTTP caching enabled and service workers bypassed. The server was
outside the Chromium throttle. [Baseline protocol](https://github.com/onsager-ai/tolmap/blob/093b54644397906df19fc834ec1b072b7a49531c/.github/map-query-benchmark/README.md)

The slowest cold overview had 12 completed requests. Seven document/static
requests carried 497,322 B, the overview query carried 115,422 B, and four
other API requests carried 1,317 B. That observation lasted 4,253.1 ms with
70 ms server CPU. The slowest cold district had one 1,365,949 B district
request and a 317 B other API request. That observation lasted 9,171.7 ms with
250 ms server CPU. All three warm district observations also fetched both
responses, with zero cache hits. The source has a five-second snapshot
freshness poll that is consistent with the extra API response. The baseline
log groups other API routes together. [Baseline job](https://github.com/onsager-ai/tolmap/actions/runs/47237264651/job/144719494790)
· [Freshness screen code](https://github.com/onsager-ai/tolmap/blob/093b54644397906df19fc834ec1b072b7a49531c/web/src/components/SnapshotFreshnessNote.tsx#L19-L27)

## Source findings and estimates

The overview already includes district names, outlines, landmark rows and
their file records. The phone selection card returns “Loading detail…”
while it waits for the full district response. Render the name and actionable
landmarks from overview data first. Keep folder summaries, links and symbols
dependent on appropriate detail data. Verify that tapping a landmark while
full detail is pending opens the intended file. This removes the district
detail request from the first-use dependency without adding a request.
[Overview generation](https://github.com/onsager-ai/tolmap/blob/093b54644397906df19fc834ec1b072b7a49531c/src/map_pieces.rs#L174-L301)
· [Phone selection card](https://github.com/onsager-ai/tolmap/blob/093b54644397906df19fc834ec1b072b7a49531c/web/src/components/phone/SheetCards.tsx#L985-L1001)

The first-view HTML root starts empty. React can show the loading label after
the entry bundle boots, but this personal query calls `response.json()`
without publishing byte progress to that label. An inline loading status
would reduce the blank interval. The first named map outlines still require
overview data and rendering. The visual blank interval and loader onset were
not timed by the baseline.
[HTML shell](https://github.com/onsager-ai/tolmap/blob/093b54644397906df19fc834ec1b072b7a49531c/web/index.html#L42-L46)
· [Query reader](https://github.com/onsager-ai/tolmap/blob/093b54644397906df19fc834ec1b072b7a49531c/web/src/api/client.ts#L245-L256)

The source constructs district responses with `Cache-Control: no-store`.
The district query key includes the saved snapshot ID and district number.
The request remains the same across cold and warm passes within a saved
snapshot, whose ID is distinct from its content hash. An immutable private
cache would save zero transfer time on a true cold miss and could remove the
response's transfer and request wait on a warm hit. A relaunched browser
would still need to read and parse the response. Persistent caching would
retain personal snapshot data across access withdrawal or map removal unless
the design provides an appropriate privacy boundary and retention limit.
[Query route and headers](https://github.com/onsager-ai/tolmap/blob/093b54644397906df19fc834ec1b072b7a49531c/src/service/personal_web.rs#L1097-L1138)
· [Client query key](https://github.com/onsager-ai/tolmap/blob/093b54644397906df19fc834ec1b072b7a49531c/web/src/data/mapPieces.ts#L89-L110)

At 200,000 B/s, 1,365,949 wire bytes imply 6,830 ms of serialized link
time. A hypothetical 20,000 B encoded prerequisite would use 100 ms,
a 6,730 ms link-budget reduction for both cold and currently uncached warm
district opens. Subtracting that modeled reduction from the baseline p75s
gives 2.44 s cold and 2.51 s warm if the whole transfer serialized and
all other work stayed equal. This calculation does not measure the effect
of eliminating client processing or account for work that overlaps transfer.
Brotli would save 1 ms per 200 fewer encoded bytes on either cache miss,
before compression and decompression cost. An immutable cache hit and
deferring the full response overlap with these savings.

The two most useful first-view byte buckets to investigate are the static
requests (about 2,487 ms of link budget) and the overview response (577 ms).
For district open the large response has 6,830 ms of link budget, leaving
2,342 ms cold under the serial-transfer assumption. Baseline server CPU
consumption cannot explain or classify that remaining wall time. Trace
evidence is still required to rank the actual critical-path contributors,
attribute Chromium work, and measure response headers, body encoding and
overlap.
