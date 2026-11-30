---
reviewed: 2026-11-25
---

# Docs style

Every doc in this repo follows these rules. Short version: **scannable, copy-pasteable, illustrated.**

## The rules

| ✅ Do | ❌ Don't |
|---|---|
| Short sections with clear headings | Walls of text |
| One idea per paragraph, 1–3 sentences | Long explanations before the point |
| Tables for comparisons and options | Options buried in prose |
| A diagram when something has more than 2 moving parts | Describing an architecture in words only |
| Numbered steps for anything the reader does | "First do X, then you might want to…" |
| Code blocks for every command, config and file | Commands inline in sentences |
| Plain words, explain jargon once | Assuming the reader knows our internals |

## Structure of a doc

```markdown
---
reviewed: 2026-11-25        ← user docs only: the day someone last checked the page against main
---

# Title

One or two sentences: what this is and who it's for.

## Before you start          ← only if there are prerequisites
## Steps                     ← numbered, one action each
## Check it works            ← one command + what you should see
## Troubleshooting           ← table: error → fix
## Reference                 ← optional: all options in a table
```

## Two layers

| Layer | Where | For | Rules |
|---|---|---|---|
| User docs | `docs/*.md` | People installing and running Rover | Everything on this page, strictly. Short. |
| Reference | `docs/reference/*.md` | Contributors, coding agents, the curious | Same tone and formatting, but may be long and complete: internals, protocol, state machines, defaults, decisions. |

- Every user doc has a `Deeper:` line under its intro that links its reference page(s).
- A reference page links back to its user doc in its intro.
- Every doc is listed in [index.md](index.md).
- Terms come from [reference/glossary.md](reference/glossary.md): one term per concept.

## Instructions: copy, paste, change values

Every step is something the reader can paste as-is. Values they must change are `<UPPER_CASE>` placeholders, explained right below the block.

```bash
curl http://<GPU_HOST>:8000/v1/models
```
- `<GPU_HOST>`: name or IP of the machine running the model.

Standard placeholders, the same in every doc:

| Placeholder | Means |
|---|---|
| `<CONTROL_URL>` | Control's URL, e.g. `http://localhost:8640` |
| `<API_TOKEN>` | An API token ([how to get one](settings.md#get-an-api-token)) |
| `<PROJECT_ID>` | A project id, `prj_…` |

Rules for code blocks:
- One block per step, never more than one task per block.
- Say which shell (`bash`, `powershell`) and where it runs ("on the GPU machine").
- No prompts (`$`, `>`) in blocks, so a paste works directly.
- Show the expected output when it helps the reader confirm success.

## Where the app runs

Steps that depend on where the app runs use the three mode names and sub-headings in this order: App at a URL, App next to Rover, App inside the agent. The modes are defined once, in [app-modes.md](app-modes.md).

- Spell the names exactly, with that capitalisation. Vale's `Rover.ModeNames` rule catches near-misses.
- A step that is the same for every mode is written once, with "Same for all three modes."
- If a mode can't do something, say so plainly; don't invent steps.
- A short difference fits a table with one row per mode, in the same order.
- Link [app-modes.md](app-modes.md) near the top of every page that depends on the mode.

## Illustrations

- **Diagrams:** Mermaid (GitHub renders it, and it stays editable as text):

  ```mermaid
  flowchart LR
    Agent -- screenshot --> Vision[Vision model]
    Agent -- step log --> Control
    Control --> Dashboard
  ```
- **Screenshots** for UI steps go in `docs/images/` with a descriptive name. Use test data only.
- Use callouts for warnings: `> [!WARNING]`, `> [!TIP]`, `> [!NOTE]`.

## Length

- A how-to fits on one screen per section. If a section grows past ~30 lines, split it or move details to a **Reference** section.
- Link instead of repeating. One fact lives in one place.
- Docs describe what the code on `main` does. Check commands and flags against the code, not memory.

## Links

Relative links only, with anchors where they help. CI checks every link offline (`links` job): a moved file or renamed heading fails the build.

## Words in the UI

One term for each thing, in the dashboard and in the docs. `packages/dashboard/test/wording.test.ts` fails when a dashboard label, or a bold UI term in the docs, uses a word from the last column.

| Thing | Say | Don't say |
|---|---|---|
| Start a run | **Launch**. On a past run: **Launch again** | `New run`, `Run again` |
| Try a connection or a setting | **Test …**: **Test Claude CLI**, **Test token**, **Test connection**. On Health: **Test all**. While it runs: **Testing…** | `Check`, `Check Claude CLI`, `Check token`, `Run all checks`, `Checking…` |
| Add an item to a list | **+ Add …**: **+ Add host**, **+ Add instance** | `Add instance`, `Add credential` |
| Open another settings page | Name the page, then "settings": **Issue repo settings** | `Settings: issue repo` |
| A screen's name | Its parts joined with ›: Tasks › Detail | a middle dot between the parts |
| A finding in a label | Its title as it is: Move View all tasks up | quotes added around the title |

## Check the docs

CI runs these on every PR that touches the docs (`.github/workflows/docs.yml`). Run them locally first (bash, repo root):

```bash
pnpm docs:lint
```

| Check | Command | What it checks | Fails on |
|---|---|---|---|
| Vale | `pnpm docs:vale` | Prose: the rules on this page (`.vale/styles/Rover/`) | Errors only. Warnings are annotations on the PR. |
| markdownlint | `pnpm docs:markdownlint` | Markdown structure: headings, lists, fences (`.markdownlint-cli2.jsonc`) | Any issue |
| docs-gen-drift | `pnpm docs:gen:check && pnpm docs:test` | Generated reference tables match the code; `decisions.md` matches `decisions/*.md`, whose ids are unique and whose `superseded_by` exist | Any difference or problem |
| review-dates | `pnpm docs:review-dates` | Every user doc has a `reviewed:` date | A missing date. Older than 90 days is a warning. |

The Vale rules:

| Rule | Level | Hits |
|---|---|---|
| `Rover.Filler` | error (warning in `reference/`) | `simply`, `just`, `easily`, `obviously`, `please note` |
| `Rover.SentenceLength` | warning (off in `reference/`) | Sentences over 30 words |
| `Rover.Placeholders` | error | Placeholders in shell or config blocks that aren't `<UPPER_CASE>` |
| `Rover.Headings` | error | Headings not in sentence case. Add product names to its `exceptions`. |
| `Rover.ClickHere` | error | Link text like "click here" or "here" |
| `Rover.ProductName` | error | `RoverQA`, `Rover-QA` and other spellings of "Rover QA" |

`pnpm docs:vale` downloads a pinned Vale release once and checks its checksum. Set `VALE_BIN` to use your own Vale binary instead.

## Generated reference tables

Some reference tables come from the code, so they can't go stale: settings and defaults, health checks, run metrics fields, API routes, CLI commands and environment variables. They sit between markers:

```markdown
<!-- generated:settings:start -->
…
<!-- generated:settings:end -->
```

After you change one of those in the code, regenerate and commit the result (bash, repo root):

```bash
pnpm docs:gen
```

Check it works: `pnpm docs:gen:check` prints `Generated docs are up to date.` Don't edit between the markers: write prose around them. `scripts/docs/gen.ts` lists which region comes from which code.

### Builder decisions

To add a decision, add one file `docs/reference/decisions/<ID>.md` (copy a neighbour: front matter `id`, `title`, `status: active`, empty `superseded_by`, `area`, then `## Decision` and `## Reason`) whose id is the number after the highest of its group, and run `pnpm docs:gen`. To replace one, set the old file's `status: superseded` and `superseded_by: <NEW_ID>`; never edit `docs/reference/decisions.md` by hand and never reuse an id, gaps such as `W19` included.

## Review dates

Every page in `docs/` (not `reference/`) starts with front matter that says when someone last checked it against the code on `main`:

```markdown
---
reviewed: <YYYY-MM-DD>
---
```

- `<YYYY-MM-DD>`: the day of the review, e.g. `2026-11-25`.

| Situation | What happens |
|---|---|
| Date older than 90 days | `review-dates` prints a warning on the PR. Nothing fails. |
| No date, or not `YYYY-MM-DD` | `review-dates` fails. |
| Weekly docs review checks a page | It sets the date to that day, in a PR labelled `docs-review`. |

Update the date only when you checked the whole page, not for a typo fix. Weekly docs-review PRs (label `docs-review`) are merged only after the maintainer has read them.

## Troubleshooting the checks

| Error | Fix |
|---|---|
| `Generated docs are out of date` | Run `pnpm docs:gen` and commit the changed `docs/reference/*.md`. |
| `missing or invalid front matter` | Add the `reviewed:` block above to the top of the page. |
| `Decision files have problems` | Fix the file it names: rename it to its `id`, pick an unused id, or point `superseded_by` at an existing one. |
| `missing region markers` | A page lost its `<!-- generated:… -->` markers: restore them from `main`. |
| `Rover.Headings` hits a product name | Add the name to `exceptions` in `.vale/styles/Rover/Headings.yml`. |
| A rule hits a quoted UI string or error message | Put it in backticks: Vale skips code. |
| `No pinned Vale build for …` | Install Vale 3.27.0 and set `VALE_BIN=<PATH_TO_VALE>`. |
