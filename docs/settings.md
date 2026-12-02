---
reviewed: 2026-12-02
---

# Settings and secrets

Where Rover keeps its configuration and secrets, and how to add the Claude token, the vision key and GitHub access. For anyone running Rover.

Deeper: [reference/settings.md](reference/settings.md) (encryption, masking, every health check, cap semantics, run metrics, API).

## What's where

Everything is in the dashboard under **Settings**:

| Section | What you set there |
|---|---|
| **Health** | Nothing: a live check of every dependency, each with a copyable fix. Each row says who checked it and when. The hosts check the target app from where the agents run: one **Target app** row per app, used by every project that tests it |
| **Secrets** | Claude token, vision API key, GitHub token or GitHub App key. Write-only: a value is never shown again |
| **Vision models** | Vision endpoints: base URL, model, family, API key (a secret), max parallel, context. See [vision-model-setup.md](vision-model-setup.md) |
| **Brain (Claude)** | Claude model (`claude --model`), the setup token's secret, when a session hands over (tokens) and how headless sessions keep going. **Test Claude CLI** tests the CLI and the token. The agent image has no Claude CLI: [add it](quickstart.md#add-the-claude-cli-to-the-agent-image) |
| **Agents & hosts** | Machines that run agents. The agent image depends on the [app mode](app-modes.md). See [agent-hosts.md](agent-hosts.md) |
| **Target app** | The app under test: platform, start command, ready check, reset command, clock and seed, known limits, app instances. The ready URL depends on the [app mode](app-modes.md). The reset URL, the app mode and the app instances are under **App instances** on this page. In the compose stack, bootstrap sets the ready URL on every `up`, and the others only when their variables are set. See [add-your-app.md](add-your-app.md#set-up-the-project) |
| **Ruleset** | Per project: the engine's shipped rules (a switch each, with hits, confirmed and false alarms), your own rules and the intuition judge. See [tune the ruleset](#tune-the-ruleset) |
| **GitHub & issues** | **Connect GitHub** (your own GitHub App) or a personal token, **Send test issue**; the **Issues · …** card (followed by the project name) (repo, evidence branch, labels); the findings policy. See [github.md](github.md) |
| **Limits & usage caps** | Caps per run, per day and on the Claude account; timeouts, including the [grace period](#set-the-grace-period-and-slow-response-limit) |
| **Data & retention** | Control's storage use and the screen embedder's thresholds. Retention is not configurable yet: control keeps every run, screenshot and finding until you delete the run |
| **Account** | **Admin password** (**Change password**) and **Sessions** (**Sign out all sessions…**). See [change the admin password](#change-the-admin-password) |
| **Appearance** | The dashboard's colour theme (Mission, Mars, Signal or Terrain) and whether the **L** key opens Launch, in this browser only |

Health, then **+ Add host** on Agents & hosts:

<a href="images/demo-settings.mp4"><img src="images/demo-settings.gif" width="800" alt="Clip: Settings, Health with every check, then Agents & hosts, Add host and copying the join command"></a>

The four themes in **Appearance**:

<a href="images/demo-themes.mp4"><img src="images/demo-themes.gif" width="800" alt="Clip: Settings, Appearance switching from Mission to Mars, Signal and Terrain, then the Overview"></a>

```mermaid
flowchart LR
  You -- "Settings → Secrets" --> Control[("control<br/>encrypted store")]
  Control -- "per job, in memory" --> Agent
  Agent -- "Claude token" --> Claude[claude CLI]
  Agent -- "vision key" --> Vision[vision endpoint]
  Control -- "GitHub App token<br/>or personal token" --> GitHub
```

> [!WARNING]
> Secrets live in **Settings → Secrets** only. Never put the Claude token or the GitHub token in `deploy/.env`, a compose file, an image or an agent's environment. The one exception is the vision key in the compose stack: `ROVERQA_VISION_API_KEY` in `deploy/.env`, which bootstrap copies into **Settings → Secrets** on every `up`. Left at `none`, it never replaces a key saved in the dashboard.

## Before you start

Control needs a secret-store key to encrypt secrets. The compose stack uses `ROVERQA_ENCRYPTION_KEY` from `deploy/.env` ([quickstart](quickstart.md) step 4). Running control on its own, create one (bash, on the control host):

```bash
openssl rand -base64 32 > <KEY_FILE> && chmod 600 <KEY_FILE>
```
- `<KEY_FILE>`: a path outside control's data dir, e.g. `/etc/roverqa/secret.key`. Start control with `ROVER_SECRET_KEY_FILE=<KEY_FILE>`.

> [!WARNING]
> Keep the key. Without it, stored secrets and test credentials can't be read.

## Steps

1. **Add the Claude token.** Create it on any machine where you use `claude` (bash):

   ```bash
   claude setup-token
   ```

   In the dashboard: **Settings → Secrets → + Add secret**, name `CLAUDE_CODE_OAUTH_TOKEN`, paste the token. Rover never logs in for you.

2. **Add the other secrets you need** the same way:

   | Name | For | Value |
   |---|---|---|
   | `ROVERQA_VISION_API_KEY` | The vision endpoint | Your provider's key (OpenRouter: `sk-or-…`). Self-hosted servers accept anything, e.g. `none` |
   | `GITHUB_TOKEN` | Filing issues, if you don't connect the GitHub App | A fine-grained token, see [github.md](github.md#use-a-personal-access-token-instead) |

3. **Point the config at them.** In **Settings → Vision models**, pick the secret as the endpoint's **API key**. In **Settings → GitHub & issues**, pick it as the **Personal token**. The compose stack does both for the vision key already.

   > [!TIP]
   > For GitHub, **Connect GitHub** is easier: no token to create or renew, and issues appear as a bot. See [github.md](github.md).

## Get an API token

Every `curl` example in these docs uses `<CONTROL_URL>` and `<API_TOKEN>`. Create a token once (bash):

```bash
curl -s -c rover.cookie -X POST "<CONTROL_URL>/api/v1/auth/login" -H 'content-type: application/json' -d '{"password":"<ADMIN_PASSWORD>"}' && curl -s -b rover.cookie -X POST "<CONTROL_URL>/api/v1/tokens" -H 'content-type: application/json' -d '{"name":"cli","scope":"api"}' | jq -r .secret && rm rover.cookie
```
- `<CONTROL_URL>`: control's URL, e.g. `http://localhost:8640`.
- `<ADMIN_PASSWORD>`: the dashboard password.

The printed value is `<API_TOKEN>`. It is shown only once. Creating and revoking tokens needs this signed-in session: an API token gets `403`.

## Change the admin password

Change it after it leaks, or when someone who knew it leaves. Every other browser is signed out at once.

> [!IMPORTANT]
> When `ROVERQA_ADMIN_PASSWORD` is set (Docker Compose sets it from `deploy/.env`), control applies it at **every start**. Change it there: a password changed only in the dashboard goes back to the `deploy/.env` value at the next restart.

**With Docker Compose:**

1. Put the new password in `deploy/.env` (any editor), in place of the old value:

   ```bash
   ROVERQA_ADMIN_PASSWORD=<NEW_PASSWORD>
   ```

   - `<NEW_PASSWORD>`: at least 12 characters, e.g. from `openssl rand -base64 24`.

2. Restart control with the new value (bash, in the repo):

   ```bash
   docker compose -f deploy/docker-compose.yml up -d
   ```

   Control replaces the stored password and signs every session out. Its log says `ROVERQA_ADMIN_PASSWORD changed`.

**Without `ROVERQA_ADMIN_PASSWORD`:** open **Settings → Account → Admin password**, type the current and the new password, and select **Change password**. You stay signed in; every other browser is signed out.

**Check it works:** sign in with the new password. The old one fails with `wrong password`.

### Sign out every session

**Settings → Account → Sessions → Sign out all sessions…**, then **Sign out everywhere**, signs out every browser, yours included. Open live feeds close within 15 seconds. API and agent tokens keep working: revoke them on the **Setup** page under **Agent tokens** (**Revoke**).

Do this after a cookie may have leaked, e.g. a shared or lost computer. Changing the password does it too.

## Set usage caps

In **Settings → Limits & usage caps**, or with the API (bash). **Caps** and **Timeouts** save separately, and each shows only its own error.

```bash
curl -s -X PATCH "<CONTROL_URL>/api/v1/settings" -H "authorization: Bearer <API_TOKEN>" -H 'content-type: application/json' \
  -d '{"usage_caps":{"pause_fleet_seven_day_pct":60,"no_new_job_five_hour_pct":80,"run_max_agent_hours":<RUN_HOURS>,"day_max_vision_calls":<DAY_CALLS>}}'
```
- `<RUN_HOURS>`: agent-hours one run may use, e.g. `4`. `null` turns it off.
- `<DAY_CALLS>`: vision calls per UTC day for the whole fleet, e.g. `20000`.

| Cap | Default | When reached |
|---|---|---|
| 7-day Claude window | pause at 60 % | No new jobs until the window resets |
| 5-hour Claude window | 80 % | No new jobs; running jobs go on |
| Per run (agent-hours, Claude %, vision calls) | off | The run stops (`end_reason: usage_cap`) |
| Per day (same three) | off | Fleet pauses until the next UTC day |

A vision-call cap acts on the usage report that reaches it. The day cap also counts the paid vision calls of control's health check. The agent-hours caps are checked every 5 s. Jobs waiting for an agent can start up to 250 ms after a usage report, and caps are checked before every job starts.

## Set the grace period and slow-response limit

After a click, Rover waits `settle_ms` and compares the screen with the one before. If nothing changed, it keeps checking for up to `grace_ms` before it clicks again. See [findings.md](findings.md#slow-response-and-no-reaction).

| Setting | Default | What it does |
|---|---|---|
| `timeouts.settle_ms` | `600` | Wait after an action before the first screenshot |
| `timeouts.grace_ms` | `3000` | Longest wait for a change before a second click. Checked every 250 ms with local pixel diffs, no vision calls. `0` turns the grace period off |
| `timeouts.slow_response_ms` | `1000` | A change that comes later than this is a **Slow response** finding (severity S4) |

In **Settings → Limits & usage caps → Timeouts**, or with the API (bash):

```bash
curl -s -X PATCH "<CONTROL_URL>/api/v1/settings" -H "authorization: Bearer <API_TOKEN>" -H 'content-type: application/json' \
  -d '{"timeouts":{"grace_ms":<GRACE_MS>,"slow_response_ms":<SLOW_MS>}}' | jq .timeouts
```
- `<GRACE_MS>`: the longest wait for a reaction, e.g. `3000`. Raise it for an app that is slow on purpose.
- `<SLOW_MS>`: the slow-response limit, e.g. `1000`. Keep it below `<GRACE_MS>`: a change after the grace period is never measured.

> [!NOTE]
> `PATCH /api/v1/settings` changes only the fields you send. The other fields of `timeouts`, `usage_caps` and every other section keep their values. A list such as `vision_endpoints` is replaced as a whole.

Running jobs keep their values; the next job uses the new ones.

## Accessibility

The dashboard follows these rules in every theme:

| What | How the dashboard does it |
|---|---|
| Text contrast | All text, hints included, keeps 4.5:1 or more on its background (WCAG AA) |
| Keyboard focus | Every field, button and link shows an accent outline when you reach it with Tab |
| Skip link | The first Tab on any page shows **Skip to main content**; press Enter to jump past the sidebar |
| Screen readers | Card titles are headings one level under the page title, every table column has a name, and no button sits inside another |
| Long text | Long titles, URLs and IDs wrap inside their card. Narrow cells (Runs › Build, the project picker) cut the value short; hover to see all of it |

## Tune the ruleset

The engine checks every action against rules. **Settings → Ruleset** sets them per project; every change is saved in control and sent to the engine.

| Part | What you do there |
|---|---|
| **Shipped rules** | Turn each rule on or off, by group (Screen, Layout, Timing, Consistency, Action pairs). The rule itself is the engine's. Each shows its hits, how many were confirmed, and the false-alarm rate; **Noisy** at 50 % or more |
| **Your rules** | **+ Add rule** builds a rule from blocks: where (any screen, picked screens, or a part of the screen name), what (text shown or never shown, a count, an element visible, response time) and the limit. **Test on last run** tries it on the last run's actions before you save. Each rule can be edited, switched off or deleted |
| **Intuition judge** | Off by default. When on, the engine also judges actions against **How this app should behave**: plain sentences, up to 4000 characters |

> [!NOTE]
> Hits count leads raised by the rule. Confirmed: verified, confirmed or filed. False alarm: not reproduced, rejected, or a dismissed lead.

Read the ruleset with the API (bash):

```bash
curl -s "<CONTROL_URL>/api/v1/projects/<PROJECT_ID>/ruleset" -H "authorization: Bearer <API_TOKEN>" | jq '{version, sync, shipped: [.shipped[] | {id, enabled, noisy: .stats.noisy}]}'
```
- `<PROJECT_ID>`: the project's id, e.g. `prj_taskboard`.

`sync.state` is `synced` once the engine has the saved `version`. Engine routes and the exact shapes: [reference/engine-contract.md](reference/engine-contract.md#ruleset-routes).

## Check it works

```bash
curl -s "<CONTROL_URL>/api/v1/settings/secrets" -H "authorization: Bearer <API_TOKEN>" | jq '.[] | {name, hint, used_by}'
```

You should see each secret with a masked `hint` (`••••<last 4>`) and `used_by` (e.g. `Brain (Claude)`). There is never a `value` field. **Settings → Health** shows the Claude token row as `ok` once it validated. The compose stack's control has no Claude CLI, so there the row stays `unknown` ("not validated (no claude CLI on control…)"): agents validate the token at job start.

## Troubleshooting

| Error | Fix |
|---|---|
| Many **Slow response** findings on an app that is slow everywhere | Raise `timeouts.slow_response_ms` ([above](#set-the-grace-period-and-slow-response-limit)). |
| Timing findings stay `inconclusive` with "host busy" | The agent's host was loaded above `findings.timing_max_host_load` (1-minute load per CPU, default `1`) while it measured. Run fewer agents per host, or retry the finding when the host is quiet. |
| `No secret-store key: control won't start without one.` | Set `ROVERQA_ENCRYPTION_KEY` in `deploy/.env`, or `ROVER_SECRET_KEY` / `ROVER_SECRET_KEY_FILE` for a standalone control. |
| `The secret-store key does not match the key this database was created with.` | Start with the original key. |
| `secret … can't be decrypted` in the log | The value was written with another key. Set it again. |
| Signed out right after changing the password in the dashboard, and the new password fails after a restart | `ROVERQA_ADMIN_PASSWORD` is set and control applied it at start. Sign in with that value, and put the new password in `deploy/.env` ([change the admin password](#change-the-admin-password)). |
| `403 current password is wrong` | Type the password you signed in with. If it was changed in `deploy/.env`, that value is the current one after control restarted. |
| **Settings → Ruleset**: **Changed elsewhere** | Someone saved the ruleset after you opened it. Choose **Reload** and make the change again. |
| **Settings → Ruleset**: `The engine doesn't take ruleset settings yet` | Upgrade the engine to one that lists the `ruleset` capability. The settings are kept and sent once it does. |
| **Test on last run** can't be chosen: `No run with sessions yet` | Launch a run first; the rule is tried on the last run's actions. |
| `409 secret … is still used by …` | Change the config that uses it first, or delete with `?force=true`. |
| Health: Target app `unknown`: `no host checked it yet` | Fine: control can't reach the app itself, and no host has checked it yet. A host checks it within a minute; with no host, add one ([agent-hosts.md](agent-hosts.md)). |
| Health: Target app `fail`: `not reachable from <HOST> (…)` | The host's agents can't reach the app. Start the app or fix its URL under **Settings → Target app** ([app health](reference/hosts.md#app-health)). |
| Health: Claude token `unknown`: `no claude CLI on control` | Fine: agents validate the token at job start. If a job then fails on the token, the row turns `fail`. |
| Health: Claude token `fail`: `job … failed … Claude token missing or invalid` | The token expired or was revoked. Run `claude setup-token` again and replace the secret. The row clears when you save the secret again (even with the same value) or the next job makes a step. |
| Job fails with `Claude token missing or invalid`, control's log has `agent: claude: …` auth errors, or Live feed shows `claude exited with code 1` | The token expired. Run `claude setup-token` again and replace the secret. The next job picks it up. |
| Jobs stay `queued`, agents idle | A cap is active: `GET /api/v1/usage/caps` shows `state` `paused` or `no_new_jobs`. Wait for the reset or raise the cap. |
| Run ended with `end_reason: usage_cap` | A run cap was reached; `GET /api/v1/usage/cap-events` says which. |
| After a save, a Health row or the secrets list still shows the old state | Every save refreshes the same views whichever page it was made on. If a row still looks old, the check itself hasn't run again yet: open **Settings › Health** and choose **Test all**. |
| Job fails at once with `Claude CLI not found on this agent …`; **Settings → Health → Agents** fails with the same reason | The Rover agent image does not include the Claude CLI. [Add it to the agent image](quickstart.md#add-the-claude-cli-to-the-agent-image), or set `ROVERQA_CLAUDE_BIN` on the agent to its path, then start the run again. |
| Health: Claude token `warn`: `Claude usage limit reached …` or `Claude rate limit or overload …` | A job stopped on the Claude plan's limit or an overload. The row warns until the reset (1 h when no reset time is given, 15 min for an overload). Start the run again after that; lower the caps to stop new jobs before the limit. |

More: [troubleshooting.md](troubleshooting.md).
