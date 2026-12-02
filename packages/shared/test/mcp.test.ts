import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { MCP_TOOL_NAMES, MCP_TOOLS, SessionBriefing } from '../src/index.js';

/** Collect every property name and $ref in a JSON schema. */
function walk(v: unknown, out: Set<string>): void {
  if (Array.isArray(v)) {
    for (const x of v) walk(x, out);
  } else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      if (k === 'properties' && x && typeof x === 'object') for (const p of Object.keys(x)) out.add(`prop:${p}`);
      if (k === '$ref' && typeof x === 'string') out.add(`ref:${x}`);
      walk(x, out);
    }
  }
}

const IMAGE_MARKERS = ['prop:sha256', 'prop:image', 'prop:screenshot', 'prop:screenshot_after', 'prop:thumbnail', 'prop:mime'];

describe('MCP tools (brain-facing)', () => {
  it.each(MCP_TOOL_NAMES)('%s never returns images or blob refs', (name) => {
    const found = new Set<string>();
    walk(z.toJSONSchema(MCP_TOOLS[name].output, { unrepresentable: 'any' }), found);
    for (const m of IMAGE_MARKERS) expect(found.has(m), `${name} output has ${m}`).toBe(false);
    for (const f of found) expect(f.includes('ImageRef') || f.includes('BlobRef')).toBe(false);
  });

  it('briefing carries no images', () => {
    const found = new Set<string>();
    walk(z.toJSONSchema(SessionBriefing, { unrepresentable: 'any' }), found);
    for (const m of IMAGE_MARKERS) expect(found.has(m)).toBe(false);
  });

  it('inputs are objects usable as MCP SDK input shapes', () => {
    for (const n of MCP_TOOL_NAMES) expect(MCP_TOOLS[n].input).toBeInstanceOf(z.ZodObject);
    expect(MCP_TOOLS.act.input.parse({ instruction: 'click Save' })).toEqual({ instruction: 'click Save' });
    expect(MCP_TOOLS.scroll.input.parse({ direction: 'down' }).amount).toBe('page');
  });

  it('done may list the mission checks not done yet; older outputs carry none', () => {
    expect(MCP_TOOLS.done.output.parse({ acknowledged: true })).toEqual({ acknowledged: true });
    const refused = { acknowledged: false, missing_checks: ['check the board'] };
    expect(MCP_TOOLS.done.output.parse(refused)).toEqual(refused);
  });
});
