// The version a component reports: the one its image was built with. The release workflow passes ROVERQA_VERSION
// (the tag) and ROVERQA_GIT_SHA (the commit) as build args; a local or source build has neither and says "dev".

export interface BuildInfo {
  /** Release version, or `dev` for a build without one. */
  version: string;
  /** Commit the image was built from (12 characters), or null. */
  git_sha: string | null;
  /** What health, hello and the logs show: `1.2.3 (abc1234)`, `dev (abc1234)` or `dev`. */
  label: string;
}

export function buildInfo(env: Record<string, string | undefined>): BuildInfo {
  const version = env.ROVERQA_VERSION?.trim() || 'dev';
  const sha = env.ROVERQA_GIT_SHA?.trim().slice(0, 12) || null;
  return { version, git_sha: sha, label: sha ? `${version} (${sha.slice(0, 7)})` : version };
}
