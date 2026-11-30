---
reviewed: 2026-11-30
---

# Verify a release

Check that a Rover QA release, its source archive or an image came from this repository's release workflow and wasn't changed on the way. For admins who pull the images and anyone who repackages the source.

Deeper: [SECURITY.md](../../SECURITY.md) (how to report a problem), [decision RL2](../reference/decisions/RL2.md) (why keyless signing).

## What is signed

Every release is signed with [Sigstore](https://www.sigstore.dev/) keyless signing: the release workflow proves who it is with GitHub's OIDC token, so there is no key to leak. Signatures and provenance land in Sigstore's public transparency log.

```mermaid
flowchart LR
  WF["release.yml<br/>(GitHub Actions)"] -- OIDC token --> Fulcio["Sigstore<br/>certificate"]
  WF --> Img["Images on GHCR<br/>control, agent, host"]
  WF --> Assets["Release assets<br/>source archive, SBOM"]
  Fulcio --> Sig["cosign signatures"]
  Fulcio --> Prov["SLSA build provenance"]
  Sig --> Img & Assets
  Prov --> Img & Assets
```

| Release asset | What it is |
|---|---|
| `roverqa-<VERSION>.tar.gz` | The tagged source tree |
| `roverqa-<VERSION>.cdx.json` | CycloneDX SBOM of the production dependencies |
| `*.sigstore.json` | cosign signature bundle of the file with the same name |
| `roverqa-<VERSION>.intoto.jsonl` | Signed SLSA build provenance of the archive and the SBOM |

> [!NOTE]
> The 0.1.0 images were published before signing started, so they have no cosign signature or provenance attestation. The 0.1.0 release assets are signed. Images are signed from the next release on.

## Before you start

- [cosign](https://docs.sigstore.dev/cosign/system_config/installation/) 2.4 or later.
- [GitHub CLI](https://cli.github.com/) 2.49 or later, signed in (`gh auth login`).

## Steps

1. **Download the release assets** (bash, any folder):

   ```bash
   gh release download v<VERSION> --repo mtopcu1/roverqa
   ```
   - `<VERSION>`: the release, e.g. `0.1.0`.

2. **Verify the source archive's signature** (bash, same folder):

   ```bash
   cosign verify-blob roverqa-<VERSION>.tar.gz \
     --bundle roverqa-<VERSION>.tar.gz.sigstore.json \
     --certificate-identity-regexp '^https://github\.com/mtopcu1/roverqa/\.github/workflows/release\.yml@refs/(heads/main|tags/v.+)$' \
     --certificate-oidc-issuer https://token.actions.githubusercontent.com
   ```
   - `<VERSION>`: as in step 1. For the SBOM, use `roverqa-<VERSION>.cdx.json` and its `.sigstore.json`.

   You should see `Verified OK`.

3. **Verify the build provenance** (bash, same folder):

   ```bash
   gh attestation verify roverqa-<VERSION>.tar.gz --repo mtopcu1/roverqa --bundle roverqa-<VERSION>.intoto.jsonl
   ```
   - `<VERSION>`: as in step 1. Leave out `--bundle ...` to check against the attestation stored on GitHub instead.

4. **Verify an image** before you pull it (bash, anywhere):

   ```bash
   cosign verify ghcr.io/mtopcu1/roverqa/<IMAGE>:<VERSION> \
     --certificate-identity-regexp '^https://github\.com/mtopcu1/roverqa/\.github/workflows/release\.yml@refs/(heads/main|tags/v.+)$' \
     --certificate-oidc-issuer https://token.actions.githubusercontent.com
   ```
   - `<IMAGE>`: `control`, `agent` or `host`.
   - `<VERSION>`: as in step 1, without the `v`. Not 0.1.0 (see the note above).

5. **Verify the image's provenance** (bash, anywhere):

   ```bash
   gh attestation verify oci://ghcr.io/mtopcu1/roverqa/<IMAGE>:<VERSION> --repo mtopcu1/roverqa
   ```
   - `<IMAGE>`, `<VERSION>`: as in step 4.

## Check it works

Both `gh attestation verify` commands end with this line:

```text
✓ Verification succeeded!
```

`cosign verify` prints the verified signatures as JSON and the line `The cosign claims were validated`.

## Troubleshooting

| Error | Fix |
|---|---|
| `none of the expected identities matched` | Copy the `--certificate-identity-regexp` value exactly. A fork's releases are signed by the fork's workflow, not this one. |
| `no matching signatures` on an image | The image is from 0.1.0, which was published before signing started, or the tag isn't a release. |
| `no attestations found` | Check `--repo mtopcu1/roverqa` and the file name. A file you rebuilt yourself has another digest. |
| `gh: unknown command "attestation"` | Update the GitHub CLI to 2.49 or later. |
| `Error: bundle ... does not exist` | Run the command in the folder where step 1 downloaded the assets. |

## Reference

| Field | Value |
|---|---|
| Certificate issuer | `https://token.actions.githubusercontent.com` |
| Certificate identity | `https://github.com/mtopcu1/roverqa/.github/workflows/release.yml@refs/heads/main` (a release cut by release-please, or a run by hand) or `...@refs/tags/v<VERSION>` (a tag pushed by hand) |
| Workflow | [`.github/workflows/release.yml`](../../.github/workflows/release.yml) |
