// Tool outputs rendered as compact text for the brain. Text only: no images, no blob hashes ever leave here.
import type { McpToolName, McpToolOutput } from '@roverqa/shared';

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
  if (d.primary_controls.length) lines.push(`Controls: ${d.primary_controls.join(', ')}`);
  const more = [d.more_content.below ? 'below' : null, d.more_content.right ? 'to the right' : null].filter(Boolean);
  if (more.length) lines.push(`More content ${more.join(' and ')} (use scroll).`);
  else if (d.scrollable.vertical || d.scrollable.horizontal) lines.push('Scrollable.');
  lines.push(`Visual anomalies: ${d.anomalies.length ? d.anomalies.join(' | ') : 'none seen'}`);
  lines.push(`(step ${v.step_seq})`);
  return lines.join('\n');
}

export function renderToolOutput<N extends McpToolName>(name: N, out: McpToolOutput<N>): string {
  switch (name) {
    case 'look':
    case 'scroll':
      return renderScreen(out as ScreenView);
    case 'act': {
      const a = out as McpToolOutput<'act'>;
      const head =
        a.status === 'ok'
          ? `Action done${a.summary ? `: ${a.summary}` : '.'}`
          : a.status === 'partial'
            ? `Action PARTLY done: ${a.error ?? ''}`
            : `Action FAILED: ${a.error ?? 'unknown error'}`;
      const lines = [head];
      if (a.actions.length) lines.push(`Did: ${a.actions.join('; ')}`);
      if (a.passed_through.length) lines.push(`Passed through: ${a.passed_through.map(where).join(' → ')}`);
      lines.push(renderScreen(a.screen));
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
    case 'done':
      return (out as McpToolOutput<'done'>).acknowledged
        ? 'Acknowledged. The mission is recorded as finished; end your turn.'
        : 'Not acknowledged: this is a discovery session. It ends on its own schedule. Keep exploring areas you have not visited yet.';
    default:
      return JSON.stringify(out);
  }
}
