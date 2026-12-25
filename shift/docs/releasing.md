# Releasing

1. Set the same `version` in `hub/package.json` and `node/package.json`, merge, and wait until both workflows are green on
   that commit: the release does not look. A bigger one goes out as `<version>-rc.1` first.
2. Push the tag `shift-v<version>`. `shift-release.yml` builds the engine and hub images for both architectures, ties
   the hub to that engine by digest, signs both and makes the GitHub release: `lictory-shift.tar.gz`, what an installation
   needs, `try.sh`, their checksums and attestation, and what is in the images. Both name exactly these images. A version with a `-` is a prerelease and
   does not move `latest`, neither the images nor the links in [Install](install.md).
3. Try it as a stranger would, on a machine that has none of it: the commands in [Install](install.md), `try.sh` up to
   the merge of its first job, and `sh update.sh` on an installation of the version before.

Before each release look at the vendors' prices again: `contracts/src/prices.ts` names the pages and the day they were
read.

Never push upstream's tags: they would start upstream's workflows. Push `main` and one `shift-v` tag by name.

## What is pinned

Base images by digest in `deploy/`, the engine's own packages in `deploy/engine/pnpm-lock.yaml`
(`node deploy/engine/build.ts --lock` writes it). The coding agents are not in it: machines install them.
Packages in the engine's bundle come
from the root `pnpm-lock.yaml`; a fix that upstream does not have yet is an override in `pnpm-workspace.yaml`. When the
daily check of `shift-engine.yml` fails, move the one that has the fix and release. What cannot be moved is in
`deploy/grype.yaml`, with the reason.

## A new upstream version

`node scripts/sync-upstream.ts <tag>` merges it. Where its docs conflict with our wording, take theirs and reword them again. Then rebuild the engine, run all tests, also with the engine image, and
look at a live workspace. `deploy/engine/brand` fails the build when upstream changed something it has to rename.

## The repository on GitHub

Upstream's workflows come along but need its secrets and runners, so only the three `shift-` ones are
enabled. After an upstream merge that adds workflows, disable the new ones:

```sh
gh workflow list --all --limit 200 --json id,path,state \
  --jq '.[] | select(.state == "active") | select(.path | test("/shift-") | not) | .id' | xargs -rn1 gh workflow disable
```

`shift-engine.yml` also tries the agents every morning, in the versions Automatic would take. When one fails, the engine or our start of it needs
a fix; until then people fix the version before.

Both packages on GHCR are public, as the repository is. A new package may not be: pull it once without signing in.
