// The GitHub App manifest (https://docs.github.com/apps/sharing-github-apps/registering-a-github-app-from-a-manifest).
// The user's browser POSTs it to github.com; GitHub creates the app on the user's own account (or org) and sends the
// browser back to this control's callback. Nothing is hosted by Rover QA.

export const GITHUB_WEB = 'https://github.com';
/** GitHub limits app names to 34 characters, and they must be unique across GitHub. */
export const APP_NAME_MAX = 34;

/** The only permissions the app asks for (docs/github.md explains each). */
export const APP_PERMISSIONS = { issues: 'write', contents: 'write', metadata: 'read' } as const;

export interface AppManifest {
  name: string;
  url: string;
  description: string;
  hook_attributes: { url: string; active: boolean };
  redirect_url: string;
  setup_url: string;
  setup_on_update: boolean;
  public: boolean;
  default_permissions: typeof APP_PERMISSIONS;
  default_events: string[];
}

/** "Rover QA (<label>)", cut to GitHub's limit. */
export function defaultAppName(label: string): string {
  const full = `Rover QA (${label.trim() || 'control'})`;
  return full.length <= APP_NAME_MAX ? full : `${full.slice(0, APP_NAME_MAX - 2).trimEnd()}…)`;
}

/** `origin` is the dashboard's own origin (localhost, a tailnet name, …), so the callbacks come back to it. */
export function buildManifest(origin: string, name: string): AppManifest {
  return {
    name: name.slice(0, APP_NAME_MAX),
    url: 'https://github.com/mtopcu1/roverqa',
    description:
      'Files the bugs Rover QA confirms as issues, with screenshots on an evidence branch. Registered by your own Rover QA control.',
    // No webhook: label sync polls. Instant sync would need a public URL (docs/github.md).
    hook_attributes: { url: `${origin}/api/github/app/webhook`, active: false },
    redirect_url: `${origin}/api/github/app/callback`,
    setup_url: `${origin}/api/github/app/setup`,
    setup_on_update: true,
    public: false,
    default_permissions: { ...APP_PERMISSIONS },
    default_events: [],
  };
}

/** Where the browser POSTs the manifest: the user's account, or an organization they administer. */
export function manifestActionUrl(state: string, org: string | null): string {
  const base = org ? `${GITHUB_WEB}/organizations/${encodeURIComponent(org)}/settings/apps/new` : `${GITHUB_WEB}/settings/apps/new`;
  return `${base}?state=${encodeURIComponent(state)}`;
}

export const installUrl = (slug: string, state?: string) =>
  `${GITHUB_WEB}/apps/${encodeURIComponent(slug)}/installations/new${state ? `?state=${encodeURIComponent(state)}` : ''}`;

/** Where the user uninstalls the app / deletes it (Disconnect only forgets it on control's side). */
export const appSettingsUrl = (slug: string) => `${GITHUB_WEB}/apps/${encodeURIComponent(slug)}`;
