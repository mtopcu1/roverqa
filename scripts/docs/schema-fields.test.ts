// Run with `pnpm docs:test`. The reference tables' defaults (scripts/docs/gen.ts) must be what parsing gives.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { fields, toJsonSchema } from './schema-fields.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
// The zod copy the contract uses (zod is not a root dependency).
const zodPath = createRequire(join(ROOT, 'packages/shared/package.json')).resolve('zod');
const { z } = (await import(pathToFileURL(zodPath).href)) as typeof import('zod');

/** The value at a generated path (`a.b`, no `[]`) in a parsed object. */
const at = (o: unknown, path: string) => path.split('.').reduce<unknown>((v, k) => (v as Record<string, unknown> | undefined)?.[k], o);

describe('reference tables: defaults', () => {
  // Shaped like the vision endpoint's max_image: an object default over fields with their own defaults.
  const Viewport = z.object({ width: z.number().int().default(1280), height: z.number().int().default(720), dpr: z.number().default(1) });
  const Schema = z.object({
    max_image: Viewport.pick({ width: true, height: true }).default({ width: 1920, height: 1080 }),
    viewport: Viewport.default({ width: 800, height: 600, dpr: 2 }),
    plain: Viewport,
    items: z.array(z.object({ size: Viewport.pick({ width: true }).default({ width: 640 }) })).default([]),
  });

  it("show an object's own default, not its fields' defaults", () => {
    const rows = Object.fromEntries(fields(toJsonSchema(z, Schema)).map((f) => [f.path, f.def]));
    expect(rows['max_image.width']).toBe('`1920`');
    expect(rows['max_image.height']).toBe('`1080`');
    expect(rows['viewport.dpr']).toBe('`2`');
    expect(rows['plain.width']).toBe('`1280`');
    expect(rows['items[].size.width']).toBe('`640`');
  });

  it('match what parsing gives when nothing is set, at every path outside arrays', () => {
    const parsed = Schema.parse({ plain: {} });
    for (const f of fields(toJsonSchema(z, Schema))) {
      if (f.path.includes('[]') || !f.def.startsWith('`')) continue;
      expect([f.path, f.def]).toEqual([f.path, `\`${JSON.stringify(at(parsed, f.path))}\``]);
    }
  });

  it("show the vision endpoint's max_image default in the settings reference", () => {
    const page = readFileSync(join(ROOT, 'docs/reference/settings.md'), 'utf8');
    expect(page).toContain('| `vision_endpoints[].max_image.width` | `integer` | `1920` |');
    expect(page).toContain('| `vision_endpoints[].max_image.height` | `integer` | `1080` |');
  });
});

describe('reference tables: deprecated keys', () => {
  it('leave out a key marked deprecated (still accepted, no longer a setting)', () => {
    const Schema = z.object({ kept: z.boolean().default(true), old: z.literal(1).optional().meta({ deprecated: true }) });
    expect(fields(toJsonSchema(z, Schema)).map((f) => f.path)).toEqual(['kept']);
  });

  it('no longer list the fixed brain.claude_memory and vision_cost.max_images_per_call in the settings reference', () => {
    const page = readFileSync(join(ROOT, 'docs/reference/settings.md'), 'utf8');
    expect(page).not.toContain('`brain.claude_memory`');
    expect(page).not.toContain('`vision_cost.max_images_per_call`');
  });
});
