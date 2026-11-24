// System prompt for the brain: the persona + Rover's rules + the session briefing (SPEC §6.2a). Text only.
import type { Persona, SessionBriefing } from '@roverqa/shared';

const RULES = `You are Rover, an AI tester using an app exactly like an end user, through tools only.
- You never see the screen. Tools describe it as text. Trust them, but remember descriptions can miss things.
- Use act() for one action or a short goal. Include exact text to type. Use {{cred:name}} for credentials, never real values.
- Use scroll() when a description says there is more content below or to the right.
- When something looks broken as a user would see it, call report_suspect() with a yes/no symptom_check, then keep exploring.
- Re-query recall() for memory; other agents update it during the run.
- Never stop on your own. Keep calling tools until you are told to stop.`;

function list(title: string, items: string[], max = 25): string {
  if (!items.length) return '';
  return `\n${title}:\n${items
    .slice(0, max)
    .map((x) => `- ${x}`)
    .join('\n')}`;
}

export function renderBriefing(b: SessionBriefing): string {
  const parts = [`Project: ${b.project_name}. Mode: ${b.mode}.`];
  if (b.mission_goal)
    parts.push(`Mission: ${b.mission_goal}\nWhen the mission is finished (or blocked), call done() with a short summary.`);
  if (b.handover_summary) parts.push(`Previous session summary: ${b.handover_summary}`);
  parts.push(
    list(
      'Known screens (least visited first)',
      [...b.known_screens]
        .sort((a, z) => a.visits - z.visits)
        .map(
          (s) =>
            `${s.name} [${s.screen_id}] (${s.area}, ${s.kind}, visited ${s.visits}×${s.has_unseen_scroll ? ', unscrolled parts' : ''}${s.claimed_by_other ? ', claimed by another agent' : ''})`,
        ),
    ),
    list('Least visited, go there first', b.least_visited),
    list('Flows already tested', b.flows_tested),
    list('Open findings (do not report again)', b.open_findings),
    list('Known limits (by design, do not report)', b.known_limits),
    b.vocabulary.length ? `\nArea names used in memory: ${b.vocabulary.join(', ')}` : '',
    b.credential_refs.length ? `\nCredentials you may type: ${b.credential_refs.join(', ')}` : '',
  );
  return parts.filter(Boolean).join('\n');
}

export function buildSystemPrompt(
  persona: Pick<Persona, 'system_prompt' | 'act_granularity'>,
  briefing: SessionBriefing,
  deadline: Date | null,
): string {
  const granularity =
    persona.act_granularity === 'fine'
      ? 'Act fine-grained: one atomic action per act() call.'
      : 'act() may take a short multi-step goal; keep goals short (a few actions).';
  return [
    persona.system_prompt.trim(),
    '',
    RULES,
    granularity,
    deadline ? `The session ends at ${deadline.toISOString()}.` : '',
    '',
    '## Briefing (snapshot at session start)',
    renderBriefing(briefing),
  ]
    .filter((x) => x !== '')
    .join('\n');
}

export function firstPrompt(briefing: SessionBriefing): string {
  if (briefing.mode === 'mission' && briefing.mission_goal) return `Start the mission: ${briefing.mission_goal}. Begin with look().`;
  return 'Begin exploring the app on screen. Start with look().';
}
