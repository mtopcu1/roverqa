// Helpers for Settings › GitHub that are not API calls: GitHub's manifest form POST and the fine-grained token link.
// The page reads and writes the connection through the app's API client (useQ / useM, like every other page).
import type { GitHubAppManifest } from '@roverqa/shared';

/** Send the browser to GitHub with the manifest (a form POST: GitHub's manifest flow requires it). */
export function submitManifest(start: GitHubAppManifest): void {
  const form = document.createElement('form');
  form.method = 'post';
  form.action = start.action_url;
  const input = document.createElement('input');
  input.type = 'hidden';
  input.name = 'manifest';
  input.value = JSON.stringify(start.manifest);
  form.appendChild(input);
  document.body.appendChild(form);
  form.submit();
}

/** GitHub's "new fine-grained token" page, pre-filled with the permissions Rover needs on one owner's repos. */
export function fineGrainedTokenUrl(repo: string | null): string {
  const q = new URLSearchParams({
    name: 'Rover QA',
    description: 'Rover QA files confirmed findings as issues and pushes screenshots to an evidence branch.',
    expires_in: '90',
    issues: 'write',
    contents: 'write',
    metadata: 'read',
  });
  const owner = repo?.split('/')[0];
  if (owner) q.set('target_name', owner);
  return `https://github.com/settings/personal-access-tokens/new?${q}`;
}
