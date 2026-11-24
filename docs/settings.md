# Settings: secrets, masking, health and usage caps

How control keeps secrets, how agents mask credentials in screenshots, and the settings API behind the dashboard's Settings section.

## Secrets

Secrets are API keys and tokens (Claude token, GitHub token, vision API key) that config refers to by name: `secret:NAME`.

| Rule | How |
|---|---|
| Write-only | The API sets, replaces and deletes; it never returns a value, only a masked hint (`••••9f2c`, or `local` for values under 12 characters). |
| Encrypted at rest | AES-256-GCM per value, bound to its row. The key is never in the database. |
| Never logged | Every control log line goes through a redactor that knows every stored value. |
| Never sent to the brain | Claude only sees `{{cred:name}}` references; values are substituted when the agent types. |
| Resolved at the point of use | Control resolves `secret:` refs when it builds a job or runs a check, not before. |

```mermaid
flowchart LR
  Dashboard -- "PUT /settings/secrets/NAME" --> Store[(secrets table<br/>AES-256-GCM)]
  Key[ROVER_SECRET_KEY<br/>env or key file] --> Store
  Store -- "resolve at job start" --> Assign[job.assign<br/>in memory]
  Assign -- WebSocket --> Agent
  Agent -- "env of the claude child only" --> Claude[claude CLI]
  Store -. "values blanked" .-> Outbox[(outbox copy)]
```

> [!WARNING]
> Use test accounts only. Credentials are typed into the app under test and may show up in evidence that lands in a public repo.

### Set up the key

1. Create a key once (bash, on the control host):

   ```bash
   openssl rand -base64 32 > <KEY_FILE> && chmod 600 <KEY_FILE>
   ```
   - `<KEY_FILE>`: a path outside control's data dir, e.g. `/etc/roverqa/secret.key`.

2. Point control at it (bash, before `control start`):

   ```bash
   export ROVER_SECRET_KEY_FILE=<KEY_FILE>
   ```

   Or pass the key itself as `ROVER_SECRET_KEY`. Older setups with `ROVERQA_ENCRYPTION_KEY` keep working.

### Add the Claude token

The brain's token is the secret `CLAUDE_CODE_OAUTH_TOKEN` by default (`brain.oauth_token_ref`). Control sends it to an agent inside the job; the agent sets it in the env of the `claude` child process only and forgets it when the job ends. Hosts need no `claude login`.

1. Create the token on any machine with the claude CLI (bash):

   ```bash
   claude setup-token
   ```

2. Store it in control (bash):

   ```bash
   curl -s -X PUT http://<CONTROL>/api/v1/settings/secrets/CLAUDE_CODE_OAUTH_TOKEN \
     -H "authorization: Bearer <API_TOKEN>" -H 'content-type: application/json' \
     -d '{"value":"<CLAUDE_TOKEN>","kind":"token","description":"claude setup-token"}'
   ```
   - `<CONTROL>`: control's host and port, e.g. `localhost:8640`.
   - `<API_TOKEN>`: an API token from the dashboard (or the dev seed).
   - `<CLAUDE_TOKEN>`: the token from step 1.

If the secret isn't set, agents fall back to their own `CLAUDE_CODE_OAUTH_TOKEN` env var.

### Check it works

```bash
curl -s http://<CONTROL>/api/v1/settings/secrets -H "authorization: Bearer <API_TOKEN>"
```

You should see the secret with `"hint":"••••<last 4>"` and `used_by` listing `Brain (Claude)`. No `value` field, ever.

## Credential masking in screenshots

Test credentials (`{{cred:name}}`) are blurred in every screenshot the agent stores, before upload and before any describe call.

| Step | What happens |
|---|---|
| 1 | Midscene reports each atomic sub-step with coordinates. An `Input` whose text was a `{{cred:…}}` value marks a credential field (rect of the located element). |
| 2 | Plan screenshots taken after that sub-step get the field blurred. |
| 3 | Later screenshots keep it blurred until the screen changes a lot (navigation, dHash distance > 10). |
| 4 | Masked images carry `ImageRef.masked: true`. |

Turn masking off per credential with `mask_in_screenshots: false` (not recommended).

> [!NOTE]
> The vision model still sees the value while Midscene types it: the act instruction carries it, because Midscene types what it is told. Use a local vision server for apps with real-looking credentials.

## API

| Method | Path | What |
|---|---|---|
| `GET` | `/api/v1/settings/secrets` | List: name, kind, hint, age, expiry, `used_by` |
| `PUT` | `/api/v1/settings/secrets/{name}` | Set or replace (`value`, `kind`, `description`, `label`, `expires_at`) |
| `DELETE` | `/api/v1/settings/secrets/{name}` | Delete; `409` while config uses it, unless `?force=true` |
| `GET/PUT/DELETE` | `/api/v1/projects/{project_id}/credentials[/{name}]` | Project test credentials (`{{cred:name}}`) |

## Troubleshooting

| Error | Fix |
|---|---|
| `No secret-store key: control won't start without one.` | Do "Set up the key" above. |
| `The secret-store key does not match the key this database was created with.` | Start with the original key. |
| `secret … can't be decrypted` warning in the log | The value was written with another key or an older format. Set it again. |
| `409 secret … is still used by …` | Change the config that uses it first, or delete with `?force=true`. |
| Agent logs `claude` auth errors | The token expired: run `claude setup-token` again and replace the secret. |
