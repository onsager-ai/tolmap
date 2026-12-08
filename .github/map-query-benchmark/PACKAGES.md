# Public benchmark map packages

The package workflow runs on a standard GitHub-hosted runner for the same-repository
`t3/public-benchmark-artifact` pull request to `main`. It uses the benchmark's
anonymous Git acquisition, source and opt-out checks, offline mapper, and one-CPU,
2 GiB envelope. The 30,000-entry limit applies before path filtering, alongside
the mapper's existing per-repository intake limits. The viewer measurement has
its own workflow.

The artifact contains `magpie.zip`, `t3code.zip`, and `provenance.json` and expires
after one day. Each package contains `map.json` and `symbols/<district>.json`.
The artifact uses the mapper's public exports directly. The snapshot writer runs
after the recipient verifies those exports.

The export fields come from the reviewed mapper's `MapDocument`, `DistrictSymbols`,
and bundle framing. File paths were checked against the staged public Git blobs.
District names, landmark details, package roots, and symbol names come from
those inputs and the offline mapper. The map name is the constant `map`, and
coverage has no external indexer metadata. Geometry, counts, and references
between map entities are computed from the same inputs. The packaging step
reads back each ZIP and verifies every component byte against the framed
digests from [public CI run 47221839939](https://github.com/onsager-ai/tolmap/actions/runs/47221839939).
Any change to the export prevents upload.

Before using the packages, match the run ID and attempt, head SHA, workflow SHA,
and manifest and package digests against the run and its job summary. For the
snapshot writer, extract each verified ZIP under `maps/<name>/`. Derive the
shared `inputs.json` array by selecting `name`, `commit`, `files`, and `tests`
from each manifest package. Derive the shared `intake.json` object by using each
package's `name` as the key and selecting `commit` and `eligibleEntries` as the
value. Run the fixture writer at `fixtureWriterSha` over both reconstructed
inputs to generate the local cases and query files.
