# Releasing Kebivo

A release is a `vX.Y.Z` tag, a multi-platform image on GHCR and a GitHub Release. Security reports go through GitHub private vulnerability reporting (`SECURITY.md`). Kebivo is licensed under Apache-2.0 (`LICENSE`).

The sole version source is `pyproject.toml`. The container build accepts `KEBIVO_VERSION`, `KEBIVO_REVISION`, `KEBIVO_CREATED`, and `KEBIVO_SOURCE` build arguments and writes OCI title, version, revision, created, source, and license (`Apache-2.0`) labels. Compose builds `kebivo:${KEBIVO_VERSION:-local}` locally; it never pulls a registry image by default. The published image is `ghcr.io/ocnai/kebivo:<version>` for `linux/amd64` and `linux/arm64`; `latest` points at the highest release. `GET /api/v1/admin/settings` and `python -m kebivo.cli version` show the version to administrators. Health responses do not include it.

From a clean checkout:

```sh
make release-check VERSION=X.Y.Z PREVIOUS_REF=<previous-release-tag-or-baseline-commit>
```

The check verifies the version and clean tree, and that `README.md`, `docs/quickstart.md` and `docs/self-hosting.md` name only `ghcr.io/ocnai/kebivo:X.Y.Z` and download files only from `raw.githubusercontent.com/OCNAI/kebivo/vX.Y.Z` for this release. It lists pull requests merged since `PREVIOUS_REF` that changed `kebivo/`, `frontend/src/` or `sdk/` (tests excluded) without touching `CHANGELOG.md`, for you to check against the changelog (`scripts/changelog-gaps.sh PREVIOUS_REF` prints the same list on any branch), and fails if `CHANGELOG.md` still has `## Unreleased` or does not start with `## X.Y.Z — YYYY-MM-DD`. It then runs `make check`, `make audit`, a labelled local image build, a scan of that image with the trivy image pinned in `.github/workflows/vulnerability-watch.yml` (fails on any fixable HIGH or CRITICAL vulnerability), a first-run check (the README `docker run` line on a fresh volume prints a `Kebivo setup:` URL and leaves its `/data` files at mode 0600, a second container on that volume exits with the one-line lock message while the first keeps serving, the same volume mounted `:ro` exits with the one-line `Cannot write to /data` message, and `SECRET_KEY=bad` prints one line), `make smoke`, `make e2e`, and the image-to-image upgrade check. It prints the local image ID. The upgrade check uses a temporary worktree, two local images, and a disposable Docker volume. It initializes the older image through its API, starts the current image on the same volume, checks that it left exactly one `pre-upgrade-*.sqlite3` that passes `PRAGMA integrity_check` when it had to migrate (none when the old volume was already at head), existing table counts and content hashes, group integrity, old credentials, and a new token-authenticated submission. It removes its temporary containers, volume, and worktree on exit. Use the previous release tag. For 0.1.0, the first release, use the root commit of the public repository.

If the image scan fails, rebuild without the layer cache first (`docker build --pull --no-cache .`; the build runs `apt-get upgrade`, so a fresh build often picks up the fix) and rerun the check. If it still fails, bump the base image in `Dockerfile` or the affected dependency.

## Publishing

1. Branch `release/X.Y.Z` from `next` and bump the version there: `pyproject.toml`, `sdk/python/pyproject.toml`, `sdk/typescript/package.json`, `frontend/package.json` and the two top entries of `frontend/package-lock.json`, `server.json` (`version` and the image tag in `identifier`), `uv.lock`, the image tag in `README.md`, `docs/quickstart.md`, `docs/self-hosting.md` and `examples/frameworks/langchain/README.md`. Rename `## Unreleased` in `CHANGELOG.md` to `## X.Y.Z — YYYY-MM-DD`. `make check` fails on any missed version string.
2. On that branch, after the bump, regenerate the screenshots: run `make e2e-ui SCREENSHOTS=1` and commit the changed `docs/images/*.png` and `docs/assets/screenshots/inbox.png`, so the README and quickstart show this release's UI and version (the run fails if Settings does not show X.Y.Z). Look at each image before committing. Then run `make release-check` and merge to `main` with green CI.
3. Push an annotated tag `vX.Y.Z` on that commit. `.github/workflows/release.yml` runs `make release-check` (the upgrade check starts from the previous `v*.*.*` tag, or the root commit if there is none), then builds `linux/amd64` and `linux/arm64` with QEMU and pushes only `ghcr.io/ocnai/kebivo:X.Y.Z` with the workflow's `GITHUB_TOKEN`. It checks the labels on both platforms and runs `scripts/first-run-check.sh` against the pushed digest on each platform. Only then does it point `:latest` at that digest with `docker buildx imagetools create`, and only if the tag is the highest `vX.Y.Z` tag, so a patch to an older line never moves `latest` backwards. If a platform fails to start, `:X.Y.Z` exists but `latest` is unchanged: fix, and release the next patch version. Manual dispatch of the same workflow runs the checks and builds and starts each platform locally, without pushing.
4. Create the GitHub Release from the tag, with notes taken from `CHANGELOG.md`.
5. Check that the image pulls without a login: `docker logout ghcr.io; docker pull ghcr.io/ocnai/kebivo:X.Y.Z`. A new GHCR package starts private; an organization owner makes it public once under the package's **Package settings**.
6. Run the **MCP Registry** workflow (`.github/workflows/mcp-registry.yml`, manual dispatch) to publish `server.json`. See [MCP Registry metadata](mcp-registry.md).
7. Update the kebivo.com feature copy and the docs index (`docs/index.md`) so both name this release's headline feature, then publish kebivo.com and docs.kebivo.com from the released commit.

Renew `/.well-known/security.txt` on both kebivo.com and docs.kebivo.com before its `Expires` date.

## Repository history

The public repository `OCNAI/kebivo` started from a single root commit made with `scripts/prepare-public-history.sh`, which builds a one-commit `public-main` branch from a clean `main` and checks it for private markers before it is pushed. Development history before that commit is not public.
