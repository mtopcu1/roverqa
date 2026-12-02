// Which app a URL is: a leaf module, so config.ts and model/app-health.ts both use it without importing each other.

/** Key that makes two instance URLs the same app: scheme, host and port, lower case (paths ignored). */
export function appInstanceKey(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}`.toLowerCase();
  } catch {
    return url.trim().toLowerCase();
  }
}
