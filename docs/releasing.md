# Releasing

1. Set the same `version` in `hub/package.json` and `node/package.json`, and merge.
2. Push the tag `shift-v<version>`. `shift-release.yml` builds the engine and hub images for both architectures, ties
   the hub to that engine by digest, signs both and makes the GitHub release: `lictory-shift.tar.gz`, what an installation
   needs, `try.sh`, their checksums and attestation, and what is in the images. Both name exactly these images. A version with a `-` is a prerelease and
   does not move `latest`, neither the images nor the links in [Install](install.md).
3. Try it as a stranger would, on a machine that has none of it: the commands in [Install](install.md), and
   `sh update.sh` on an installation of the version before.

Before each release look at the vendors' prices again: `contracts/src/prices.ts` names the pages and the day they were
read.

## What is pinned

Base images by digest in `deploy/`, the engine's own packages in `deploy/engine/pnpm-lock.yaml`
(`node deploy/engine/build.ts --lock` writes it). The coding agents are not in it: machines install them.
When the daily check of `shift-engine.yml` fails, move the one that has the fix and release.

## A new version of the engine

Put its tag and full commit in `deploy/engine/source.json` and run `pnpm engine`, then
`node deploy/engine/build.ts --lock`. Run all tests, also with the engine image, and look at a live workspace.
`deploy/engine/brand` fails the build, and `adapt.test.ts` the tests, when a place that Shift changes is gone.

## The repository on GitHub

`shift-engine.yml` also tries the agents every morning, in the versions Automatic would take. When one fails, the engine or our start of it needs
a fix; until then people fix the version before.

Before the repository goes public: make both packages on GHCR public after the first release, and turn on private vulnerability reporting.
