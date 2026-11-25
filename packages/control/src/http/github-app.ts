// "Connect GitHub": the GitHub App manifest flow and its helpers (docs/github.md). These routes live outside the
// /api/v1 contract on purpose: two of them are browser redirects from github.com, and the rest only serve the
// Settings → GitHub & issues page.
//
//   POST   /api/github/app/manifest   → { action_url, manifest } the dashboard POSTs to github.com as a form
//   GET    /api/github/app/callback   ← GitHub, with ?code&state: convert the code, store the app as secrets,
//                                       then send the browser on to install the app
//   GET    /api/github/app/setup      ← GitHub after the install, with ?installation_id: record it
//   GET    /api/github/app/status     → which auth a project uses and whether its token works
//   DELETE /api/github/app            → forget the app (secrets deleted); the user uninstalls it on GitHub
//   POST   /api/github/test-issue     → file "Rover QA connection test", close it, return the link
//
// Secrets (the app's key, webhook secret, tokens) never appear in a response, a redirect URL or a log line.
import type { Context, Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { z } from 'zod';
import { bearer, SESSION_COOKIE } from '../auth.js';
import type { Control } from '../context.js';
import { APP_SECRETS, clearAppCredentials, readAppCredentials, redactPem, writeAppSecret } from '../github/app/credentials.js';
import { appSettingsUrl, buildManifest, defaultAppName, installUrl, manifestActionUrl } from '../github/app/manifest.js';
import { FlowStates, sessionBinding } from '../github/app/state.js';
import { GitHubClient } from '../github/client.js';
import { ControlError } from '../util/errors.js';

export const TEST_ISSUE_TITLE = 'Rover QA connection test';
const SETTINGS_PAGE = '/settings/github';

const states = new WeakMap<Control, FlowStates>();
const flows = (ctl: Control): FlowStates => {
  const have = states.get(ctl);
  if (have) return have;
  const made = new FlowStates(() => ctl.clock.now().getTime());
  states.set(ctl, made);
  return made;
};

/** Who is calling: an API token or a logged-in admin session; null when neither. */
function binding(ctl: Control, c: Context): string | null {
  const secret = bearer(c.req.header('authorization'));
  if (secret) {
    const v = ctl.auth.verifyToken(secret, 'api');
    return v.status === 'ok' ? `token:${v.token.id}` : null;
  }
  const sid = getCookie(c, SESSION_COOKIE);
  return sid && ctl.auth.checkSession(sid) ? sessionBinding(sid) : null;
}

function requireCaller(ctl: Control, c: Context): string {
  const b = binding(ctl, c);
  if (!b) throw new ControlError('unauthorized', 'login required');
  return b;
}

const ManifestBody = z.object({
  /** The dashboard's origin (window.location.origin), so callbacks reach this control the way the browser does. */
  origin: z.url().refine((u) => /^https?:$/.test(new URL(u).protocol), 'origin must be http(s)'),
  name: z.string().trim().min(1).max(34).optional(),
  /** Organization login to create the app under; omitted = the user's own account. */
  org: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/)
    .optional()
    .or(z.literal('').transform(() => undefined)),
  project_id: z.string().optional(),
});

/** Back to the settings page with a short message (never a secret). */
const back = (c: Context, params: Record<string, string>) => c.redirect(`${SETTINGS_PAGE}?${new URLSearchParams(params)}`, 302);

function errorJson(c: Context, ctl: Control, e: unknown): Response {
  if (e instanceof ControlError) return c.json(e.toBody(), e.status as 400);
  if (e instanceof z.ZodError)
    return c.json({ error: { code: 'bad_request', message: e.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') } }, 400);
  ctl.log('error', 'github app route failed', { error: String((e as Error)?.message ?? e) });
  return c.json({ error: { code: 'internal', message: 'internal error' } }, 500);
}

const json =
  (ctl: Control, fn: (c: Context) => Promise<unknown> | unknown) =>
  async (c: Context): Promise<Response> => {
    try {
      return c.json((await fn(c)) as object);
    } catch (e) {
      return errorJson(c, ctl, e);
    }
  };

export function mountGitHubApp(app: Hono, ctl: Control): void {
  const P = '/api/github';

  app.post(
    `${P}/app/manifest`,
    json(ctl, async (c) => {
      const who = requireCaller(ctl, c);
      const body = ManifestBody.parse(await c.req.json().catch(() => ({})));
      const origin = new URL(body.origin).origin;
      const project = body.project_id ? ctl.store.projects().find((p) => p.id === body.project_id) : ctl.store.projects()[0];
      const name = body.name ?? defaultAppName(project?.name ?? 'control');
      const state = flows(ctl).issue({ binding: who, purpose: 'create', origin });
      return { action_url: manifestActionUrl(state, body.org ?? null), manifest: buildManifest(origin, name), state };
    }),
  );

  app.get(`${P}/app/callback`, async (c) => {
    const flow = flows(ctl).consume(c.req.query('state'), binding(ctl, c), 'create');
    if (!flow)
      return back(c, { github_error: 'The GitHub sign-up link expired or was not started from this browser. Click Connect GitHub again.' });
    const code = c.req.query('code');
    if (!code || !/^[A-Za-z0-9_-]{1,100}$/.test(code))
      return back(c, { github_error: 'GitHub sent no app code. Click Connect GitHub again.' });
    const { fetch, apiBase } = ctl.githubTokens.http();
    let res: Awaited<ReturnType<typeof fetch>>;
    try {
      res = await fetch(`${apiBase}/app-manifests/${code}/conversions`, {
        method: 'POST',
        headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'roverqa' },
      });
    } catch (e) {
      ctl.log('warn', 'GitHub app manifest conversion failed', { error: String((e as Error)?.message ?? e) });
      return back(c, { github_error: 'Control could not reach GitHub to finish creating the app.' });
    }
    if (res.status !== 201) {
      ctl.log('warn', 'GitHub app manifest conversion refused', { status: res.status });
      return back(c, { github_error: `GitHub refused the app code (HTTP ${res.status}); codes are single use and expire after an hour.` });
    }
    const app = (await res.json()) as { id?: number; slug?: string; pem?: string; webhook_secret?: string | null };
    if (!app.id || !app.slug || !app.pem) return back(c, { github_error: 'GitHub returned an incomplete app.' });
    // Scrub the key from logs before anything else can log it.
    redactPem(ctl.redactor, app.pem);
    clearAppCredentials(ctl.secrets);
    writeAppSecret(ctl.secrets, 'id', String(app.id));
    writeAppSecret(ctl.secrets, 'slug', app.slug);
    writeAppSecret(ctl.secrets, 'pem', app.pem);
    if (app.webhook_secret) writeAppSecret(ctl.secrets, 'webhookSecret', app.webhook_secret);
    ctl.githubTokens.invalidate();
    ctl.log('info', 'GitHub App created', { app_id: app.id, slug: app.slug });
    const next = flows(ctl).issue({ binding: flow.binding, purpose: 'install', origin: flow.origin });
    return c.redirect(installUrl(app.slug, next), 302);
  });

  app.get(`${P}/app/setup`, async (c) => {
    const who = binding(ctl, c);
    if (!who) return back(c, { github_error: 'Log in to Rover QA, then open Settings → GitHub & issues again.' });
    // GitHub passes the install `state` back when it has one; an install started on github.com has none, so the
    // installation id is checked against the app itself below instead.
    const state = c.req.query('state');
    if (state && !flows(ctl).consume(state, who, 'install'))
      return back(c, { github_error: 'The install link expired. Reload and check the status.' });
    const app = readAppCredentials(ctl.secrets, ctl.redactor);
    if (!app) return back(c, { github_error: 'No GitHub App is connected. Click Connect GitHub.' });
    let id = c.req.query('installation_id') ?? null;
    if (id !== null && !/^\d{1,20}$/.test(id)) id = null;
    try {
      if (id) {
        const r = await ctl.githubTokens.appRequest(app, 'GET', `/app/installations/${id}`);
        if (r.status !== 200) return back(c, { github_error: `That installation does not belong to ${app.slug}.` });
      } else {
        const r = await ctl.githubTokens.appRequest<{ id: number }[]>(app, 'GET', '/app/installations');
        id = r.status === 200 && r.data?.[0] ? String(r.data[0].id) : null;
        if (!id) return back(c, { github_error: `${app.slug} is not installed yet. Install it, then reload.` });
      }
    } catch (e) {
      ctl.log('warn', 'GitHub installation lookup failed', { error: String((e as Error)?.message ?? e) });
      return back(c, { github_error: 'Control could not reach GitHub to confirm the installation.' });
    }
    writeAppSecret(ctl.secrets, 'installationId', id);
    ctl.githubTokens.invalidate();
    return back(c, { github: 'connected' });
  });

  app.get(
    `${P}/app/status`,
    json(ctl, async (c) => {
      requireCaller(ctl, c);
      const pid = c.req.query('project_id');
      const project = pid ? ctl.store.projects().find((p) => p.id === pid) : ctl.store.projects()[0];
      if (pid && !project) throw new ControlError('not_found', `project ${pid} not found`);
      const app = ctl.githubTokens.app();
      const gh = project?.github ?? null;
      const out = {
        app: app
          ? {
              slug: app.slug,
              bot: `${app.slug}[bot]`,
              installation_id: app.installationId,
              settings_url: appSettingsUrl(app.slug),
              install_url: installUrl(app.slug),
            }
          : null,
        project: project ? { id: project.id, name: project.name, repo: gh?.repo ?? null, token_ref: gh?.token_ref ?? null } : null,
        mode: 'none' as 'app' | 'pat' | 'none',
        token: null as null | { ok: boolean; kind: 'app' | 'pat' | null; expires_at: string | null; detail: string; note: string | null },
      };
      if (!gh) {
        out.mode = app ? 'app' : 'none';
        return out;
      }
      try {
        const auth = await ctl.githubTokens.getGitHubToken(project!);
        out.mode = auth.kind;
        const { fetch, apiBase } = ctl.githubTokens.http();
        const r = await fetch(`${apiBase}/repos/${gh.repo}`, {
          method: 'GET',
          headers: { authorization: `Bearer ${auth.token}`, accept: 'application/vnd.github+json', 'user-agent': 'roverqa' },
        });
        out.token = {
          ok: r.ok,
          kind: auth.kind,
          expires_at: auth.expires_at,
          detail: r.ok ? 'token valid' : r.status === 401 ? 'token rejected' : `no access to ${gh.repo} (HTTP ${r.status})`,
          note: auth.note,
        };
      } catch (e) {
        out.mode = app ? 'app' : 'none';
        out.token = { ok: false, kind: null, expires_at: null, detail: (e as Error).message, note: null };
      }
      return out;
    }),
  );

  app.delete(
    `${P}/app`,
    json(ctl, (c) => {
      requireCaller(ctl, c);
      const app = ctl.githubTokens.app();
      clearAppCredentials(ctl.secrets);
      ctl.githubTokens.invalidate();
      return {
        ok: true,
        deleted: Object.values(APP_SECRETS),
        // Control forgets the app; uninstalling (and deleting) it is done on GitHub.
        uninstall_url: app ? appSettingsUrl(app.slug) : null,
        apps_settings_url: 'https://github.com/settings/installations',
      };
    }),
  );

  app.post(
    `${P}/test-issue`,
    json(ctl, async (c) => {
      requireCaller(ctl, c);
      const body = z.object({ project_id: z.string() }).parse(await c.req.json().catch(() => ({})));
      const project = ctl.store.projects().find((p) => p.id === body.project_id);
      if (!project) throw new ControlError('not_found', `project ${body.project_id} not found`);
      if (!project.github) throw new ControlError('unavailable', `project ${project.id} has no GitHub repo set`);
      const auth = await ctl.githubTokens.getGitHubToken(project);
      const { fetch, apiBase } = ctl.githubTokens.http();
      const client = new GitHubClient(auth.token, project.github.repo, fetch, apiBase);
      const via = auth.app ? `the GitHub App ${auth.app.bot}` : `the personal token ${project.github.token_ref}`;
      const issue = await client.createIssue({
        title: TEST_ISSUE_TITLE,
        body: `Rover QA filed this to check its connection to this repo (via ${via}) and closed it right away. You can delete it.`,
        labels: [],
      });
      await client.closeIssue(issue.number);
      return { url: issue.html_url, number: issue.number, via: auth.kind };
    }),
  );
}
