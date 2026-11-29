// The credential decorator at the Hands seam: callers pass `{{cred:name}}` references and get references back. Values
// reach the inner hands only; every string the hands report carries references; every screenshot and plan shot has
// the typed field blurred, with `masked` reported per image. Tested on hands that mask nothing themselves.
import type { Rect, SubStep } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { decodePng, solidPng } from '../src/image/png.js';
import { credentialHands } from '../src/masking/index.js';
import type { ReplayDriver } from '../src/repro/replay.js';
import type { ActOptions, ActOutcome } from '../src/runtime/hands.js';
import { FakeHands } from './helpers/fixtures.js';

const VALUE = 's3cret-pass';
const CREDS = [{ name: 'demo-user', value: VALUE }];
const OPTS: ActOptions = { timeoutMs: 1000 };

const FIELD: Rect = { left: 60, top: 60, width: 200, height: 28 };
const form = (typed: number) =>
  solidPng(
    320,
    180,
    [250, 250, 250],
    [
      { rect: { left: 0, top: 0, width: 320, height: 30 }, rgb: [40, 60, 120] },
      { rect: FIELD, rgb: [235, 235, 235] },
      ...Array.from({ length: typed }, (_, i) => ({
        rect: { left: FIELD.left + 6 + i * 9, top: FIELD.top + 7, width: 5, height: 14 },
        rgb: [20, 20, 20] as [number, number, number],
      })),
    ],
  );
const EMPTY = form(0);
const TYPED = form(12);
const inner = { left: FIELD.left + 4, top: FIELD.top + 6, width: FIELD.width - 8, height: FIELD.height - 12 };

/** Max per-channel spread in a rect: ~0 for a blurred field, large where glyphs show. */
function spread(png: Buffer, r: Rect): number {
  const img = decodePng(png);
  let lo = 255;
  let hi = 0;
  for (let y = r.top; y < r.top + r.height; y++)
    for (let x = r.left; x < r.left + r.width; x++) {
      const v = img.data[(y * img.width + x) * 4]!;
      lo = Math.min(lo, v);
      hi = Math.max(hi, v);
    }
  return hi - lo;
}

/** Every string leaf of a value (Buffers and Maps are not text). */
function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) strings(x, out);
  else if (v && typeof v === 'object' && !Buffer.isBuffer(v) && !(v instanceof Map) && !(v instanceof Set))
    for (const x of Object.values(v)) strings(x, out);
  return out;
}

function sub(index: number, over: Partial<SubStep>): SubStep {
  return {
    index,
    kind: 'action',
    status: 'finished',
    started_at: '2026-11-24T12:00:00.000Z',
    duration_ms: 5,
    thought: null,
    output: null,
    yaml_flow: null,
    screenshot: null,
    observation_id: null,
    locate_prompt: null,
    center: null,
    rect: null,
    action_type: null,
    typed_text: null,
    key_name: null,
    scroll: null,
    tokens: null,
    error: null,
    ...over,
  };
}

/**
 * Hands that mask nothing: an act types what it was told into the field and echoes the value back everywhere a real
 * adapter could (summary, error, thought, locate prompt, typed text, yaml flow), with a plan shot after the typing.
 */
class EchoHands extends FakeHands implements ReplayDriver {
  readonly located: string[] = [];
  readonly performed: (string | null)[] = [];
  throwOnAct = false;
  constructor() {
    super(EMPTY);
  }
  private echo(typed: string): ActOutcome {
    this.current = TYPED;
    return {
      status: 'partial',
      summary: `typed ${typed}`,
      error: `Input "${typed}" failed: element detached`,
      ms: 5,
      mapped: {
        substeps: [
          sub(0, { kind: 'locate', locate_prompt: `field showing ${typed}`, rect: FIELD, center: [160, 74] }),
          sub(1, { action_type: 'Input', thought: `I type ${typed}`, typed_text: typed, yaml_flow: [{ aiInput: '', value: typed }] }),
          sub(2, { kind: 'plan', output: 'done' }),
        ],
        planShots: new Map([[2, TYPED]]),
        tokens: { input: 1, output: 1, calls: 1 },
      },
    };
  }
  override async act(instruction: string, opts?: ActOptions): Promise<ActOutcome> {
    this.acts.push(instruction);
    if (opts) this.actOpts.push(opts);
    if (this.throwOnAct) throw new Error(`aiAct "${instruction}" crashed`);
    return this.echo(instruction.replace(/^type (.*) into .*$/, '$1'));
  }
  override async replay(entries: Record<string, unknown>[], _opts?: ActOptions): Promise<ActOutcome> {
    this.replays.push(entries);
    return this.echo(String(entries[0]?.value ?? ''));
  }
  override async locate(prompt: string) {
    this.located.push(prompt);
    return super.locate(prompt);
  }
  async perform(a: Parameters<ReplayDriver['perform']>[0]): Promise<void> {
    this.performed.push(a.text);
    if (a.action_type === 'Input') this.current = TYPED;
  }
}

describe('credential hands', () => {
  it('substitute references for the inner hands and report only references back', async () => {
    const h = new EchoHands();
    const c = credentialHands(h, CREDS);
    const out = await c.act('type {{cred:demo-user}} into Password', OPTS);
    expect(h.acts[0]).toBe(`type ${VALUE} into Password`);
    // Callers pass no values in the options: the decorator owns them.
    expect(JSON.stringify(h.actOpts[0])).not.toContain(VALUE);
    for (const s of strings({ ...out, mapped: { ...out.mapped, planShots: null } })) expect(s).not.toContain(VALUE);
    expect(out.error).toBe('Input "{{cred:demo-user}}" failed: element detached');
    expect(out.mapped.substeps[1]!.typed_text).toBe('{{cred:demo-user}}');
    expect(out.mapped.substeps[0]!.locate_prompt).toBe('field showing {{cred:demo-user}}');
  });

  it('substitute inside replayed flow entries, located prompts and performed actions', async () => {
    const h = new EchoHands();
    const c = credentialHands(h, CREDS);
    const out = await c.replay([{ aiInput: '', value: '{{cred:demo-user}}', locate: 'password field' }], OPTS);
    expect(h.replays[0]![0]!.value).toBe(VALUE);
    expect(JSON.stringify(out.mapped.substeps)).not.toContain(VALUE);
    await c.locate('field showing {{cred:demo-user}}');
    expect(h.located).toEqual([`field showing ${VALUE}`]);
    await c.perform({ action_type: 'Input', center: [160, 74], text: '{{cred:demo-user}}', key: null, scroll: null, locate_prompt: null });
    expect(h.performed).toEqual([VALUE]);
  });

  it('mask a value in an error the inner hands throw', async () => {
    const h = new EchoHands();
    h.throwOnAct = true;
    const c = credentialHands(h, CREDS);
    await expect(c.act('type {{cred:demo-user}} into Password', OPTS)).rejects.toThrow(
      'aiAct "type {{cred:demo-user}} into Password" crashed',
    );
  });

  it('blur the typed field in plan shots and later screenshots, and say which images were blurred', async () => {
    const h = new EchoHands();
    const c = credentialHands(h, CREDS);
    const before = await c.maskedShot();
    expect(before.masked).toBe(false);
    const out = await c.act('type {{cred:demo-user}} into Password', OPTS);
    const plan = out.mapped.planShots.get(2)!;
    expect(spread(plan, inner)).toBeLessThan(40);
    expect(out.mapped.maskedShots?.has(2)).toBe(true);
    const after = await c.maskedShot();
    expect(after.masked).toBe(true);
    expect(spread(after.png, inner)).toBeLessThan(40);
    expect(spread(await c.screenshot(), inner)).toBeLessThan(40);
  });

  it('blur a field typed by a performed recorded action', async () => {
    const h = new EchoHands();
    const c = credentialHands(h, CREDS);
    await c.perform({ action_type: 'Input', center: [160, 74], text: '{{cred:demo-user}}', key: null, scroll: null, locate_prompt: null });
    const shot = await c.maskedShot();
    expect(shot.masked).toBe(true);
    expect(spread(shot.png, inner)).toBeLessThan(40);
  });

  it('wrap once: hands that already carry the credentials are returned as they are', () => {
    const h = new EchoHands();
    const c = credentialHands(h, CREDS);
    expect(credentialHands(c, CREDS)).toBe(c);
  });

  it('still substitute and mask text when no credential is masked in screenshots', async () => {
    const h = new EchoHands();
    const c = credentialHands(h, [{ ...CREDS[0]!, mask_in_screenshots: false }]);
    const out = await c.act('type {{cred:demo-user}} into Password', OPTS);
    expect(h.acts[0]).toContain(VALUE);
    expect(out.summary).toBe('typed {{cred:demo-user}}');
    expect((await c.maskedShot()).masked).toBe(false);
  });
});
