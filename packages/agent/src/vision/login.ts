// Credentials are typed only into the app's sign-in form (SPEC §10). A credential typed anywhere else (a settings
// field, a secret's value, a search box) leaks it into the app under test, so every act or replayed step that would
// type one first checks that the screen is the sign-in form.
import type { ScreenDescription } from '@roverqa/shared';
import { checkSymptom, type SymptomAnswer } from './checks.js';
import type { VisionCaller } from './client.js';

const CREDENTIAL = /\{\{cred:[a-z0-9][a-z0-9_.-]{0,63}\}\}/;

/** Does any of these texts carry a {{cred:name}} placeholder? */
export function carriesCredential(...texts: (string | null | undefined)[]): boolean {
  return texts.some((t) => !!t && CREDENTIAL.test(t));
}

/** Does a recorded replay action list type a credential? */
export function replayTypesCredential(actions: readonly Record<string, unknown>[] | null | undefined): boolean {
  return (actions ?? []).some((a) => typeof a.text === 'string' && carriesCredential(a.text));
}

const LOGIN_WORDS = /\b(log\s?-?in|sign\s?-?in|sign\s?-?on|authenticat\w*)\b/i;

/** A description that names the sign-in screen: its kind, or a sign-in title, overlay or area. */
export function describesLogin(d: ScreenDescription): boolean {
  return d.screen_kind === 'auth' || [d.title, d.overlay, d.app_area].some((v) => !!v && LOGIN_WORDS.test(v));
}

export const LOGIN_QUESTION =
  "Is this the app's sign-in (log-in) form, where a user enters a username, email address or password to sign in? " +
  'Answer no for any other form or field, including settings, secrets, API keys, search boxes and profile forms.';

/** One yes/no vision question on a screenshot: is this the sign-in form? Only "yes" allows a credential. */
export async function checkLoginScreen(vision: VisionCaller, png: Buffer): Promise<SymptomAnswer & { ok: boolean }> {
  const a = await checkSymptom(vision, png, LOGIN_QUESTION);
  return { ...a, ok: a.answer === 'yes' };
}

export function credentialRefusal(why: string): string {
  return (
    `Refused: this would type a credential, but the screen is not the sign-in form (${why.slice(0, 160)}). ` +
    'Credentials are typed only into the sign-in form. Act without the credential, or go to the sign-in screen first.'
  );
}
