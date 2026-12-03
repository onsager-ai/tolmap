# Curated v1 maps

The static site is a separate entry point using Tolmap's existing React map surface and Rust map schema. Each approved repository produces one `/owner/repo` page with its map and district symbols embedded as inert JSON. The directory links only to pages included in the same output. Each page links to its pinned GitHub commit and shows the UTC committer date. The bundle loads only local assets. An explicit `404.html` gives unknown paths a missing-page response on Pages.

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

Production approval lives in [allowlist.json](../../../scripts/curated-maps/allowlist.json), which starts empty. An approved entry has the lowercase `owner/repo` key and a value with the GitHub numeric repository `id` and a `languages` array drawn from `py`, `go`, `ts`, and `rs`. Use one protected curator workspace, outside the source checkout and all served directories. The workspace keeps the job ledger, opt-outs, latest complete snapshots and one replaceable `site/` tree.

On a bounded Linux curator runner with Bubblewrap, use a trusted Tolmap release build and its Leiden library directory.

```sh
python3 scripts/curated-maps/curate.py refresh owner/repo --workspace /path/to/private-workspace --mapper /path/to/tolmap --libraries /path/to/leiden/lib
python3 scripts/curated-maps/curate.py stage --workspace /path/to/private-workspace --assets /path/to/curated-assets
```

- A refresh checks the approved GitHub identity, public visibility, default branch and complete source tree using anonymous, bounded requests. It rejects a root `.tolmap-opt-out` marker, more than 1,000 tracked source blobs or more than 25 MiB of supported source. The count includes tests, declarations and hidden files before selecting the curator-approved languages. Git fetch requests the needed blob IDs, and the curator verifies the size and hash of each staged blob. It creates ordinary files without a checkout, symlinks, submodules, LFS downloads, manifests or build configuration. LFS pointers in selected sources cause refusal.
- A lock gives one curator at a time access to that workspace. A refresh records attempts before acquisition and admits up to four per UTC day, at most one per repository per day. An unchanged SHA is skipped. The mapper uses the hand resolver and deterministic naming on a source-only tree, with no Git history. Bubblewrap isolates networking and mounts, and kernel limits cap the mapper at 60 CPU seconds and a 256 MiB address space. A separate 60-second wall timeout covers startup and hangs. Sandbox failure fails the build. A failed replacement keeps the last complete snapshot if its repository and pin still qualify.
- Staging rechecks every stored snapshot against the current approval, identity, visibility, head size and opt-out status, plus the old pin when the repository has advanced. A refusal or failed check withdraws the snapshot and its staged page. Exit status 2 means a fresh site was staged with at least one withdrawal. A hard staging failure leaves no publishable staging tree. Only `site/` is a publishable artifact. A build or refresh never publishes by itself.

## Revocation and launch gate

```sh
python3 scripts/curated-maps/curate.py revoke owner/repo --workspace /path/to/private-workspace
```

Revocation persists the local opt-out, removes the cached snapshot and deletes the staged site. Restage and replace the live deployment with the current site. Remove every retained deployment containing the withdrawn data, including old production deployments, deployment URLs and aliases. Purge cached responses and verify that the stable route, its slash and HTML variants, and each old deployment URL return 404 or 410. Record deployment IDs and URLs at publication so the operator can verify the full set on withdrawal. Use the same procedure for eligibility failures found during staging, including a GitHub outage or a changed default-branch size.

Pages is a static file host. It serves the last deployed bytes between curator checks, and the cache headers cannot expire a deployment URL or revoke copies already downloaded. Before launch, verify history deletion and cache invalidation on the intended host, agree on an eligibility recheck and withdrawal cadence, and establish one persistent curator workspace with an enforceable free-runner quota and zero overages. A daily check gives a detection window of up to a day before the operator acts. Launch requires acceptance of that window or a shorter enforceable one. The review workflow builds only trusted synthetic inputs. Production refresh, Pages provisioning, credentials and deployment are operator work.

The v1 scope and original evidence are in the [approved plan](https://github.com/onsager-ai/tolmap/blob/fa03d678/docs/design/public-maps/plan.md).
