// Connect GitHub (docs/github.md): the dashboard's GitHub App routes' requests and answers (`/api/github/app/*`).
import { z } from 'zod';
import { named } from '../common.js';

export const GitHubAppManifestRequest = named(
  'GitHubAppManifestRequest',
  z.object({
    /** The dashboard's origin (window.location.origin), so callbacks reach this control the way the browser does. */
    origin: z.url().refine((u) => URL.canParse(u) && /^https?:$/.test(new URL(u).protocol), 'origin must be http(s)'),
    name: z.string().trim().min(1).max(34).optional(),
    /** Organization login to create the app under; omitted or empty = the user's own account. */
    org: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/)
      .optional()
      .or(z.literal('').transform(() => undefined)),
    project_id: z.string().optional(),
  }),
);
export type GitHubAppManifestRequest = z.input<typeof GitHubAppManifestRequest>;

export const GitHubAppManifest = named(
  'GitHubAppManifest',
  z.object({
    /** github.com URL the dashboard POSTs the manifest to, as a form (GitHub's manifest flow requires it). */
    action_url: z.string(),
    manifest: z.record(z.string(), z.unknown()),
    state: z.string(),
  }),
);
export type GitHubAppManifest = z.infer<typeof GitHubAppManifest>;

export const GitHubAppStatus = named(
  'GitHubAppStatus',
  z.object({
    mode: z.enum(['app', 'pat', 'none']),
    app: z
      .object({
        slug: z.string(),
        bot: z.string(),
        installation_id: z.string().nullable(),
        settings_url: z.string(),
        install_url: z.string(),
      })
      .nullable(),
    project: z.object({ id: z.string(), name: z.string(), repo: z.string().nullable(), token_ref: z.string().nullable() }).nullable(),
    token: z
      .object({
        ok: z.boolean(),
        kind: z.enum(['app', 'pat']).nullable(),
        expires_at: z.string().nullable(),
        detail: z.string(),
        note: z.string().nullable(),
      })
      .nullable(),
  }),
);
export type GitHubAppStatus = z.infer<typeof GitHubAppStatus>;

export const GitHubAppDisconnect = named(
  'GitHubAppDisconnect',
  z.object({
    ok: z.literal(true),
    /** Names of the secrets control deleted. */
    deleted: z.array(z.string()),
    /** Where to uninstall (and delete) the app on GitHub; control only forgets it. */
    uninstall_url: z.string().nullable(),
    apps_settings_url: z.string(),
  }),
);
export type GitHubAppDisconnect = z.infer<typeof GitHubAppDisconnect>;

export const GitHubTestIssue = named(
  'GitHubTestIssue',
  z.object({ url: z.string(), number: z.number().int(), via: z.enum(['app', 'pat']) }),
);
export type GitHubTestIssue = z.infer<typeof GitHubTestIssue>;
