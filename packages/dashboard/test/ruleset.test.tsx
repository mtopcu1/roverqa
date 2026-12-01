// @vitest-environment happy-dom
// Settings › Ruleset: shipped rules grouped with a switch and their false-alarm rate (noisy at half or more), a switch
// saved as a choice only when it differs from the rule's default, the own-rule form's blocks turned into a rule control
// accepts, and a save over a newer version shown as "Changed elsewhere".
import { type ShippedRuleView, UserRule } from '@roverqa/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Api } from '../src/data/api.js';
import { createFixtureApi } from '../src/data/fixtures.js';
import { ApiProvider } from '../src/data/hooks.js';
import { describeRule, draftOf, emptyDraft, groupShipped, ruleOf, switchShipped } from '../src/data/ruleset-view.js';
import { RulesetSection } from '../src/pages/settings/Ruleset.js';
import { loadBundle, loadHosts } from './load.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const P = 'prj_taskboard';
const stats = { hits: 0, confirmed: 0, false_alarms: 0, false_alarm_rate: null, noisy: false };
const shipped = (id: string, group: string, enabled_by_default = true): ShippedRuleView => ({
  id,
  group,
  name: id,
  description: '',
  enabled_by_default,
  enabled: enabled_by_default,
  stats,
});
const none = { disabled_rules: [], enabled_rules: [], user_rules: [], intuition: { enabled: false, app_behaviour: '' } };

describe('shipped rules', () => {
  it('group in the contract order; a group a newer engine adds comes last, in words', () => {
    const groups = groupShipped([
      shipped('a', 'timing'),
      shipped('b', 'accessibility_hints'),
      shipped('c', 'screen'),
      shipped('d', 'timing'),
    ]);
    expect(groups.map((g) => [g.label, g.rules.map((r) => r.id)])).toEqual([
      ['Screen', ['c']],
      ['Timing', ['a', 'd']],
      ['Accessibility hints', ['b']],
    ]);
  });

  it('a switch is kept only where it differs from the default', () => {
    const on = shipped('l-overlap', 'layout');
    const off = shipped('l-cut-off', 'layout', false);
    const a = switchShipped(none, on, false);
    expect(a).toMatchObject({ disabled_rules: ['l-overlap'], enabled_rules: [] });
    expect(switchShipped(a, on, true)).toMatchObject({ disabled_rules: [], enabled_rules: [] });
    const b = switchShipped(a, off, true);
    expect(b).toMatchObject({ disabled_rules: ['l-overlap'], enabled_rules: ['l-cut-off'] });
    expect(switchShipped(b, off, false).enabled_rules).toEqual([]);
  });
});

describe('the own-rule form', () => {
  const draft = (over: Partial<ReturnType<typeof emptyDraft>>) => ({ ...emptyDraft(), ...over });

  it('says what to fix first, in words', () => {
    expect(ruleOf(draft({ text: 'x' }), [])).toEqual({ error: 'Give the rule a name.' });
    expect(ruleOf(draft({ name: 'A', where: 'screens' }), [])).toMatchObject({
      error: expect.stringContaining('Pick at least one screen'),
    });
    expect(ruleOf(draft({ name: 'A' }), [])).toMatchObject({ error: expect.stringContaining('text to look for') });
    expect(ruleOf(draft({ name: 'A', what: 'response_time', limit: '0' }), [])).toMatchObject({
      error: expect.stringContaining('milliseconds'),
    });
    expect(ruleOf(draft({ name: 'A', what: 'count', subject: 'rows', limit: '2.5' }), [])).toMatchObject({
      error: expect.stringContaining('whole number'),
    });
  });

  it('builds a rule control accepts, with an id from its name that no other rule has', () => {
    const r = ruleOf(
      draft({ name: 'Board loads fast!', where: 'name_contains', nameText: ' Board ', what: 'response_time', limit: '2000' }),
      ['u-board-loads-fast'],
    );
    expect('rule' in r && r.rule).toEqual({
      id: 'u-board-loads-fast-2',
      name: 'Board loads fast!',
      enabled: true,
      where: { match: 'name_contains', text: 'Board' },
      what: { kind: 'response_time' },
      limit: { value: 2000, unit: 'ms' },
    });
    const count = ruleOf(
      draft({ name: 'Five', where: 'screens', screenIds: ['scr_board'], what: 'count', subject: 'columns', op: 'lte', limit: '5' }),
      [],
    );
    expect('rule' in count && UserRule.parse(count.rule)).toMatchObject({
      what: { kind: 'count', op: 'lte' },
      limit: { value: 5, unit: null },
    });
  });

  it('an edited rule keeps its id and reads back the same', () => {
    const rule = UserRule.parse({
      id: 'u-five',
      name: 'Five',
      enabled: false,
      where: { match: 'screens', screen_ids: ['scr_board'] },
      what: { kind: 'count', subject: 'columns', op: 'lte' },
      limit: { value: 5, unit: null },
    });
    expect(ruleOf(draftOf(rule), ['u-five'])).toEqual({ rule });
    expect(describeRule(rule, () => 'Board')).toBe('On Board, at most 5 columns');
  });
});

describe('the Ruleset tab', () => {
  let host: HTMLDivElement;
  let root: Root;
  let api: Api;
  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    api = createFixtureApi(loadBundle(), { clock: () => 0, speed: 1, leadMs: 120_000, tickMs: 60_000, hosts: loadHosts() });
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  const settle = async (until: () => unknown) => {
    for (let i = 0; i < 50 && !until(); i++) await act(async () => new Promise((r) => setTimeout(r, 10)));
  };
  const row = (id: string) => host.querySelector(`[data-testid="rule-${id}"]`)!;
  const sw = (id: string) => row(id).querySelector<HTMLButtonElement>('[role="switch"]')!;

  async function render() {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <ApiProvider api={api}>
            <MemoryRouter>
              <RulesetSection />
            </MemoryRouter>
          </ApiProvider>
        </QueryClientProvider>,
      );
    });
    await settle(() => host.querySelector('[data-testid="rule-l-overlap"]'));
  }

  it('shows each shipped rule with its switch, hits and false-alarm rate; noisy at half or more', async () => {
    await render();
    expect(sw('l-overlap').getAttribute('aria-checked')).toBe('false');
    expect(sw('l-cut-off').getAttribute('aria-checked')).toBe('true');
    expect(row('l-overlap').textContent).toContain('9 hits · 2 confirmed');
    expect(row('l-overlap').textContent).toContain('71% false alarms');
    expect(row('l-overlap').textContent).toContain('Noisy');
    expect(row('r-count').textContent).not.toContain('Noisy');
    expect(row('u-no-undefined').textContent).toContain('Noisy');
    expect(row('l-cut-off').textContent).toContain('No hits yet');
    expect([...host.querySelectorAll('[data-testid="ruleset-shipped"] h3')].map((h) => h.textContent)).toEqual([
      'Screen',
      'Layout',
      'Timing',
      'Consistency',
      'Action pairs',
    ]);
  });

  it('a switch saves at once with the version it started from', async () => {
    await render();
    await act(async () => sw('l-overlap').click());
    await settle(() => sw('l-overlap').getAttribute('aria-checked') === 'true');
    expect(sw('l-overlap').getAttribute('aria-checked')).toBe('true');
    const saved = await api.call('getProjectRuleset', { params: { project_id: P } });
    expect(saved).toMatchObject({ version: 5, disabled_rules: [] });
  });

  it('a save over a change made elsewhere says so and offers Reload', async () => {
    await render();
    // Someone else saves first.
    const now = await api.call('getProjectRuleset', { params: { project_id: P } });
    await api.call('updateProjectRuleset', {
      params: { project_id: P },
      body: { base_version: now.version, disabled_rules: [], enabled_rules: [], user_rules: [], intuition: now.intuition },
    });
    await act(async () => sw('r-count').click());
    await settle(() => host.querySelector('[data-testid="ruleset-conflict"]'));
    expect(host.querySelector('[data-testid="ruleset-conflict"]')?.textContent).toContain('Changed elsewhere');
    const reload = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Reload')!;
    await act(async () => reload.click());
    await settle(
      () => !host.querySelector('[data-testid="ruleset-conflict"]') && !host.querySelector('[data-testid="rule-u-no-undefined"]'),
    );
    expect(host.querySelector('[data-testid="ruleset-conflict"]')).toBeNull();
    expect(host.querySelector('[data-testid="rule-u-no-undefined"]')).toBeNull();
  });
});
