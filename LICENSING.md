# Licensing

Rover QA is dual licensed: free under the GNU AGPL-3.0, or under a commercial licence if the AGPL doesn't fit you.

This page is a plain-language guide, not legal advice.

## Which one fits?

Common cases. The licence text, not this table, decides what applies to you.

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

## What the AGPL says

The sections of [LICENSE](LICENSE) that matter most for Rover QA:

| Situation | Section of the AGPL |
|---|---|
| Running Rover QA | §2 "Basic Permissions": "This License explicitly affirms your unlimited permission to run the unmodified Program." |
| Modifying Rover QA and letting others use it over a network | §13 "Remote Network Interaction": "if you modify the Program, your modified version must prominently offer all users interacting with it remotely through a computer network (if your version supports such interaction) an opportunity to receive the Corresponding Source of your version" |
| Distributing Rover QA or a modified version | §4 "Conveying Verbatim Copies", §5 "Conveying Modified Source Versions" and §6 "Conveying Non-Source Forms" |

The full text is in [LICENSE](LICENSE). It is the only legally binding statement.

## Your apps and findings

- **The apps you test.** Rover QA drives your app from the outside, through a browser. Your app's code is not part of Rover QA.
- **The findings.** Rover QA stores the reports, screenshots and replay scripts it produces in your own control server, and files issues in the GitHub repository you configure. The maintainer claims no rights to them.

## Commercial licences

A commercial licence is a separate agreement with the copyright holder, with terms agreed per customer. It can replace the AGPL for your company, cover keeping changes private, embedding and resale, and include support and an agreed service level. The signed agreement sets what is allowed.

## Contributing

Contributors sign a [Contributor Licence Agreement](CLA.md) once. The agreement states: "You keep the copyright in Your Contribution." Its [section 1](CLA.md#1-licence-to-the-maintainer) lists the rights it grants, including the right to offer Your Contribution "under the GNU AGPL-3.0, under commercial licences". See [CONTRIBUTING.md](CONTRIBUTING.md).

## Third-party software

Rover QA uses open-source packages, each under its own licence. Most use MIT, Apache-2.0, ISC or BSD licences; a few use others, such as MPL-2.0 and LGPL-3.0-or-later. `pnpm-lock.yaml` lists every package and version, and `pnpm licenses list` prints each package's licence. The container images also contain Node.js, Debian packages and Chromium. See [NOTICE](NOTICE).

Rover QA does not include or distribute the Claude Code CLI. The agent starts a `claude` program that you install in your own agent image ([how](docs/quickstart.md#add-the-claude-cli-to-the-agent-image)) and use under Anthropic's own terms.
