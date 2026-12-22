# Releasing

1. Set the same `version` in `hub/package.json` and `node/package.json`, and merge.
2. Push the tag `shift-v<version>`. `shift-release.yml` builds the engine and hub images for both architectures, ties
   the hub to that engine by digest, signs both and makes the GitHub release. A version with a `-` is a prerelease and
   does not move `latest`.

Never push upstream's tags: they would start upstream's workflows. Push `shift/main` and one `shift-v` tag by name.

## A new upstream version

`node scripts/sync-upstream.ts <tag>` merges it. Then rebuild the engine, run all tests, also with the engine image, and
look at a live workspace. `deploy/engine/brand` fails the build when upstream changed something it has to rename.

## The repository on GitHub

Upstream's workflows come along but need its secrets and runners, so only `shift-ci.yml` and `shift-release.yml` are
enabled. After an upstream merge that adds workflows, disable the new ones:

```sh
gh workflow list --all --limit 200 --json id,path,state \
  --jq '.[] | select(.state == "active") | select(.path | test("/shift-") | not) | .id' | xargs -rn1 gh workflow disable
```

Before the repository goes public: make both packages on GHCR public after the first release, and turn on private
vulnerability reporting.
