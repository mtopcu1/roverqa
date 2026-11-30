# Security policy

## Supported versions

Rover QA is pre-1.0 and has one maintainer. Security fixes are made for the latest release only.

| Version | Supported |
|---|---|
| Latest release (`ghcr.io/mtopcu1/roverqa/*:<latest tag>`) | Yes |
| `main` | Best effort: fixes land here first |
| Older releases | No: upgrade to the latest release |

## Report a vulnerability

> [!IMPORTANT]
> Do **not** open a public issue, pull request or discussion for a security problem.

1. Open a private report: <https://github.com/mtopcu1/roverqa/security/advisories/new> (GitHub private vulnerability reporting; also on the repository's **Security** tab → **Report a vulnerability**). Only the maintainer and you can see it.
2. Describe the problem, the affected version or commit, and the steps to reproduce it. A proof of concept helps.
3. Leave out real secrets, tokens and personal data. Use made-up values.

**Response time: we confirm every report within 7 days.** What happens next:

| When | What |
|---|---|
| Within 7 days | We confirm we received the report. |
| Within 30 days | We share our assessment and a plan, or a fix. |
| After the fix ships | We publish an advisory and credit you, unless you prefer not to be named. |

## What counts

In scope: the control server and dashboard, the agent and host images, the compose files in `deploy/`, and the release workflow.

Rover QA runs with strong privileges by design. These are documented behaviours, not vulnerabilities:

| Behaviour | Why |
|---|---|
| The host supervisor mounts the Docker socket | It starts agent containers. Socket access is root on that machine: use dedicated test hosts. |
| Agents drive a real browser against the target app with the test credentials you give them | That is the product. Use test accounts, never real ones. |
| Anyone with the admin password can read and change all settings | There is one admin account. Keep control on localhost or a private network, behind TLS. |

Problems in those areas still count when they go beyond the documented behaviour, for example a way around the admin password, a secret leaking into logs, screenshots or issues, or an agent token that works for another job.

## Verify a release

Images and release assets are signed keyless with Sigstore and carry SLSA build provenance. To check a release before you run it, follow [docs/security/verify-a-release.md](docs/security/verify-a-release.md).

## Past reviews

| Date | Report |
|---|---|
| November 2026 | [docs/security/review-2026-11.md](docs/security/review-2026-11.md) |

## Hardening checklist

- Set a long random `ROVERQA_ADMIN_PASSWORD` and `ROVERQA_ENCRYPTION_KEY` (compose refuses to start without them).
- Keep the published ports on `127.0.0.1` (the default). Reach control over a private network, an SSH tunnel or a TLS reverse proxy.
- Pin an image version (`ROVERQA_VERSION`), [verify it](docs/security/verify-a-release.md), and upgrade when a release fixes a security issue.
