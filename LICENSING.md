# Licensing

Rover QA is dual licensed: free under the GNU AGPL-3.0, or under a commercial licence if the AGPL doesn't fit you.

## Which one do I need?

| You are | Use | Cost |
|---|---|---|
| An individual, hobbyist or student | AGPL-3.0 | Free |
| A researcher or university | AGPL-3.0 | Free |
| An open-source project | AGPL-3.0 | Free |
| A company that runs Rover QA unmodified for its own testing and is fine with the AGPL | AGPL-3.0 | Free |
| A company that modifies Rover QA and offers it to others over a network, and wants to keep its changes private | Commercial licence | Paid |
| A company that embeds Rover QA in a product or service it sells, without publishing that product's source | Commercial licence | Paid |
| A company whose policy forbids AGPL software | Commercial licence | Paid |

If you are unsure, ask. Contact the maintainer through the GitHub profile [mtopcu1](https://github.com/mtopcu1).

## What the AGPL asks of you

- If you modify Rover QA and let other people use it over a network (for example as a hosted service), you must offer those people the source of your modified version under the AGPL.
- If you distribute Rover QA or a modified version, you must give the recipient the source under the AGPL.
- Running Rover QA unmodified for your own team has no further duties.

The full text is in [LICENSE](LICENSE). It is the only legally binding statement. This page is a plain-language guide.

## What stays yours

- **The apps you test.** Rover QA drives your app from the outside, through a browser. Your app, its code and its data stay yours and under your licence.
- **The findings.** Reports, screenshots, replay scripts and GitHub issues that Rover QA produces about your app are yours. We claim no rights to them.

## Commercial licences

A commercial licence replaces the AGPL for your company. It removes the duty to publish changes, allows embedding and resale, and can include support and an agreed service level. Terms are agreed per customer.

## Contributing

Contributors sign a [Contributor Licence Agreement](CLA.md) once. You keep your copyright. The agreement lets the project offer the code under both the AGPL and commercial licences. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Third-party software

Rover QA uses open-source packages, each under its own licence. Most use MIT, Apache-2.0, ISC or BSD licences; a few use others, such as MPL-2.0 and LGPL-3.0-or-later. `pnpm-lock.yaml` lists every package and version, and `pnpm licenses list` prints each package's licence. The container images also contain Node.js, Debian packages and Chromium. See [NOTICE](NOTICE).

Rover QA does not include or distribute the Claude Code CLI. The agent starts a `claude` program that you install in your own agent image ([how](docs/quickstart.md#add-the-claude-cli-to-the-agent-image)) and use under Anthropic's own terms.
