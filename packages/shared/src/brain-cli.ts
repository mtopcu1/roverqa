// The brain runs as `claude -p` inside the agent. The Rover agent image does not include the Claude CLI: the user adds
// it to their own agent image (docs/quickstart.md). These strings are shared so the agent's job failure and control's
// Health row say the same thing and point at the same doc section.

/** The doc section that shows how to add the Claude CLI to the agent image. */
export const CLAUDE_CLI_DOC = 'docs/quickstart.md#add-the-claude-cli-to-the-agent-image';

/** Every "Claude CLI missing" job detail starts with this; control matches it to fill the Health row. */
export const CLAUDE_CLI_MISSING_PREFIX = 'Claude CLI not found';

/** The job detail an agent reports when it cannot find the Claude CLI it was told to run. */
export function claudeCliMissingDetail(bin: string): string {
  return (
    `${CLAUDE_CLI_MISSING_PREFIX} on this agent (looked for \`${bin}\`). The Rover agent image does not include it: ` +
    `add it to your agent image (${CLAUDE_CLI_DOC}) or set ROVERQA_CLAUDE_BIN to its path, then start the run again.`
  );
}
