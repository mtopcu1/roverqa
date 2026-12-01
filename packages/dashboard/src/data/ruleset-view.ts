// Settings › Ruleset without React: the shipped rules grouped for the page, a switch flipped into the saved choices,
// one own rule in plain words, and the "Add your own rule" form's draft turned into a rule control accepts.
import {
  type COUNT_OPS,
  type ProjectRuleset,
  RULE_GROUPS,
  RULE_MAX_RESPONSE_MS,
  type ShippedRuleView,
  type UpdateRulesetRequest,
  USER_RULE_ID_PREFIX,
  UserRule,
} from '@roverqa/shared';

/** A save's body without its version: the whole set of choices. */
export type Choices = Omit<UpdateRulesetRequest, 'base_version'>;

type CountOp = (typeof COUNT_OPS)[number];

const GROUP_LABEL: Record<string, string> = {
  screen: 'Screen',
  layout: 'Layout',
  timing: 'Timing',
  consistency: 'Consistency',
  action_pairs: 'Action pairs',
};

/** A group's heading; a group a newer engine added reads as its code in words. */
const groupLabel = (group: string) => GROUP_LABEL[group] ?? group.replace(/[_-]+/g, ' ').replace(/^./, (c) => c.toUpperCase());

/** The shipped rules by group, known groups first in their order, then newer ones in the order they come. */
export function groupShipped(rules: readonly ShippedRuleView[]): { group: string; label: string; rules: ShippedRuleView[] }[] {
  const order = [...RULE_GROUPS, ...rules.map((r) => r.group).filter((g) => !RULE_GROUPS.some((k) => k === g))];
  return [...new Set(order)]
    .map((group) => ({ group, label: groupLabel(group), rules: rules.filter((r) => r.group === group) }))
    .filter((g) => g.rules.length > 0);
}

/** The choices as saved, ready to change and send back whole. */
export function choicesOf(view: ProjectRuleset): Choices {
  return {
    disabled_rules: view.disabled_rules,
    enabled_rules: view.enabled_rules,
    user_rules: view.user_rules.map((u) => u.rule),
    intuition: view.intuition,
  };
}

/** Turn a shipped rule on or off: only a choice that differs from the rule's default is kept. */
export function switchShipped(c: Choices, rule: Pick<ShippedRuleView, 'id' | 'enabled_by_default'>, on: boolean): Choices {
  const without = (ids: readonly string[]) => ids.filter((x) => x !== rule.id);
  return {
    ...c,
    disabled_rules: !on && rule.enabled_by_default ? [...without(c.disabled_rules), rule.id] : without(c.disabled_rules),
    enabled_rules: on && !rule.enabled_by_default ? [...without(c.enabled_rules), rule.id] : without(c.enabled_rules),
  };
}

export const OP_LABEL: Record<CountOp, string> = { lt: 'fewer than', lte: 'at most', eq: 'exactly', gte: 'at least', gt: 'more than' };

/** One own rule in a line: where, what and its limit. */
export function describeRule(rule: UserRule, screenName: (id: string) => string = (id) => id): string {
  const w = rule.where;
  const where =
    w.match === 'any'
      ? 'On any screen'
      : w.match === 'screens'
        ? `On ${w.screen_ids.map(screenName).join(', ')}`
        : `On screens named “${w.text}”`;
  const x = rule.what;
  const limit = rule.limit?.value;
  const what =
    x.kind === 'text_present'
      ? `the text “${x.text}” is shown`
      : x.kind === 'text_absent'
        ? `the text “${x.text}” is never shown`
        : x.kind === 'element_visible'
          ? `${x.element} is visible`
          : x.kind === 'count'
            ? `${OP_LABEL[x.op]} ${limit} ${x.subject}`
            : `the app answers within ${formatMs(limit ?? 0)}`;
  return `${where}, ${what}`;
}

const formatMs = (ms: number) => (ms >= 1000 && ms % 100 === 0 ? `${ms / 1000} s` : `${ms} ms`);

/** What an own rule can check, in the form's order. */
export const RULE_KINDS = ['text_absent', 'text_present', 'count', 'element_visible', 'response_time'] as const;

/** The form's blocks, as typed: every field a string so a half-typed value stays as it is. */
export interface RuleDraft {
  id: string | null;
  name: string;
  enabled: boolean;
  where: 'any' | 'screens' | 'name_contains';
  screenIds: string[];
  nameText: string;
  what: (typeof RULE_KINDS)[number];
  text: string;
  subject: string;
  op: CountOp;
  element: string;
  limit: string;
}

export const emptyDraft = (): RuleDraft => ({
  id: null,
  name: '',
  enabled: true,
  where: 'any',
  screenIds: [],
  nameText: '',
  what: 'text_absent',
  text: '',
  subject: '',
  op: 'lte',
  element: '',
  limit: '',
});

export function draftOf(rule: UserRule): RuleDraft {
  const d = { ...emptyDraft(), id: rule.id, name: rule.name, enabled: rule.enabled, where: rule.where.match, what: rule.what.kind };
  if (rule.where.match === 'screens') d.screenIds = [...rule.where.screen_ids];
  if (rule.where.match === 'name_contains') d.nameText = rule.where.text;
  const x = rule.what;
  if (x.kind === 'text_present' || x.kind === 'text_absent') d.text = x.text;
  if (x.kind === 'count') Object.assign(d, { subject: x.subject, op: x.op });
  if (x.kind === 'element_visible') d.element = x.element;
  if (rule.limit) d.limit = String(rule.limit.value);
  return d;
}

/** A new rule's id from its name: `u-` and the name in lower case, made unique among `taken`. */
function newRuleId(name: string, taken: readonly string[]): string {
  const slug =
    name
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40)
      .replace(/-+$/, '') || 'rule';
  const base = `${USER_RULE_ID_PREFIX}${slug}`;
  let id = base;
  for (let n = 2; taken.includes(id); n++) id = `${base}-${n}`;
  return id;
}

/** The draft as a rule, or what to fix first in plain words. */
export function ruleOf(d: RuleDraft, taken: readonly string[]): { rule: UserRule } | { error: string } {
  const name = d.name.trim();
  if (!name) return { error: 'Give the rule a name.' };
  if (d.where === 'screens' && d.screenIds.length === 0) return { error: 'Pick at least one screen, or choose “Any screen”.' };
  if (d.where === 'name_contains' && !d.nameText.trim()) return { error: 'Type the part of the screen name to match.' };
  if ((d.what === 'text_present' || d.what === 'text_absent') && !d.text.trim()) return { error: 'Type the text to look for.' };
  if (d.what === 'count' && !d.subject.trim()) return { error: 'Say what to count, e.g. “rows” or “cards”.' };
  if (d.what === 'element_visible' && !d.element.trim()) return { error: 'Name the element that should be visible.' };
  const value = Number(d.limit);
  if (d.what === 'count' && (d.limit.trim() === '' || !Number.isInteger(value) || value < 0))
    return { error: 'The count limit is a whole number of 0 or more.' };
  if (d.what === 'response_time' && (d.limit.trim() === '' || !Number.isInteger(value) || value < 1 || value > RULE_MAX_RESPONSE_MS))
    return { error: `The time limit is whole milliseconds, from 1 to ${RULE_MAX_RESPONSE_MS}.` };
  const where =
    d.where === 'any'
      ? { match: 'any' as const }
      : d.where === 'screens'
        ? { match: 'screens' as const, screen_ids: d.screenIds }
        : { match: 'name_contains' as const, text: d.nameText.trim() };
  const what =
    d.what === 'text_present' || d.what === 'text_absent'
      ? { kind: d.what, text: d.text.trim() }
      : d.what === 'count'
        ? { kind: 'count' as const, subject: d.subject.trim(), op: d.op }
        : d.what === 'element_visible'
          ? { kind: 'element_visible' as const, element: d.element.trim() }
          : { kind: 'response_time' as const };
  const limit = d.what === 'count' ? { value, unit: null } : d.what === 'response_time' ? { value, unit: 'ms' } : null;
  const parsed = UserRule.safeParse({ id: d.id ?? newRuleId(name, taken), name, enabled: d.enabled, where, what, limit });
  if (!parsed.success) return { error: `The rule isn't valid yet: ${parsed.error.issues[0]?.message ?? 'check its blocks'}.` };
  return { rule: parsed.data };
}

/** The false-alarm rate as a whole percent, or null while no hit was judged. */
export const ratePct = (rate: number | null) => (rate == null ? null : Math.round(rate * 100));
