---
id: RL1
title: "Releases are cut by release-please from Conventional Commit PR titles"
status: active
superseded_by:
area: releases
---

## Decision

**Releases are cut by release-please from Conventional Commit PR titles.** Trunk-based on `main`: the `pr-title` check requires `type(scope): summary` on every PR, and Mergify squash-merges with the PR title, `(#<number>)` and the PR body, without trailers. release-please (manifest mode, one `node` component) keeps a release PR with one version for the whole product: root and every `packages/*/package.json` (`extra-files`). Before 1.0 `feat` and breaking changes bump the minor version. The first release is `0.1.0`, and only commits after `bootstrap-sha` count. The CHANGELOG shows Features, Bug fixes, Performance, Documentation and Reverts; `refactor`, `test`, `ci`, `build` and `chore` are hidden. The maintainer merges the release PR by hand (label `release`, never queued). The same run tags `vX.Y.Z`, copies the CHANGELOG section into the GitHub Release and calls `release.yml` to push the images. [`release-please-config.json`, `.github/workflows/release-please.yml`, `.github/workflows/pr-title.yml`, `.mergify.yml`]

## Reason

Many parallel sessions merge small PRs all day, so a changelog written by hand would lag. Squash titles already describe each change, and a check on them costs nothing. There is no Security section, because release-please groups entries only by commit type, not scope or footer, so security fixes are `fix` entries plus a GitHub advisory. The images are built in the release-please run because a tag created with `GITHUB_TOKEN` doesn't start other workflows, and a PAT would be one more long-lived secret.
