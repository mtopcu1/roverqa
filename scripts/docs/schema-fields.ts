// Reference-table rows from a zod schema's JSON schema: one row per leaf field with its type and default. Used by
// scripts/docs/gen.ts; tested in schema-fields.test.ts.
import type { z as Z, ZodType } from 'zod';

export type Json = Record<string, unknown> & {
  type?: string | string[];
  properties?: Record<string, Json>;
  required?: string[];
  items?: Json;
  additionalProperties?: Json | boolean;
  anyOf?: Json[];
  oneOf?: Json[];
  enum?: unknown[];
  const?: unknown;
  default?: unknown;
  format?: string;
  pattern?: string;
};

export const code = (s: string) => (s.includes('`') ? `\`\` ${s} \`\`` : `\`${s}\``);

/** The JSON schema of the input side (defaults included), as the reference tables read it. */
export function toJsonSchema(z: typeof Z, schema: ZodType): Json {
  return z.toJSONSchema(schema, { target: 'draft-2020-12', io: 'input', unrepresentable: 'any' }) as Json;
}

/** Short type label for a JSON schema node. */
export function typeOf(s: Json): string {
  if (s.const !== undefined) return JSON.stringify(s.const);
  if (s.enum) return s.enum.map((v) => JSON.stringify(v)).join(' | ');
  const alts = s.anyOf ?? s.oneOf;
  if (alts) return [...new Set(alts.map(typeOf))].join(' | ');
  if (Array.isArray(s.type)) return s.type.join(' | ');
  if (s.type === 'array') return `${s.items ? typeOf(s.items) : 'any'}[]`;
  if (s.type === 'object' && !s.properties && s.additionalProperties && typeof s.additionalProperties === 'object')
    return `record<${typeOf(s.additionalProperties)}>`;
  if (s.type === 'string' && s.format) return `string (${s.format})`;
  return s.type ?? 'any';
}

/** Object node with properties, looking through nullable/optional unions. */
function objectOf(s: Json): Json | null {
  if (s.properties) return s;
  for (const alt of s.anyOf ?? s.oneOf ?? []) {
    const o = objectOf(alt);
    if (o) return o;
  }
  return null;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * One row per leaf field: path, type, default. Arrays of objects recurse as `field[].sub`. An object's own default
 * (`.default({ … })`) is what an omitted object parses to, so it wins over its fields' defaults: `inherited` carries
 * it down.
 */
export function fields(s: Json, prefix = '', inherited?: Record<string, unknown>): { path: string; type: string; def: string }[] {
  const rows: { path: string; type: string; def: string }[] = [];
  const obj = objectOf(s);
  if (!obj?.properties) return rows;
  const own = inherited ?? (isRecord(s.default) ? s.default : isRecord(obj.default) ? obj.default : undefined);
  for (const name of Object.keys(obj.properties).sort()) {
    const p = obj.properties[name]!;
    // A retired key the schema still accepts (so stored settings load) is not a setting any more.
    if (p.deprecated === true) continue;
    const path = prefix ? `${prefix}.${name}` : name;
    const inner = objectOf(p);
    const itemObj = p.type === 'array' && p.items ? objectOf(p.items) : null;
    const fromParent = own?.[name];
    if (inner && Object.keys(inner.properties ?? {}).length > 0)
      rows.push(...fields(p, path, isRecord(fromParent) ? fromParent : undefined));
    else if (itemObj) rows.push(...fields(itemObj, `${path}[]`));
    else {
      const required = obj.required?.includes(name) ?? false;
      const value = fromParent !== undefined ? fromParent : p.default;
      const def = value !== undefined ? code(JSON.stringify(value)) : required ? 'required' : 'optional';
      rows.push({ path, type: typeOf(p), def });
    }
  }
  return rows;
}
