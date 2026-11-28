// References to credentials and secrets, in one place: the `{{cred:name}}` grammar (typed text, instructions,
// traces, evidence) and the `env:NAME` / `secret:NAME` grammar (config). Pure functions with no I/O: each package
// brings its own readers (control's store and env, the agent's job secrets and env) and its own rendering.
import { CRED_REF_PATTERN } from './common.js';

/** A fresh global copy of the pattern: a shared /g regex keeps `lastIndex` between calls. */
const credRefs = (): RegExp => new RegExp(CRED_REF_PATTERN.source, 'g');

/** The credential names `text` refers to, in order (repeats kept). */
export function credRefNames(text: string): string[] {
  return [...text.matchAll(credRefs())].map((m) => m[1]!);
}

/** `{{cred:name}}` → its value at typing time; a name `lookup` doesn't know stays as written. */
export function substituteCredRefs(text: string, lookup: (name: string) => string | null | undefined): string {
  return text.replace(credRefs(), (ref, name: string) => lookup(name) ?? ref);
}

/** Every `{{cred:name}}` → `replacement`: for text that leaves Rover QA (issues), where even names stay out. */
export function maskCredRefs(text: string, replacement = '‹secret›'): string {
  return text.replace(credRefs(), replacement);
}

/** `{{cred:name}}` → `‹name›`: shows a reference is there and which one, never a value. */
export function highlightCredRefs(text: string): string {
  return text.replace(credRefs(), '‹$1›');
}

export interface ParsedSecretRef {
  /** `env`: an environment variable on the machine that needs it; `secret`: an entry in control's secret store. */
  source: 'env' | 'secret';
  name: string;
}

/** Split a SecretRef into its source and name; null for anything else (including an empty name). */
export function parseSecretRef(ref: string): ParsedSecretRef | null {
  const m = /^(env|secret):(.+)$/s.exec(ref);
  return m ? { source: m[1] as ParsedSecretRef['source'], name: m[2]! } : null;
}

export interface SecretReaders {
  env: Readonly<Record<string, string | undefined>>;
  /** The value of a `secret:` entry, or null when there is none. */
  secret: (name: string) => string | null | undefined;
}

/**
 * Resolve a SecretRef with the caller's readers. null when the ref is not one, or its value is unset; an empty value
 * counts as unset everywhere (an `env:` variable set to "" is not a key).
 */
export function resolveSecretRef(ref: string, readers: SecretReaders): string | null {
  const p = parseSecretRef(ref);
  if (!p) return null;
  const value = p.source === 'env' ? readers.env[p.name] : readers.secret(p.name);
  return value ? value : null;
}
