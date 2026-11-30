---
id: RL2
title: "Releases are signed keyless with Sigstore and carry SLSA build provenance"
status: active
superseded_by:
area: releases
---

## Decision

**Releases are signed keyless with Sigstore and carry SLSA build provenance.** `release.yml` signs every image it pushes by digest with `cosign sign` and attests its build provenance with `actions/attest-build-provenance`, pushed to GHCR next to the image. A second job attaches to the GitHub release the tagged source (`roverqa-<version>.tar.gz`, from `git archive`), a CycloneDX SBOM of the production dependencies (`pnpm sbom`), a `.sigstore.json` cosign bundle for each, and their provenance as `roverqa-<version>.intoto.jsonl`. Both jobs sign with the workflow's GitHub OIDC token: no key, no secret, no bought certificate. Run by hand with "Assets only", the workflow signs and attaches the assets of an existing release without rebuilding the images; "Dry run" skips the upload. The jobs ask only for `id-token: write` and `attestations: write`, plus `packages: write` (images) or `contents: write` (release upload). How users verify: `docs/security/verify-a-release.md`. [`.github/workflows/release.yml`, `.github/workflows/release-please.yml`]

## Reason

A key would have to live in a repository secret and be rotated, and a stolen key signs anything. A keyless certificate is valid for minutes and names the exact workflow and ref that signed, which is what a user wants to check. The asset names follow what verifiers and the OpenSSF Scorecard look for (`.sigstore.json`, `.intoto.jsonl`). The archive comes from `git archive` of the tag, so it's byte-for-byte reproducible and anyone can compare it with the tag. Images keep BuildKit's own provenance and SBOM as well; the attestation adds a signature that `gh attestation verify` checks.
