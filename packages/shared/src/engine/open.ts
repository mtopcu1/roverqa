// Shapes for values the engine owns or may extend (docs/reference/engine-contract.md#version-tolerance). The engine is
// a separate service that can be newer than control and the agents: a value they don't know yet must not make a whole
// lead, plan or report unparseable. So lists the engine can grow are open (any code parses; the known ones are listed
// in the schema and in the docs), and ids the engine generates have one format of their own instead of a control prefix.
import { z } from 'zod';
import { named } from '../common.js';

/**
 * An id the engine owns (lead, plan, element, before-state, hypothesis): 1 to 128 characters of letters, digits and
 * `._:-`, starting with a letter or digit. Opaque to control, stored as given. Control's own ids (`led_…`, `hyp_…`)
 * fit the format too.
 */
export const ENGINE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const EngineId = named('EngineId', z.string().regex(ENGINE_ID_PATTERN, 'expected an engine id'));
export type EngineId = z.infer<typeof EngineId>;

/** A code a machine can group on: snake_case, optionally with one `:value` (`identity_match:0.82`). */
export const CODE_PATTERN = /^[a-z][a-z0-9_]{0,63}(:[A-Za-z0-9._-]{1,32})?$/;
export const Code = z.string().regex(CODE_PATTERN, 'expected a snake_case code');

/**
 * A value from a list a newer peer may extend: the known values are documented (OpenAPI shows them as an enum next to
 * the open string), and any other code parses as well. Readers treat an unknown value as described where it is used.
 */
export function openEnum<const T extends readonly [string, ...string[]]>(values: T) {
  return z.union([z.enum(values), Code]);
}

/** True when `value` is one of the known `values` (narrows the type). */
export function isKnown<const T extends readonly string[]>(values: T, value: string | null | undefined): value is T[number] {
  return value != null && (values as readonly string[]).includes(value);
}
