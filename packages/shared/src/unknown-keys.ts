// Unknown keys in REST requests. zod objects strip keys they don't know, so a typo'd field in a request body
// (`{"nmae": "x"}`) would parse to a valid, empty change and the API would answer 200 for nothing. Control rejects
// such requests: this walks a parsed-OK input along its schema and lists every key no object schema declares.
// The schemas themselves stay lenient, so protocol frames from older or newer agents still interoperate (P3).
import { z } from 'zod';

export interface UnknownKeys {
  /** Dotted path of the object holding the keys ('' for the top level). */
  path: string;
  keys: string[];
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// biome-ignore lint/suspicious/noExplicitAny: zod's internal def differs per schema kind; read defensively.
type AnyDef = Record<string, any>;
const defOf = (s: z.ZodType): AnyDef => (s as unknown as { _zod: { def: AnyDef } })._zod.def;

function walk(schema: z.ZodType, value: unknown, path: (string | number)[], out: UnknownKeys[]): void {
  const def = defOf(schema);
  switch (def.type) {
    case 'optional':
    case 'nullable':
    case 'default':
    case 'prefault':
    case 'nonoptional':
    case 'readonly':
    case 'catch':
      if (value === undefined || value === null) return;
      walk(def.innerType, value, path, out);
      return;
    case 'pipe':
      walk(def.in, value, path, out);
      return;
    case 'lazy':
      walk(def.getter(), value, path, out);
      return;
    case 'array':
      if (Array.isArray(value)) for (const [i, v] of value.entries()) walk(def.element, v, [...path, i], out);
      return;
    case 'record':
      if (isPlainObject(value)) for (const [k, v] of Object.entries(value)) walk(def.valueType, v, [...path, k], out);
      return;
    case 'union': {
      // The first option that accepts the value is the one zod used.
      const option = (def.options as z.ZodType[]).find((o) => o.safeParse(value).success);
      if (option) walk(option, value, path, out);
      return;
    }
    case 'object': {
      if (!isPlainObject(value)) return;
      const shape = def.shape as Record<string, z.ZodType>;
      // A catchall (passthrough, strict, or an explicit one) already decides what extra keys mean.
      const extra = def.catchall ? [] : Object.keys(value).filter((k) => !(k in shape));
      if (extra.length > 0) out.push({ path: path.join('.'), keys: extra });
      for (const [k, s] of Object.entries(shape)) if (k in value) walk(s, value[k], [...path, k], out);
      return;
    }
    default:
      // Scalars, enums, intersections and anything else: no object keys to check.
      return;
  }
}

/** Keys in `value` that no object schema in `schema` declares. Call after `schema.parse(value)` succeeded. */
export function unknownKeys(schema: z.ZodType, value: unknown): UnknownKeys[] {
  const out: UnknownKeys[] = [];
  walk(schema, value, [], out);
  return out;
}

/** Parses like `schema.parse`, and also fails (as a ZodError) when the input carries keys the schema doesn't know. */
export function parseStrict<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const parsed = schema.parse(value);
  const unknown = unknownKeys(schema, value);
  if (unknown.length > 0)
    throw new z.ZodError(
      unknown.map((u) => ({
        code: 'unrecognized_keys' as const,
        keys: u.keys,
        path: u.path === '' ? [] : u.path.split('.'),
        message: `Unrecognized key${u.keys.length > 1 ? 's' : ''}: ${u.keys.map((k) => `"${k}"`).join(', ')}`,
      })),
    );
  return parsed;
}
