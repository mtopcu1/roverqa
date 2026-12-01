---
reviewed: 2026-11-30
---

# Connect GitHub

How Rover gets permission to file issues in your repo: with your **own GitHub App** (recommended), or with a personal access token. For anyone setting up issue filing.

Deeper: [reference/settings.md](reference/settings.md#github-app) (secrets, routes, token cache). What Rover files: [findings.md](findings.md), [issue-format.md](issue-format.md).

## What the GitHub App is

A **registration on your own GitHub account** (or org) that you create in two clicks. Nothing runs on GitHub, and Rover QA hosts nothing: your control holds the app's private key as a secret. It uses the key to get a 1-hour token for your repo whenever it files an issue.

| | GitHub App (recommended) | Personal access token |
|---|---|---|
| Issues appear as | `rover-qa-…[bot]` | You |
| Expires | Never: control renews a 1-hour token on its own | When you chose (max. 1 year), then filing stops |
| Access | Only the repos you install it on | Whatever you ticked |
| Setup | **Connect GitHub**, then **Install** | Create a token, paste it |

```mermaid
sequenceDiagram
  participant B as Your browser
  participant C as Control
  participant G as github.com
  B->>C: Connect GitHub
  C-->>B: app manifest + one-time state
  B->>G: Create the app (your account)
  G-->>B: back to control with a code
  B->>C: /api/github/app/callback
  C->>G: exchange code for the app's key
  C-->>B: go to "Install app"
  B->>G: Install on your repo
  G-->>B: back to control
  B->>C: /api/github/app/setup (installation id)
```

## Before you start

- Rover running, logged in to the dashboard as admin.
- A repo for the issues, set in **Settings → GitHub & issues**, the card **Issues · …** (followed by the project name): **Connect a repo**, then **Repository (owner/name)** = `<OWNER>/<REPO>`, then **Save**.
- Open the dashboard at the address you'll keep using (e.g. `http://localhost:8640` or your tailnet name). GitHub sends you back to that address.

## Steps

1. **Start.** In the dashboard, open **Settings → GitHub & issues**. The **Connection** card says **Not connected** or **Using personal token**.
   - **App name (must be unique on GitHub)**: prefilled `Rover QA (<project>)`. GitHub needs app names to be unique, so change it if GitHub says the name is taken.
   - **Organization (optional)**: leave empty for your own account, or enter an org you administer.

   Click **Connect GitHub**.

2. **Create the app on GitHub.** GitHub shows **Create GitHub App for …** with the name. Click **Create GitHub App**. GitHub sends you back to control, which stores the app and forwards you on.

3. **Install it.** GitHub shows **Install Rover QA (…)**. Pick **Only select repositories**, choose the issues repo, then click **Install**.

4. **Done.** You're back on **Settings → GitHub & issues** with "GitHub App installed". The card reads:

   ```text
   Connected as rover-qa-<APP_NAME>[bot] · repo <OWNER>/<REPO> · token valid
   ```

   `<APP_NAME>` is your app's URL name; `<OWNER>/<REPO>` is the issues repo.

5. **Send a test issue.** Click **Send test issue** (shown once a repo is set and Rover has an app or a token). Rover files "Rover QA connection test" in the repo, closes it at once and shows the link.

## Check it works

On any machine that reaches control (bash):

```bash
curl -s "<CONTROL_URL>/api/github/app/status?project_id=<PROJECT_ID>" -H "authorization: Bearer <API_TOKEN>" | jq '{mode, bot: .app.bot, token}'
```
- `<CONTROL_URL>`, `<API_TOKEN>`: see [Get an API token](settings.md#get-an-api-token).
- `<PROJECT_ID>`: the project id (`prj_…`).

You should see `"mode": "app"`, your bot name and `"ok": true`. **Settings → Health** shows the GitHub row `ok` with `app rover-qa-…[bot] · token scope OK`.

## Permissions and why

The app asks for these and nothing else:

| Permission | Level | Why |
|---|---|---|
| Issues | Read and write | File issues, comment "seen again", read labels such as `rover:intended` |
| Contents | Read and write | Push screenshots to the evidence branch (`rover-evidence`) that issues link to |
| Metadata | Read | Required by GitHub for every app |

No webhooks: Rover checks your issues every 10 minutes instead.

> [!NOTE]
> Instant label sync would need webhooks, and GitHub can only send those to a public URL. Control usually isn't public, so this is left for later.

## Use a personal access token instead

1. On **Settings → GitHub & issues**, open **Use a personal access token instead** (shown once a repo is connected) and click **Create a fine-grained token on GitHub**. The link pre-fills **Issues: Read and write**, **Contents: Read and write** and **Metadata: Read**. Under **Repository access**, pick the repo, then **Generate token**.
2. Paste the token into the field below the link and click **Save token**. It's stored as the secret the project uses (`GITHUB_TOKEN` by default), write-only.
3. Click **Test token**. You should see `… via personal token secret:GITHUB_TOKEN` and `token scope OK`.

When an app is connected, Rover uses the app. The token is the fallback, e.g. while the app isn't installed on the repo yet.

## Use a self-hosted GitHub

Control calls `https://api.github.com` by default. Every call carries a token, so control sends them elsewhere only to a host you list.

1. Add both variables to `deploy/.env` (bash, on the control host, in the repository folder):

   ```bash
   cat >> deploy/.env <<'ENV'
   ROVERQA_GITHUB_API_URL=https://<GHE_HOST>/api/v3
   ROVERQA_GITHUB_API_HOSTS=<GHE_HOST>
   ENV
   ```

   - `<GHE_HOST>`: your GitHub Enterprise Server's host name, e.g. `github.example.com`. The URL must be `https`.

2. Restart control:

   ```bash
   docker compose -f deploy/docker-compose.yml up -d control
   ```

Check it works: `docker compose -f deploy/docker-compose.yml logs control | grep "non-default URL"` shows `via: allowlist`.

> [!WARNING]
> Control refuses to start when `ROVERQA_GITHUB_API_URL` names a host that `ROVERQA_GITHUB_API_HOSTS` doesn't list. `ROVERQA_TEST_MODE=1` lifts the check: set it only in test stacks with a fake GitHub, never on a control with real tokens.

## Disconnect or revoke

1. **Settings → GitHub & issues → Disconnect**. Control deletes the app's id, key and installation from its secrets. Filing falls back to the personal token, if there is one.
2. **Remove it on GitHub too.** The confirmation links to the app. On GitHub, go to **Settings → Applications → Installed GitHub Apps** to uninstall it, and to **Settings → Developer settings → GitHub Apps → (app) → Advanced → Delete** to delete it.

> [!WARNING]
> Disconnect only forgets the app on control's side. Until you uninstall or delete it on GitHub, the app (and anyone with its key) still has access to the repos it's installed on.

To rotate the key without changing anything else: **Reconnect**, then **Create a new app on GitHub**, creates a new app. Then delete the old one on GitHub.

## Troubleshooting

| Error | Fix |
|---|---|
| "The GitHub sign-up link expired or was not started from this browser" | The link is valid 10 minutes, once, for the browser that clicked **Connect GitHub**. Click it again. |
| GitHub says the name is already taken | Change **App name** and click **Connect GitHub** again. |
| GitHub sends you to `localhost` but you use another address | Open the dashboard at the address you'll keep (tailnet name, IP) and connect again from there. |
| "GitHub refused the app code (HTTP 404)" | The code from GitHub was already used or is over an hour old. Click **Connect GitHub** again. |
| "GitHub connection failed. Click Connect GitHub again." | The page was opened from a link this dashboard doesn't know, for example an old or edited one. Click **Connect GitHub** again; ignore any other instructions that came with the link. |
| Card: "the GitHub App … is not installed on `<OWNER>/<REPO>`" | Click **Install the app on …** and add that repo to the installation. |
| Health: "app lacks issues: write", or `… the GitHub App needs read & write access to Contents and Issues on this repo` | On GitHub: the app → **Permissions & events**, set Issues and Contents to **Read and write**, then accept the change on the installation. |
| Health: "GitHub rejected the app" | The app was deleted on GitHub or its key revoked. **Reconnect**. |
| Status or test issue: "token rejected" | Every GitHub call already mints a new installation token once when GitHub rejects the cached one. If it still says so, the app lost access: **Reconnect**. |
| Health warns "… using the personal token" | The app can't reach the repo, so the token is used. Install the app on the repo. |
| `503 no GitHub credentials for …` | Neither an app nor a token. Connect GitHub, or save a token. |
| `GitHub: the token for <OWNER>/<REPO> was rejected (401 …)` | The personal token expired or was revoked. Create a new one and save it in place of the old one. |
| `GitHub: GitHub rejected the app's token for <OWNER>/<REPO> (401 …)` | **Reconnect**. |
| `GitHub: no access to <OWNER>/<REPO> (404 while …)` | Wrong repo name, or the app isn't installed on it, or the fine-grained token doesn't list it. Fix the repo in **Settings → GitHub & issues**, or add it to the installation or the token. |
| `GitHub: the repository <OWNER>/<REPO> is empty (409)` | GitHub refused Rover's first commit. Push any commit to the repo, then **Create GitHub issue** again. |
| `ROVERQA_GITHUB_API_URL sends GitHub calls, with their tokens, to …` at start | The URL's host isn't allowed. Unset `ROVERQA_GITHUB_API_URL`, or list its host in `ROVERQA_GITHUB_API_HOSTS` ([self-hosted GitHub](#use-a-self-hosted-github)). |
| `GitHub: can't reach api.github.com (…)` | Control got no answer from GitHub: DNS, proxy, TLS, or no answer within 30 s (`GitHub did not answer within 30 s`). From the control container: `curl -sI https://api.github.com`. |
| `… the GitHub App's installation is suspended` | An owner suspended the app on GitHub. Unsuspend it on GitHub: in the account or organization settings, **GitHub Apps → Configure**. |
| `… the organization enforces SAML single sign-on` | Authorize the personal token for the organization: **Settings → Developer settings → Personal access tokens → Configure SSO**. Or connect the GitHub App instead. |
| `… the organization's IP allow list blocks control` | Add control's outgoing IP address to the organization's IP allow list (organization settings on GitHub, **Authentication security**). |
| `… the token needs Issues: read/write and Contents: read/write on …` | Edit the fine-grained token on GitHub and give it those permissions on the repo, or create a new one. |
| `… rate limit reached … wait <N> min and retry` | GitHub limits how fast one account can file. Wait the time shown; auto-filing retries by itself. |
| `… answered 410 …: enable Issues in the repo's settings` | Issues are turned off for the repo. On GitHub: the repo → **Settings → General → Features → Issues**. |
| `… rejected the request … (422 Validation Failed: <REASON>)` | GitHub names what it refused after the colon, for example a body that is too long or a label name it doesn't accept. |
| `GitHub answered <STATUS> creating an installation token for …` | GitHub's reason follows in brackets. A 5xx is temporary: auto-filing retries it. Otherwise check the app's installation on GitHub, or **Reconnect**. |
| `GitHub: 200 while … unexpected response: the body is not JSON` | Something between control and GitHub answered instead of GitHub, often a proxy's login page. Let control reach `api.github.com` directly, or set the proxy up for it. |

More: [findings.md](findings.md#troubleshooting), [troubleshooting.md](troubleshooting.md).
