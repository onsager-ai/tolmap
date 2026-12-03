# npm distribution

## Install and use

The `tolmap` npm package contains the release Rust CLI, its Leiden/igraph shared libraries and the production web viewer. It does not run install scripts or download binaries during installation.

```sh
npm install -g tolmap
tolmap --help

# Or run it without a global install.
npx tolmap build /path/to/repository --out out
npx tolmap add /path/to/private-repository --name engine
npx tolmap web --addr 127.0.0.1:8988
```

Run as an ordinary non-root user. The CLI and browser share one private library;
global `--data ROOT` or `TOLMAP_DATA_DIR` selects its root, otherwise XDG/HOME
defaults apply. The npm launcher sets its packaged production viewer as
`TOLMAP_STATIC_DIR` unless that environment variable is already set. See
[LOCAL.md](LOCAL.md) for registration, history, credentials and exposure.

For a checkout build, `--name` is optional and defaults to the checkout
directory's canonical basename. Pass `--name` to choose a specific map name;
if no usable basename can be derived, provide `--name` explicitly.

Install `git` on PATH and the system runtimes `libstdc++6` and `libgcc-s1` on
minimal Ubuntu images. The launcher requires Node.js 22.14.0 or newer. Consumer
machines need no Rust, Cargo, CMake, compiler, igraph or libleidenalg installation.

## Supported platform

Version 0.2.0 supports **linux-x64 with glibc 2.35 or newer**. CI builds on Ubuntu 22.04 and installs and exercises the tarball in a clean Ubuntu 22.04 consumer at glibc 2.35. The runtime guard checks `process.report` and rejects musl when no glibc version is reported.

macOS, Windows, Linux arm64, and musl/Alpine are unsupported. The package metadata also limits installation to Linux x64.

## Included licenses

The original tolmap source is MIT licensed. The linked native binary in this distribution is conveyed under **GPL-3.0-or-later**, as required by libleidenalg 0.12.0 (GPL-3.0-or-later) and compatible with igraph 1.0.0 (GPL-2.0-or-later). The package's SPDX field reflects that distribution. The original MIT LICENSE is preserved. See `LICENSE-DISTRIBUTION.md` and the included dependency notices and license texts.

Complete corresponding source is offered at the designated network location in each npm tarball's `SOURCE.json` and kept available alongside the package, per GPLv3 §6(d). The file pins the exact durable URL, SHA-256, byte size and source commit, and lists the native and Ubuntu source components. The URL format is `https://github.com/onsager-ai/tolmap/releases/download/v<version>/tolmap-<version>-corresponding-source-<sha>.tar.gz`. Packaging generates the concrete values in `SOURCE.json` and appends them to the shipped README, distribution notice and `SOURCE-BUILD.md`; those included instructions explain download verification and rebuilding.

The separate archive contains exact tolmap source, pinned native archives, vendored Rust dependencies, production web dependency packages, Ubuntu source packages for bundled runtime libraries, and reproduction instructions. Ubuntu binary packages are mapped to their actual source package names and exact versions from dpkg metadata. CI retains this archive as a separate file for a maintainer to publish unchanged as the designated GitHub release asset before npm publication. No expiring Actions artifact URL is used as the public source offer. The npm tarball contains no `source/` directory and must be at most 64 MiB (67,108,864 bytes). `PACKAGE_SIZES.json` records the npm tarball, unpacked runtime package and separate source archive sizes.

## Build and release path

`.github/workflows/npm-package.yml` runs for pushes, pull requests and manual dispatch, and lints the release workflows with pinned actionlint. It builds the Linux x64 tarball from an exact commit, checks the npm and Cargo versions match, verifies dynamic-library closure and relative RPATHs, then uploads an artifact named `tolmap-npm-<sha>`. It contains the `.tgz` and separate corresponding-source archive, `SOURCE.json`, `SOURCE_SHA256SUMS`, `SHA256SUMS`, `PACKAGE_SIZES.json`, `PACK_INFO.json`, `PACK_LIST.txt` and `BUILD_INFO.md`. Its clean-consumer matrix tests Node 22.14.0 and 24.21.0 as an ordinary uid. A random host nonce, SHA and tarball hash must match a completion JSON containing every named check; an empty successful container fails. The uploaded `tolmap-consumer-<sha>-node-<version>` artifacts retain those records. All ten existing runtime checks remain: clean runtime, artifact identity, package contents, CLI, unsupported platform, offline parity, reader cancellation, real Rust repository build, viewer/assets/source/loopback, and launcher signals. An eleventh source-metadata check verifies the tarball's `SOURCE.json` against the separate archive's hash, size, commit and Ubuntu source list, enforces the size budget and excludes `source/`. The host independently verifies this metadata too. CI does not publish automatically.

tolmap@0.1.0 was bootstrapped on 2026-10-22 with a maintainer token through a one-time workflow, because npm accepts a trusted publisher only for a package that already exists. That workflow and the token are no longer needed: every later version publishes through npm trusted publishing (GitHub OIDC), with no stored npm credential.

A maintainer configures the trust once on npmjs.com, under the `tolmap` package: Settings, Trusted Publisher, GitHub Actions, organization `onsager-ai`, repository `tolmap`, workflow filename `npm-publish.yml`, environment `npm-publish`, with "Allow npm publish" enabled. `npm trust` does the same from the CLI. npm documents the GitHub-hosted runner, `id-token: write`, Node.js >= 22.14 and npm >= 11.5.1 requirements, and that npm checks the package's `repository` field against the publishing repository for provenance ([trusted publishers](https://docs.npmjs.com/trusted-publishers/), [`npm trust`](https://docs.npmjs.com/cli/v11/commands/npm-trust/)). The GitHub `npm-publish` environment carries no reviewer approval.

Future versions use only the manual `npm-publish.yml` workflow. Dispatch it on a ref whose HEAD is the accepted commit, provide that exact 40-character SHA, the successful `npm-package.yml` run ID in `package_run_id`, and the confirmation `publish tolmap@<version>`. Publish the source asset first, then run the default dry run. A real publish uses a separate dispatch with `dry_run` set to false.

Both dispatches require a successful same-repository branch packaging run at that SHA. The workflow verifies the package identity, checksums, size budget and corresponding-source archive. It installs the tarball in a temporary npm project and uses checksum-pinned [Duhem v0.9.7](https://github.com/onsager-ai/duhem/releases/tag/v0.9.7) to verify the installed CLI's version and run the Flask and HTTPX offline parity checks. The OIDC job requires a passing verdict from the same dispatch, downloads the same Actions artifact ID and independently checks the tarball's SHA-256 before invoking npm with provenance. The jobs use the original package bytes throughout. The workflow rejects a version already on the registry and verifies that the durable public source asset's SHA-256 and size match the tarball's source metadata and checksum manifest.

To rehearse against an existing package version or before publishing a source asset, set both `dry_run` and `offline_rehearsal` to true. This still verifies the package and local source archive, runs Duhem and verifies the tarball digest immediately before `npm publish --dry-run --offline` with a fresh cache. The rehearsal omits the live registry availability check, public source asset download, and OIDC/provenance job. Use the default dry run for the live release prerequisites. Routine pushes and pull requests use the existing packaging and consumer checks.
