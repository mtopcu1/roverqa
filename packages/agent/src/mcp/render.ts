// Tool outputs rendered as compact text for the brain. Text only: no images, no blob hashes ever leave here.
import type { ActVerification, ArrivalChecklist, AssignmentView, McpToolName, McpToolOutput } from '@roverqa/shared';

type ScreenView = McpToolOutput<'look'>;
type Location = ScreenView['location'];

function where(l: Location): string {
  const name = l.name ?? 'an unnamed screen';
  switch (l.status) {
    case 'known':
      return `${name} (known, visited ${l.visits}×)`;
    case 'new':
      return `NEW screen "${name}"`;
    case 'uncertain':
      return `${name} (uncertain match)`;
    default:
      return `${name} (not identified: memory offline)`;
  }
}

export function renderScreen(v: ScreenView): string {
  const d = v.description;
  const lines = [`You are on: ${where(v.location)}.`];
  if (v.location.expected_screen) lines.push(`UNEXPECTED: memory predicted "${v.location.expected_screen.name}" here.`);
  if (v.unchanged) lines.push('The screen looks unchanged since the previous step.');
  lines.push(
    `Area: ${d.app_area} | kind: ${d.screen_kind} | title: ${d.title ?? '-'} | nav: ${d.nav_selected ?? '-'} | overlay: ${d.overlay ?? '-'}`,
  );
  if (d.regions.length) lines.push(`Regions: ${d.regions.join(', ')}`);
  if (d.elements.length) {
    lines.push(
      `Elements: ${d.elements
        .slice(0, 25)
        .map(
          (e) =>
            `${e.label} [${e.type.replace('_', ' ')}${e.confidence === 'high' ? '' : `, ${e.confidence}`}${e.occluded ? ', partly covered' : ''}]`,
        )
        .join('; ')}`,
    );
  } else if (d.primary_controls.length) lines.push(`Controls: ${d.primary_controls.join(', ')}`);
  if (d.counters.length) lines.push(`Numbers shown: ${d.counters.join(' | ')}`);
  if (d.occlusions.length) lines.push(`Overlaps: ${d.occlusions.join(' | ')}`);
  const more = [d.more_content.below ? 'below' : null, d.more_content.right ? 'to the right' : null].filter(Boolean);
  if (more.length) lines.push(`More content ${more.join(' and ')} (use scroll).`);
  else if (d.scrollable.vertical || d.scrollable.horizontal) lines.push('Scrollable.');
  lines.push(`Visual anomalies: ${d.anomalies.length ? d.anomalies.join(' | ') : 'none seen'}`);
  lines.push(`(step ${v.step_seq})`);
  return lines.join('\n');
}

export function renderVerification(v: ActVerification): string {
  if (v.verified === false) {
    return `act_failed: ${v.note ?? 'the intended effect did not happen'}. The action most likely did not land (Rover${
      v.retried ? ' already retried with precise locating' : ' checked the screen'
    }). This is NOT an app bug by itself: name the element more precisely (its exact visible text) or move on.`;
  }
  const what =
    v.outcome === 'exit' ? 'went to another screen' : v.outcome === 'local' ? 'changed this screen in place' : 'nothing visible changed';
  return `Effect: ${what}${v.verified === true ? ' (checked)' : ''}${v.note ? `; ${v.note}` : ''}.`;
}

export function renderChecklist(c: ArrivalChecklist): string {
  if (c.done && !c.hints?.length)
    return `Checklist for ${c.screen_name ?? 'this screen'}: done. Nothing left to try here; go on with your assigned target.`;
  const lines = [`Checklist for ${c.screen_name ?? 'this screen'} (work through it as your persona would):`];
  if (c.untried_elements.length)
    lines.push(
      `- Untried: ${c.untried_elements.map((e) => `${e.label} [${e.type.replace('_', ' ')}${e.confidence === 'high' ? '' : `, ${e.confidence}`}]`).join('; ')}`,
    );
  for (const i of c.untried_inputs) lines.push(`- Field "${i.field}": try ${i.classes.join(', ')} input`);
  if (!c.escape_back_tried) lines.push('- Press Escape / go Back once');
  if (!c.double_click_tried) lines.push('- Double-click something that should react once (e.g. a submit button)');
  if (c.unscrolled) lines.push('- Scroll: there is unseen content');
  for (const h of c.hints ?? []) lines.push(`- ${h}`);
  return lines.join('\n');
}

/** The assigned target in one or two lines: what, where, why, and that the brain executes it or skips it. */
export function renderAssignment(a: AssignmentView): string {
  if (!a.element && !a.screen_name) return `No target assigned right now: ${a.reason}`;
  const what = a.element ? `"${a.element.label}" (${a.element.type.replace('_', ' ')})` : 'this screen';
  const head =
    a.status === 'new' ? `Your next assigned target${a.kind === 'random' ? ' (random draw)' : ''}` : 'Your assigned target (still open)';
  return `${head}: ${what} on ${a.screen_name ?? 'an unknown screen'}${a.screen_id ? ` [${a.screen_id}]` : ''} — ${a.reason}. Execute it, or skip_target(reason).`;
}

export function renderToolOutput<N extends McpToolName>(name: N, out: McpToolOutput<N>): string {
  switch (name) {
    case 'look':
    case 'scroll':
      return renderScreen(out as ScreenView);
    case 'act': {
      const a = out as McpToolOutput<'act'>;
      if (a.rejected) return `${a.rejected}\nNothing was done. You are still on: ${where(a.screen.location)}.`;
      const head =
        a.status === 'ok'
          ? `Action done${a.summary ? `: ${a.summary}` : '.'}`
          : a.status === 'partial'
            ? `Action PARTLY done: ${a.error ?? ''}`
            : a.status === 'infra_error'
              ? `Action NOT DONE, the vision service refused: ${a.error ?? 'unknown error'}. Not a finding about the app.`
              : `Action FAILED: ${a.error ?? 'unknown error'}`;
      const lines = [head];
      if (a.actions.length) lines.push(`Did: ${a.actions.join('; ')}`);
      if (a.passed_through.length) lines.push(`Passed through: ${a.passed_through.map(where).join(' → ')}`);
      if (a.verification) lines.push(renderVerification(a.verification));
      lines.push(renderScreen(a.screen));
      if (a.checklist && (!a.checklist.done || a.checklist.hints?.length)) lines.push(renderChecklist(a.checklist));
      // Hints already shown with the checklist are not repeated.
      const hints = (a.hints ?? []).filter((h) => !a.checklist?.hints?.includes(h));
      if (hints.length) lines.push(...hints.map((h) => `Hint: ${h}`));
      // A free assignment is said once; a target on every act until it is done.
      if (a.assignment && (a.assignment.status === 'new' || a.assignment.kind !== 'free')) lines.push(renderAssignment(a.assignment));
      return lines.join('\n');
    }
    case 'route_to': {
      const r = out as McpToolOutput<'route_to'>;
      const head =
        r.outcome === 'arrived'
          ? `Arrived after ${r.steps_total} known steps.`
          : r.outcome === 'no_path'
            ? 'No known path to that screen.'
            : `Known path FAILED at step ${(r.failed_at_step ?? 0) + 1} of ${r.steps_total}. A known path that fails is suspicious.`;
      return `${head}\n${renderScreen(r.screen)}`;
    }
    case 'skip_target': {
      const r = out as McpToolOutput<'skip_target'>;
      const lines = r.skipped
        ? ['Skip logged.', renderAssignment(r.assignment)]
        : [
            "Not skipped yet: you weren't on the target's screen. Look at it here: execute it, or skip_target(reason) with what you see.",
            renderAssignment(r.assignment),
          ];
      if (r.route) lines.push(routeLine(r.route.outcome, r.route.steps_total, r.route.failed_at_step));
      lines.push(renderScreen(r.screen), renderChecklist(r.checklist));
      return lines.join('\n');
    }
    case 'checklist':
      return renderChecklist(out as McpToolOutput<'checklist'>);
    case 'done': {
      const d = out as McpToolOutput<'done'>;
      if (d.acknowledged) return 'Acknowledged. The mission is recorded as finished; end your turn.';
      if (d.missing_checks?.length)
        return [
          'Not acknowledged: the mission asks for checks you have not done yet:',
          ...d.missing_checks.map((c) => `- ${c}`),
          'Do them now (look at each place the goal names). If one cannot be done, call done() again and say why in the summary.',
        ].join('\n');
      return 'Not acknowledged: this is a discovery session. It ends on its own schedule. Keep exploring areas you have not visited yet.';
    }
    default:
      return JSON.stringify(out);
  }
}

/** One line for the brain about a route Rover took to the assigned target. */
export function routeLine(outcome: 'arrived' | 'failed' | 'no_path' | 'already_there', steps: number, failedAt: number | null): string {
  if (outcome === 'arrived') return `Rover routed you there (${steps} known step${steps === 1 ? '' : 's'}).`;
  if (outcome === 'already_there') return 'You are on that screen.';
  if (outcome === 'no_path') return 'No known path to that screen: navigate there yourself with act().';
  return `The known path FAILED at step ${(failedAt ?? 0) + 1} of ${steps} (a known path that fails is itself suspicious): navigate there yourself with act().`;
}
