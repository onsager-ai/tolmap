# Curated v1 maps

The static site is a separate entry point using Tolmap's existing React map surface and Rust map schema. Each approved repository produces a `/owner/repo` page with a small JSON index. The viewer loads the overview in numbered parts and fetches a district’s symbols when the renderer reaches symbol zoom. Find a file matches paths in the overview and opens the file card. The directory links only to pages included in the same output. Each page links to its pinned GitHub commit and shows the UTC committer date. The bundle loads only local assets. An explicit `404.html` gives unknown paths a missing-page response on Pages.

## Local fixture preview

Build the viewer assets on a standard CI runner from the locked `web/` dependencies. The **Curated maps** workflow produces a `curated-assets` bundle containing only the viewer code and styles. With the downloaded bundle and Python 3.11 or newer:

```sh
python3 scripts/curated-maps/curate.py preview --assets /path/to/curated-assets --output /tmp/tolmap-curated-preview
python3 -m http.server 8876 --bind 127.0.0.1 --directory /tmp/tolmap-curated-preview
```

| Preview candidate | What it exercises | Existing provenance |
| --- | --- | --- |
| `onsager-ai/tolmap` | First-party Rust map with footprints and hierarchical symbols. Start review here. | [Source pin](https://github.com/onsager-ai/tolmap/commit/c62a96869a86940dcdb8eaa251f43e31b481c181), [paired viewer fixtures](../../../web/check-fixtures/README.md) |
| `pallets/flask` | Small Python comparison, 24 mapped files and three districts with legacy symbol rows. | [Source pin](https://github.com/pallets/flask/commit/d73fa1cdcbd8b1465c151db8924ba58b1dd14e35), [fixture registry](../../../data/fixtures.toml) |

These are historical fixture outputs. The counts describe mapped files in a fixture, so they do not establish current repository eligibility or budget fit. Preview output is marked in the page and search headers. Keep it on loopback.

## Curator staging

Production approval lives in [allowlist.json](../../../scripts/curated-maps/allowlist.json), which starts empty. An approved entry has the lowercase `owner/repo` key and a value with the GitHub numeric repository `id` and a `languages` array drawn from `py`, `go`, `ts`, and `rs`. Use one protected curator workspace, outside the source checkout and all served directories. The workspace keeps opt-outs, the daily job ledger, snapshots and one replaceable `site/` tree.

On a non-root Linux host with the trusted tolmap binary, matching native libraries and Bubblewrap, refresh a snapshot and then stage the site. The curator workspace uses mode `0700`.

```sh
python3 -B scripts/curated-maps/curate.py refresh owner/repo --workspace /path/to/private-workspace --mapper /path/to/tolmap --libraries /path/to/trusted/lib
python3 -B scripts/curated-maps/curate.py stage --workspace /path/to/private-workspace --assets /path/to/curated-assets
```

Refresh and staging check approval, GitHub repository identity, public visibility, the default branch and its complete source tree using anonymous, bounded requests. A root `.tolmap-opt-out` marker, more than 1,000 tracked source and metadata blobs, or more than 25 MiB of supported source and metadata causes withdrawal. The count includes tests, declarations and hidden files before language selection. Refresh downloads only approved blob IDs from the pinned tree, verifies their sizes and Git hashes and runs the mapper offline. It rechecks the approval and pin before replacing the snapshot. A failed acquisition or build leaves the prior snapshot available while eligibility can still be confirmed. A snapshot at `snapshots/owner/repo.json` records the slug, stable repository ID, approved languages, commit, tree, UTC commit date, bundle version, part counts, and the number of staged source files. The map page uses that count and the mapper’s test and generated-file counts to explain omissions. It identifies older snapshots whose complete counts are unavailable. Its verified data lives under `snapshot-chunks/owner/repo/<commit>-v3/`. Refresh commits the new snapshot by replacing the manifest after every new part is installed. If the default branch has advanced, staging verifies the snapshot's pinned commit metadata against GitHub.

An unchanged pin at the current bundle version uses no mapping job. Reserve at most four attempts per UTC day across the workspace and at most one per stable repository ID, including failed attempts. The mapper sends an ordered sequence of length-prefixed parts over a pipe. The curator validates the stream, the overview’s file and district identities, and the district symbol rows, indices, geometry, and relationships before installing the snapshot. Each part is at most 1 MiB, the export is capped at 32 MiB of payload, the sandbox uses a 32 MiB aggregate scratch mount, and the 20 MiB per-file limit still applies. All parts for a district reconstruct the same district symbols document. The overview uses the same part limit. The small initial index contains a commit- and version-qualified URL and an overview part count. Refresh rebuilds older snapshots from their eligible source through the normal quota. Stage preserves the last staged pages and viewer for eligible maps while a snapshot awaits this refresh. Refresh, stage and revoke share the workspace lock. Revocation waits for the current operation before removing a snapshot and its staged page. Run stage after a successful refresh to render the replacement.

A failed repository eligibility check, including an unavailable GitHub response, withdraws the snapshot and its staged page. Stage reports withdrawals with exit status 2. A stage that includes legacy snapshots awaiting refresh reports exit status 1 when there were no withdrawals. It keeps their renderable pages and compatible assets while publishing eligible current snapshots. A legacy snapshot with no staged page must be refreshed before its first publication.

Stage and withdrawals build and validate a complete replacement in the private workspace. Keep the workspace and `site/` on the same Linux filesystem with support for `renameat2(RENAME_EXCHANGE)`. Under the workspace lock, the curator renames the first generation into place and exchanges existing generations in one operation. An interruption around the exchange leaves either the complete old site or the complete new site at `site/`. The next command can discard the private work directory left behind by a killed curator. The withdrawn snapshot manifest is removed before the exchange so a retry cannot republish that cached snapshot.

## Revocation and launch gate

```sh
python3 scripts/curated-maps/curate.py revoke owner/repo --workspace /path/to/private-workspace
```

Revocation records the slug and immutable GitHub repository ID before changing the published generation. Refresh and staging exclude that ID even under a new slug. The curator can recover the ID from a trusted snapshot or retained withdrawal record after approval has been removed. When the ID cannot be established, the curator withdraws the known page, preserves the snapshot for identity recovery and blocks refresh and staging. Restore the trusted snapshot or the approval with the verified ID, then rerun revocation.

The Pages handoff starts after the curator command completes. Hold the same workspace `.lock` while collecting the static files from `site/` for a deployment, so the collection uses one generation. A failed curator command leaves the last complete generation at that path.

Restage and replace the live deployment with the current site. Remove every retained deployment containing the withdrawn data, including old production deployments, deployment URLs and aliases. Purge cached responses and verify that the stable route, its slash and HTML variants, each chunk URL, and each old deployment URL return 404 or 410. Record deployment IDs and URLs at publication so the operator can verify the full set on withdrawal. Use the same procedure for eligibility failures found during staging, including a GitHub outage or a changed default-branch size.

Pages is a static file host. It serves the last deployed bytes between curator checks, and the cache headers cannot expire a deployment URL or revoke copies already downloaded. Before launch, verify history deletion and cache invalidation on the intended host, agree on an eligibility recheck and withdrawal cadence, and establish one persistent curator workspace with an enforceable free-runner quota and zero overages. A daily check gives a detection window of up to a day before the operator acts. Launch requires acceptance of that window or a shorter enforceable one. CI builds the static reader and stages the pinned fixture pages. Production refresh, Pages provisioning, credentials and deployment are operator work.

The v1 scope and original evidence are in the [approved plan](https://github.com/onsager-ai/tolmap/blob/fa03d678/docs/design/public-maps/plan.md).

## Pinned v1 publish preparation

Owner decision `dec_8654dbb73f55` covers the two pins below. The
[reviewed evidence](https://github.com/onsager-ai/tolmap/blob/ce957d859196ab8db53be9eee163686781135b1a/docs/design/public-maps/atomic-refresh-evidence.md)
records the larger, per-pin intake bounds used by the release builder. The
routine curator uses its separate intake limits and empty production allowlist.

| Repository | GitHub ID | Commit | Mapped files | Mapped test files |
| --- | ---: | --- | ---: | ---: |
| `yetone/magpie` | `1383809012` | `7c6d09f5c39baec0f49bf0eb518afc6824315456` | 8,141 | 5,742 |
| `pingdotgg/t3code` | `1153130349` | `4b8199987cb63f82912b8f3dbe9de6a96cdb057b` | 7,899 | 2,525 |

The [release workflow](../../../.github/workflows/curated-release.yml) runs on
the release preparation branch on standard public Ubuntu Actions. It verifies
public identity, the default branch and both root opt-out checks before and
after the build. Source acquisition is anonymous Git against the pinned tree.
The builder checks blob identities and stages only eligible source and resolver
metadata. The release uses a 300-second receiver per pin and the reviewed
offline mapper, with 20 MiB per file, 32 MiB of scratch, and at most 1 MiB per
part. Owner approval relayed by Coase (3cbc4675:1727) allows 64 MiB of aggregate
export per curated release map. The regular mapper and fixture paths retain a
32 MiB aggregate cap. Each overview or district still has at most 32 parts.
The outer mapping,
assembly, browser and swap checks share one CPU for at most 598 seconds plus
the kill window, 2 GiB of memory, and zero swap.

The private workspace contains `site/`, the snapshot manifests and chunks,
and the job ledger. `site/` is the entire static publish directory. Its index,
two map routes, per-pin chunks, versioned assets, fonts, `_headers` and
`404.html` are built together through the curator's stage operation. Each map
shows the total from its validated test file indices. Test files use their
normal districts and carry a Test label in search results, landmarks and file
details. Chromium checks the total and opens a real test on each map at 390
and 1280 pixels. The job logs the framed export hashes and the
site hash. The site hash is SHA-256 over relative-path-sorted lines of
`<file SHA-256><two spaces><relative path><newline>`.

The runner deletes this workspace. No files are uploaded. To reproduce the
build, rerun Actions at the successful source SHA with the same toolchain
versions. Compare the site and export checksums with the original run.

For an authorized private handoff, check out the accepted source SHA on an
approved non-root Linux runner with cgroup v2, sudo, and `renameat2` exchange
support. Use the workflow's Rust, Node, pnpm and Chromium versions. Run its
Leiden and Bubblewrap installation, mapper build, and curated viewer build
steps with `RUNNER_TEMP` set to an absolute private directory. This places
the release binary at `target/release/tolmap`, the libraries at
`$RUNNER_TEMP/leiden/lib`, the built assets at `$RUNNER_TEMP/curated-assets`,
and Chromium at `$RUNNER_TEMP/measurement-chromium`.

From the accepted checkout, use the following commands. Provide the
approved read-only GitHub API token as `CURATED_ELIGIBILITY_TOKEN` for the
eligibility commands through the runner's credential mechanism.

```sh
release_root="$RUNNER_TEMP/curated-release"
install -d -m 700 "$release_root"
python3 -I -B .github/curated-release/prepare.py eligibility "$release_root/pins.json"
env -u CURATED_ELIGIBILITY_TOKEN bash .github/curated-release/run.sh --private "$release_root"
python3 -I -B .github/curated-release/prepare.py eligibility "$release_root/pins.json"
```

The private command uses the same resource limits, mapper and loopback
browser checks as public CI. After both eligibility checks and a successful
build, compare the logged hashes and retain `$release_root/workspace` and
`$RUNNER_TEMP/curated-assets` for withdrawals and restaging. The complete
static publish input is the workspace's `site/` directory.

Use the release-specific curator commands with that workspace and the original
viewer assets. They recheck pinned eligibility against GitHub, use the same
lock and exchange the complete site generation. An optional
`CURATED_ELIGIBILITY_TOKEN` is used only for GitHub API reads in that process.

```sh
python3 -I -B .github/curated-release/prepare.py revoke /path/to/private-workspace yetone/magpie
python3 -I -B .github/curated-release/prepare.py stage /path/to/private-workspace /path/to/curated-assets
```

The loopback build checks withdrawal on a disposable copy. The separate Pages
staging drill must verify old deployment URL removal and cache invalidation
before any production authorization is exercised.
