# Contributing to Rover QA

Thanks for helping. This page covers the dev setup, the checks a PR must pass, and the few rules that keep parallel work from colliding.

## Dev setup

You need Node.js 22 (see `.nvmrc`), Corepack (ships with Node) and, for the end-to-end test, Docker 24+ with Compose v2.

1. Clone and install (bash):

   ```bash
   git clone https://github.com/mtopcu1/roverqa.git && cd roverqa
   corepack enable
   pnpm install --frozen-lockfile
   ```

2. Check it works:

   ```bash
   pnpm typecheck && pnpm lint && pnpm test
   ```

   All three should finish without errors.

3. Optional: install Playwright's Chromium so the agent's real-browser tests (replay, `route_to`, drag, date inputs) run too. Without it they are skipped locally; in CI they must run (bash, repo root):

   ```bash
   pnpm --filter @roverqa/agent exec playwright install chromium
   ```

   Check it works: `pnpm --filter @roverqa/agent test` reports no skipped tests.

To run the whole stack from your checkout, follow [docs/quickstart.md](docs/quickstart.md) and add `--build` to `docker compose up`.

## Checks

CI runs these on every pull request. Run them locally before you push.

| Check | Command (bash, repo root) | What it does |
|---|---|---|
| `check` | `pnpm typecheck && pnpm lint && pnpm test` | TypeScript, Biome lint and format (warnings fail too), unit tests. Installs Playwright's Chromium first: the agent's real-browser tests fail the job when it is missing |
| `e2e` | `bash e2e/run.sh` | The whole stack in Docker with a fake brain and a mock vision endpoint; see [e2e/README.md](e2e/README.md) |
| Unused code | `pnpm knip` | Part of `check`: no unused files or dependencies, and no imports of a package the workspace does not declare. Settings and exceptions are in `knip.jsonc` |
| Runner guard | `node scripts/ci/check-runs-on.mjs` | Part of `check`: every `runs-on` that can pick a self-hosted runner sends fork PRs to GitHub-hosted runners |
| `mutation` | `node stryker/run.mjs --base origin/main` | Only when a decision module changes: Stryker mutates the changed lines; see [Mutation tests](#mutation-tests) |
| `private-terms` | (CI only) | Blocks private names; see [Public repo, generic content](#public-repo-generic-content) |
| `gitleaks` | `gitleaks git .` (optional locally) | Secret scan over the PR's commits, rules in `.gitleaks.toml` |
| `vale`, `markdownlint`, `docs-gen-drift`, `review-dates` | `pnpm docs:lint && pnpm docs:gen:check && pnpm docs:test && pnpm docs:review-dates` | Docs prose style, Markdown structure, reference tables generated from the code and `decisions.md` generated from the decision files (`pnpm docs:gen` rewrites them), and each user doc's `reviewed:` date. See [docs/STYLE.md](docs/STYLE.md#check-the-docs) |

`pnpm lint:fix` fixes most lint and format issues.

### Quality gates

The `gates` job keeps code quality from drifting back. Each gate is a **ratchet**: today's numbers are a baseline committed under `scripts/ci/baselines/`, and the job fails only when a pull request makes one worse. Getting better never fails; lower the baseline in the same pull request to keep the gain.

| Gate | Command (bash, repo root) | Fails when | Baseline |
|---|---|---|---|
| Import cycles and package boundaries | `pnpm gate:deps` | A new import cycle, or a package imports another package's code: the dashboard imports control, agent or host; agent or host imports control; any package imports a package other than `@roverqa/shared`; or a file reaches into another package by relative path. Rules in `.dependency-cruiser.cjs` | `depcruise-known.json` (the violations that existed when the gate was added) |
| Duplication | `pnpm gate:dup` | More clones, or more duplicated lines, than the baseline: jscpd over `packages/*/src`, at least 12 lines and 90 tokens, tests and `dashboard/src/data/fixtures.ts` left out (`.jscpd.json`) | `duplication.json` |
| Size | `pnpm gate:size` | A file in `packages/*/src` goes over 800 lines, or a function (any function, method or arrow function, nested ones included) over 100 lines, that wasn't over before; or a listed one grows. Code that moves to another file under the same name is not new | `size.json`: each offender and its size |
| Type escapes | `pnpm gate:escapes` | A package's production code (`packages/*/src`) has more `any`, non-null `!`, `as` casts (`as const` doesn't count), `biome-ignore` or `@ts-` comments than the baseline | `escapes.json`: counts per package |

Change a baseline on purpose, for example after fixing a cycle, splitting a big function, or when a copy or an escape must stay:

1. Regenerate the baseline (bash, repo root):

   ```bash
   node scripts/ci/<GATE>.mjs --update
   ```

   - `<GATE>`: `duplication`, `size` or `escapes`. For import cycles and boundaries, run `pnpm gate:deps:baseline` instead.

2. Check it works: the gate's command in the table passes. Commit the changed file under `scripts/ci/baselines/` and say in the pull request why the number went up.

| Problem | Fix |
|---|---|
| `error no-circular: a.ts → b.ts → a.ts` | Move what both files need into a third module that imports neither. |
| `error only-shared-is-shared` or `no-relative-cross-package` | Move the code both packages need into `packages/shared` (a contract change: its own PR first) and import it as `@roverqa/shared`. |
| `duplication: clones: 2 (baseline 1)` | The log lists each clone as `file:lines = file:lines`. Factor the repeated code into one function. |
| `size: <FILE> :: <FUNCTION>: 120 lines, over the limit of 100` | Split the function: pull out a helper or a sub-component. The name is its place in the file (`outer > inner`, `Class.method`, `callee(…)` for a callback). |
| `escapes: control: cast 209, baseline 208` | The log lists the casts in the files your branch changed. Type it instead: a type guard, a zod parse, a narrower type. |
| A gate passes locally but fails in CI | Merge `origin/main` first: the baseline is compared with your branch merged into `main`. |

#### Dependency gates

These run in the `Supply chain` workflow when a pull request changes dependencies, and nightly; dependency review runs on every pull request. They check against an allowlist or a severity rule, not a baseline.

| Gate | Command (bash, repo root) | Fails when | Allowlist or exceptions |
|---|---|---|---|
| Licences | `pnpm gate:licences` | A production dependency (transitively, from `pnpm-lock.yaml`) has a licence that isn't permissive, LGPL or MPL: GPL-only, third-party AGPL, SSPL, BUSL, or none or unknown | `scripts/ci/licence-policy.json` |
| Vulnerabilities | `pnpm gate:osv` (needs [`osv-scanner`](https://google.github.io/osv-scanner/) on the `PATH`) | `pnpm-lock.yaml` has a high or critical vulnerability (CVSS 7.0 or more, or the advisory says so) with a fixed version. The nightly run reports every one and fails on the same ones | `osv-scanner.toml` |
| Dependency review (pull requests, `Dependency review` workflow) | none: runs on GitHub from the dependency graph | The pull request adds a runtime (or unknown-scope) dependency with a known high or critical vulnerability, fixed or not, or one whose licence isn't on the licences allowlist | The licence gate's allowlist: `allow`, plus `reviewed` and our own packages skipped |

Change an allowlist or add an exception:

1. Licences: if a package's `license` field is missing or wrong but its licence file is allowed, add it to `reviewed` in `scripts/ci/licence-policy.json`, pinned to its version:

   ```json
   "reviewed": {
     "<PACKAGE>@<VERSION>": { "licence": "<SPDX_ID>", "note": "<WHAT_YOU_READ_AND_WHERE_IT_COMES_FROM>" }
   }
   ```

   - `<PACKAGE>@<VERSION>`: as the gate printed it.
   - `<SPDX_ID>`: the licence in its `LICENSE` file, as an [SPDX id](https://spdx.org/licenses/).

2. Vulnerabilities: update the dependency first (bash, repo root):

   ```bash
   pnpm update --recursive <PACKAGE>
   ```

   - `<PACKAGE>`: the package the gate named. A transitive one may need an `overrides` entry in `pnpm-workspace.yaml`.

   Only if it can't affect Rover QA, ignore it in `osv-scanner.toml` with a `reason` and an `ignoreUntil` date (the file shows the format).

3. Check it works: `pnpm gate:licences` or `pnpm gate:osv` passes.

| Problem | Fix |
|---|---|
| `licences: pnpm listed no production dependencies` | Run `pnpm install` first: pnpm reads the licences from the installed packages. |
| `licences: ... reviews <PACKAGE>@<VERSION>, which is no longer installed` | The version moved on: read the new version's licence file, then update or remove the `reviewed` entry. |
| `osv-scanner: command not found` | Install it from its [releases page](https://github.com/google/osv-scanner/releases), or let CI run it. |

#### Nightly scans

These report instead of failing: findings go to code scanning for triage.

| Gate | Where | Checks | Act on it |
|---|---|---|---|
| Semgrep | `Semgrep` workflow: nightly and on dispatch | Semgrep OSS with `p/typescript`, `p/nodejsscan` and `p/secrets` over the default branch; findings go to **Security → Code scanning** (category `semgrep`), beside CodeQL | Fix the finding, or dismiss it there with a reason. A pull request that changes the workflow runs a dry scan (SARIF artifact, no upload) |

Run the scan locally (bash, repo root):

```bash
pipx run semgrep==<VERSION> scan --metrics=off --config p/typescript --config p/nodejsscan --config p/secrets
```

- `<VERSION>`: `SEMGREP_VERSION` in `.github/workflows/semgrep.yml`.

Check it works: the last line reads `Ran <N> rules on <N> files`.

| Problem | Fix |
|---|---|
| `Unable to connect to proxy` or a timeout fetching `semgrep.dev` | The rulesets come from the Semgrep registry: allow `semgrep.dev` in your network. |
| A finding that can't apply to Rover QA | Dismiss it in code scanning as "false positive" or "won't fix", with the reason. |

### Where CI runs

By default every job runs on GitHub-hosted `ubuntu-latest`. Two repository variables move the jobs to self-hosted runners; delete them to go back. They apply only to pull requests from branches of this repository: a pull request from a fork always runs on GitHub-hosted runners.

> [!CAUTION]
> **Never let a fork's code reach a self-hosted runner.** Every self-hosted `runs-on` sends fork PRs to `ubuntu-latest`, and the `check` job fails when one doesn't (`node scripts/ci/check-runs-on.mjs`). But a fork PR runs its own copy of the workflow files, so that guard alone can't stop a fork that edits them. While self-hosted runners are registered on a public repo:
>
> - set **Settings → Actions → General → Fork pull request workflows** to require approval for all outside contributors;
> - read every change under `.github/` in a fork PR before you approve its run;
> - run the runners as ephemeral (`--ephemeral`, a fresh VM or container per job), on machines that hold no secrets and run no live stacks.

| Variable | Jobs | Example value |
|---|---|---|
| `RQ_RUNS_ON` | Every pull-request job except `e2e`: `check`, `gates`, `links`, `private-terms`, `gitleaks`, the docs jobs and the mutation `gate` | `["self-hosted","<LABEL>"]` |
| `RQ_RUNS_ON_E2E` | `e2e` only | `["self-hosted","<E2E_LABEL>"]` |

- `<LABEL>`: a label every runner in the pool has.
- `<E2E_LABEL>`: a label only **one** runner per Docker host has. `e2e/run.sh` uses a fixed Compose project, fixed ports and shared image tags, so two `e2e` jobs on one Docker daemon collide.

The value is a JSON `runs-on` value: a string or a list of labels. The release workflow always runs on GitHub-hosted runners.

1. Prepare each self-hosted runner machine once (bash, as root on the runner machine): Docker with Compose v2, and the Playwright system libraries. Both pools need the libraries: `e2e` and `check` (the agent's browser tests) run Chromium.

   ```bash
   npx -y playwright@<PLAYWRIGHT_VERSION> install-deps chromium
   ```

   - `<PLAYWRIGHT_VERSION>`: the `@playwright/test` version in `pnpm-lock.yaml`.

   On self-hosted runners the `e2e` and `check` jobs skip the steps that need `sudo` (freeing disk space, `--with-deps`), and `e2e` uses the Docker daemon's own layer cache instead of the GitHub Actions cache.

2. Point the jobs at the runners (bash, any machine with an authenticated `gh`):

   ```bash
   gh variable set RQ_RUNS_ON --body '["self-hosted","<LABEL>"]'
   gh variable set RQ_RUNS_ON_E2E --body '["self-hosted","<E2E_LABEL>"]'
   ```

3. Go back to GitHub-hosted runners, for example before the self-hosted runners go offline (bash):

   ```bash
   gh variable delete RQ_RUNS_ON
   gh variable delete RQ_RUNS_ON_E2E
   ```

> [!WARNING]
> Jobs wait in the queue while no online runner has their label. Delete the variables before the runners go offline.

### Mutation tests

Stryker changes the code of the decision modules one small edit (a *mutant*) at a time and runs the package's tests. A mutant that no test catches *survives*: some behaviour has no test. The modules and their thresholds are in `stryker/targets.mjs`.

| Run | When | What | Fails |
|---|---|---|---|
| `gate` | A pull request changes one of the modules | Only the changed lines, incremental per branch | When a target's score is under its threshold: 90 for the finding gate and timing rules, 70 for the rest |
| `gate` | A pull request changes a target package's tests | The whole target, re-running only the mutants whose tests changed since the nightly | When a file's score drops (see `ratchet`) |
| `nightly` | Every night, or by hand from the Actions tab | Every mutant, one job per target | Never; the HTML report is an artifact |
| `ratchet` | After `nightly` | Each file's score | When a file is under its floor (`stryker/floors.json`, else its target's threshold) or dropped more than 2 points since the last passing night |

1. Run the gate on your branch before you push (bash, repo root):

   ```bash
   node stryker/run.mjs --base origin/main
   ```

2. Or run every mutant of one target (bash, repo root):

   ```bash
   node stryker/run.mjs --all --only <TARGET>
   ```

   - `<TARGET>`: `control-core`, `control`, `agent` or `shared`.

3. Open the report: `reports/stryker/<TARGET>/index.html`.

Add a test for each surviving mutant that changes an outcome. When a mutant can't change behaviour (an *equivalent* mutant), mark it on the line above:

```ts
// Stryker disable next-line <MUTATOR>: equivalent, <WHY>
```

> [!NOTE]
> Stryker runs in place: it edits the files in your checkout and puts them back at the end. Don't edit code while it runs, and run `git status` after a run you stopped with Ctrl-C.

| Problem | Fix |
|---|---|
| `There were failed tests in the initial test run` | The package's tests fail without any mutant. Run `pnpm --filter <PACKAGE> test` and fix them first. |
| Files changed after a stopped run | Check `git diff`, then `git restore <FILE>` for each file Stryker left changed. The originals are also in `.stryker-tmp/<TARGET>/`. |
| `no changed line, skipped` for every target | Your branch doesn't change a module, or `origin/main` is stale: `git fetch origin main`. |
| `ratchet`: `<FILE>: <SCORE> dropped …` or `is under the floor` | A test that killed mutants was removed or weakened. Open the target's report, add tests for the new survivors and re-run the nightly. Never lower a floor to get green. |
| `tests changed, but there are no nightly results` | No nightly has passed yet, so the gate can't compare; the next nightly checks it. |

### Property tests

Files named `*.fuzz.test.ts` are property tests ([fast-check](https://fast-check.dev)). Each test generates many inputs and checks that a rule holds for all of them. They cover code that handles untrusted input: credential and secret masking, paths and URLs built from requests, and the parsing of HTTP bodies and WebSocket frames.

| Run | When | Cases per property | Seed |
|---|---|---|---|
| `test` job (`ci.yml`) | Every pull request, with the other tests | 100 | Fixed (`20261130`): a run repeats exactly |
| `fuzz` job (`e2e-nightly.yml`) | Every night, or by hand from the Actions tab | 5,000 | New each night, shown in the run summary |

A failing property prints the seed, the path and the smallest input that breaks it (the *counterexample*):

```text
Property failed after 4 tests
{ seed: 20261130, path: "3:0:0", endOnFailure: true }
Counterexample: ["/%"]
```

1. Replay that one case (bash, repo root):

   ```bash
   FUZZ_SEED=<SEED> FUZZ_PATH=<PATH> pnpm --filter <PACKAGE> exec vitest run fuzz
   ```

   - `<SEED>`, `<PATH>`: from the failure message.
   - `<PACKAGE>`: `@roverqa/shared`, `@roverqa/control` or `@roverqa/agent`.

2. Run more cases from a new seed before you push a change to masking or parsing (bash, repo root):

   ```bash
   FUZZ_RUNS=5000 FUZZ_SEED=$RANDOM pnpm --filter <PACKAGE> exec vitest run fuzz
   ```

Every counterexample is a bug, or a rule written too broadly. Fix the code and add the counterexample as a plain test next to the code's other tests. Never weaken a property to get green.

| Problem | Fix |
|---|---|
| A property fails only in the nightly | Replay it with the seed from the run summary and the path from the log (step 1). |
| `Property failed … Got error: … no heartbeat.ack or close within 5000 ms` | A frame made a hub stop answering. Replay it and read control's log for that frame. |
| A new property takes more than a few seconds at 100 cases | Generate smaller inputs (`maxLength`, `maxDepth`), or test the function instead of the whole server. |

## Pull requests

- Target `main`. Keep a PR to one topic; small PRs get reviewed and merged faster.
- Write the title as a Conventional Commit, e.g. `fix(agent): a busy vision endpoint is retried` ([PR titles and releases](#pr-titles-and-releases)).
- Add or update tests with behaviour changes, and docs with user-facing changes (docs follow [docs/STYLE.md](docs/STYLE.md)).
- Add a builder decision as one new file, `docs/reference/decisions/<ID>.md`, numbered after the highest id of its group. Then run `pnpm docs:gen`: it rewrites `docs/reference/decisions.md`, which you never edit by hand ([how](docs/STYLE.md#builder-decisions)).
- A PR that only changes `docs/` or Markdown files skips the tests in `check` and `gates`; the jobs still pass, and the merge queue runs everything.
- A maintainer merges through the merge queue; please don't merge yourself. Weekly docs-review PRs (label `docs-review`) are merged only after the maintainer has read them.

### PR titles and releases

The PR title becomes the squash commit on `main`, and [release-please](https://github.com/googleapis/release-please) builds the version and `CHANGELOG.md` from those commits. So the title is a [Conventional Commit](https://www.conventionalcommits.org), written for a user reading the changelog: what changes for them, not how.

```text
type(scope): plain-words summary
```

| Type | Use it for | In the changelog |
|---|---|---|
| `feat` | A new capability users can see | Features |
| `fix` | A bug fix, security fixes included | Bug fixes |
| `perf` | Faster or lighter, same behaviour | Performance |
| `docs` | Documentation only | Documentation |
| `revert` | Undoing an earlier change | Reverts |
| `refactor`, `test`, `ci`, `build`, `chore` | Everything else | Hidden (stays in git) |

- **Scope** (optional): `control`, `agent`, `host`, `dashboard`, `shared`, `deploy`, `docs`, `ci`, `e2e`, `site` (the landing page), `deps`, `release`, `claude` (the Claude Code settings and hooks in `.claude/`).
- **Breaking change:** add `!` (`feat(control)!: …`) or a `BREAKING CHANGE: <what to do>` line at the end of the PR body.
- **Body:** the first section of the PR body ("What and why") is 1-3 sentences for users. Mergify puts the title, `(#<number>)` and the body into the squash commit.
- The `pr-title` check fails on any other title. Fix the title and the check re-runs; nothing to push.
- **No attribution:** the `PR body` workflow removes tool attribution lines from the body (a "Generated by/with" line, session links, `Co-Authored-By:` and `Claude-Session:` trailers) when a PR is opened, edited or pushed to, so the squash commit has none.

Examples:

```text
feat(dashboard): findings can be filtered by persona
fix(agent): a slow vision endpoint no longer ends the session early
docs: the quickstart covers Docker Desktop on Windows
```

How a release happens:

```mermaid
flowchart LR
  PR["PR merged to main<br/>(Conventional title)"] --> RP["release-please<br/>updates the release PR"]
  RP --> M["Maintainer merges<br/>chore(main): release 0.x.y"]
  M --> T["Tag v0.x.y + GitHub Release"]
  T --> I["Images on GHCR"]
```

1. Each push to `main` runs `.github/workflows/release-please.yml`. It opens or updates the release PR `chore(main): release 0.x.y` (label `release`) with the next version in every `package.json` and the new CHANGELOG entry.
2. Before 1.0, `feat` and breaking changes bump the minor version (0.1.0 → 0.2.0), anything else visible bumps the patch.
3. The maintainer merges the release PR by hand; Mergify never queues it.
4. The same workflow then tags `v0.x.y`, creates the GitHub Release with that CHANGELOG section, and builds and pushes the images (`release.yml`).

| Error | Fix |
|---|---|
| `No release type found in pull request title` | Start the title with a type from the table, then a colon and a space. |
| `Unknown scope "<SCOPE>"` | Use a scope from the list, or none. |
| A line you wrote vanished from the PR body | It matched an attribution pattern in `scripts/ci/strip-attribution.mjs`. Reword the line. |
| `pr-title` didn't run on the release PR | Expected: PRs opened by release-please's token don't start workflows. Close and reopen the release PR to run the checks. |

### Contract changes go first, on their own

`packages/shared` is the contract: the zod schemas, types, REST routes (`openapi.json`) and agent protocol every other package builds on.

1. Put changes to `packages/shared` in their **own PR**, with only the code that has to change with them (for example a regenerated `openapi.json` via `pnpm gen`).
2. A maintainer labels it `contract`. Contract PRs go to the front of the merge queue.
3. Build the feature on top once the contract PR is merged.

This keeps parallel work rebasing onto one agreed contract instead of several competing ones.

## Working with Claude Code

The repo ships project settings for [Claude Code](https://code.claude.com/docs/en/settings) sessions in `.claude/`. They let routine commands run without a permission prompt and block the dangerous ones.

| File | What it does |
|---|---|
| `.claude/settings.json` | Allow list, ask list and deny list (below), and the two hooks |
| `.claude/hooks/permission-request.mjs` | Answers prompts a static list can't. It allows the allow list's commands in compound form (`pnpm lint && pnpm test`, `git log \| head`). It denies the dangerous patterns however they are spelled (quotes, `bash -c`, `$(…)`). Everything else gets the normal prompt |
| `.claude/hooks/notify-boss.mjs` | Optional: posts a small event when a session waits at a prompt. Sends nothing unless `ROVER_BOSS_WEBHOOK_URL` is set |

```mermaid
flowchart LR
  C[Tool call] --> D{Deny list}
  D -- match --> X[Blocked]
  D -- no --> A{Allow list}
  A -- match --> R[Runs]
  A -- no --> H{PermissionRequest hook}
  H -- allow --> R
  H -- deny + reason --> X
  H -- no decision --> P[Prompt] --> N[Notification hook]
```

### What runs without a prompt

| Allowed | Examples |
|---|---|
| Install, build, checks | `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm knip`, `pnpm docs:*`, `pnpm gate:*` (not `gate:osv`) |
| One package | `pnpm --filter @roverqa/<PACKAGE> test`, `… exec vitest run`, `… exec playwright test` |
| Local git | `status`, `diff`, `log`, `show`, `add`, `commit`, `fetch`, `switch -c`, `checkout -b`, `rebase origin/main`, `merge origin/main` |
| Pushing | `git push -u origin claude/<BRANCH>` only |
| GitHub CLI | `gh pr view/diff/checks/create/edit/comment/list`, `gh run list/view`, `gh issue view/list` |
| Docker, read-only | `docker compose ps`, `logs`, `config --services` (plain `config` prints secrets, so it prompts) |

### What is always blocked

> [!WARNING]
> Sessions never merge to `main` and never release: a maintainer does both. The deny list holds even if an allow rule is too wide.

| Blocked | Why |
|---|---|
| Force pushes (`--force`, `-f`, `--force-with-lease`, `+ref`, `--mirror`), any push to `main`, `git reset --hard origin/main` | They rewrite shared history or throw away work |
| `gh pr merge`, `gh release`, `gh workflow run`, `gh repo delete`, `gh api` DELETE | Merging, releasing and deleting are for maintainers |
| Reading `.env*`, `*.key`, `*.pem` and the maintainer's secrets directory | Secrets stay out of the transcript |
| `curl …` or `wget …` piped into a shell | Downloaded scripts get read before they run |
| `rm -r` outside the working tree, or of the whole tree | Only paths inside the repository can be deleted |

`git add -f` and `git push --no-verify` always ask first. Anything not listed prompts as usual.

### Override settings for yourself

1. Create `.claude/settings.local.json` (git ignores it) with the rules you want on top of the project's (any shell):

   ```json
   {
     "permissions": {
       "allow": ["Bash(<COMMAND> *)"]
     }
   }
   ```

   - `<COMMAND>`: the command to allow, e.g. `bash e2e/run.sh`. Lists merge with the project's, and the project's deny list still wins.

2. Check it works (bash, repo root): the hook tests pass and the file is ignored.

   ```bash
   pnpm hooks:test && git check-ignore .claude/settings.local.json
   ```

   The last line prints `.claude/settings.local.json`.

### Get notified when a session waits

The notification hook is off unless you set the variables. Nothing leaves your machine without them.

| Variable | Meaning |
|---|---|
| `ROVER_BOSS_WEBHOOK_URL` | Where to POST `{event: "permission_wait", session, repo, branch, message}`. `https://`, or `http://` to localhost only |
| `ROVER_BOSS_WEBHOOK_TOKEN` | Optional: sent as `Authorization: Bearer <TOKEN>` |

The message is cut to 500 characters, and anything that looks like a token or key is replaced by `[redacted]`. The hook gives up after 5 seconds, prints nothing and never fails the session.

| Problem | Fix |
|---|---|
| A routine command still prompts | It isn't on the allow list in this exact form. Run it in the listed form, or add it to `.claude/settings.local.json`. |
| `Force pushes are blocked in this repo` (or another deny reason) | Do what the reason says. A maintainer handles merges, releases and history rewrites. |
| No webhook event arrives | Check that `ROVER_BOSS_WEBHOOK_URL` is set where Claude Code runs and uses `https://`. The hook fires only after a prompt has waited a few seconds. |
| `pnpm hooks:test` fails after you change `.claude/settings.json` | An allow rule overlaps the deny list, or the hook doesn't allow a new allow rule. Update `.claude/hooks/permission-request.mjs` to match. |

## Public repo, generic content

This repository is public and must stay generic.

> [!WARNING]
> Never commit anything that identifies a real app you tested, a company, a person or your infrastructure: app or company names, internal URLs and host names, IP addresses, test accounts, real credentials, screenshots of real apps, or findings about them. Use "the target app", the TaskBoard sample app, `example.com` / `.test` domains, and `<PLACEHOLDER>` values.

- The `private-terms` check scans each PR's diff, file names, commit messages and author names against a private list of terms. It never prints what matched, only where. If it fails, remove the term, rewrite the commit message (or set a neutral git identity) and push again.
- On forks the list isn't available, so the check fails and a maintainer checks the PR by hand.
- Set a git identity that you're happy to publish, e.g. your GitHub noreply address.

## Security issues

Don't open public issues for vulnerabilities. See [SECURITY.md](SECURITY.md).

## Licence and contributor agreement

Rover QA is released under the [GNU AGPL-3.0](LICENSE) and is also offered under commercial licences (see [LICENSING.md](LICENSING.md)). To make that possible, every contributor signs the [Contributor Licence Agreement](CLA.md) once.

1. Open your pull request as usual.
2. A bot comments with a link to the agreement.
3. Reply to that comment with the exact sentence the bot shows. It records your signature in this repository.

The agreement states that you keep the copyright in your contribution; [section 1](CLA.md#1-licence-to-the-maintainer) lists the rights you grant, including offering it under the AGPL and under commercial licences. The check is quick and applies to all your later pull requests.
