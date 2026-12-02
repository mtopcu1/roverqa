import type { Agent } from '@roverqa/shared';
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useStepEffects } from '../components/effects/StepEffect.js';
import { WatchHeader } from '../components/pipeline/WatchHeader.js';
import { StepDetail, StepList } from '../components/StepViewer.js';
import { chipToggle, Empty, PageHead, QueryState } from '../components/ui.js';
import { isLiveAgent, modeLabel } from '../data/derive.js';
import { type AgentContext, useAgentSessions, useM, useNow, usePipeline, useSessionSteps } from '../data/hooks.js';
import { entryOfAgent, reproChipLabel } from '../data/pipeline-view.js';

export function LiveFeed() {
  const [params, setParams] = useSearchParams();
  const now = useNow(1000);
  const { rows, agents, query: agentsQ } = useAgentSessions();
  const { live, gone, agentId, agent } = pickAgent(agents, rows, params.get('agent'));
  const ctx = rows.find((r) => r.agentId === agentId);
  const steps = useSessionSteps(ctx?.session?.id).data ?? [];
  const effects = useStepEffects(ctx?.session?.id);
  const [pick, setPick] = useState<{ stepId: string; sub: number | null } | null>(null);
  const command = useM('commandAgent');
  /** What the last Pause/Resume/Stop did, for the agent it was sent to. */
  const [outcome, setOutcome] = useState<{ agentId: string; text: string } | null>(null);
  const send = (a: Agent, cmd: AgentCommand) => {
    setOutcome(null);
    command.mutate(
      { params: { agent_id: a.id }, body: { command: cmd } },
      { onSuccess: (r) => setOutcome({ agentId: a.id, text: commandOutcome(a, cmd, r.queued) }) },
    );
  };
  const pipeline = usePipeline().data;
  const watching = entryOfAgent(pipeline, agentId);
  const agentName = (id: string) => agents.find((a) => a.id === id)?.name ?? id;

  const latest = [...steps].sort((a, b) => b.seq - a.seq)[0] ?? null;
  const selected = (pick && steps.find((s) => s.id === pick.stepId)) || latest;
  const following = !pick;

  return (
    <>
      <PageHead
        title="Live feed"
        sub="What each agent sees, thinks and does — step by step"
        actions={
          agent && (
            <>
              <button
                type="button"
                className="btn"
                disabled={command.isPending}
                onClick={() => send(agent, agent.status === 'paused' ? 'resume' : 'pause')}
              >
                {agent.status === 'paused' ? 'Resume agent' : 'Pause agent'}
              </button>
              <button type="button" className="btn" disabled={command.isPending} onClick={() => send(agent, 'stop')}>
                Stop agent
              </button>
            </>
          )
        }
      />
      {command.error ? (
        <div className="notice danger" role="alert" data-testid="agent-command-result">
          {command.error instanceof Error ? command.error.message : String(command.error)}
        </div>
      ) : outcome && outcome.agentId === agent?.id ? (
        <div className="notice info" role="status" data-testid="agent-command-result">
          {outcome.text}
        </div>
      ) : null}
      <div className="chips" style={{ marginBottom: 20 }}>
        {live.map((a) => {
          const r = rows.find((x) => x.agentId === a.id);
          const active = a.id === agentId;
          const mode = r?.job
            ? r.job.kind === 'repro'
              ? reproChipLabel(entryOfAgent(pipeline, a.id))
              : modeLabel(r.job.mode, r.job.kind)
            : null;
          const showMode = mode && (active || mode !== 'Discovery');
          return (
            <button
              type="button"
              key={a.id}
              {...chipToggle(active)}
              onClick={() => {
                setPick(null);
                setParams({ agent: a.id });
              }}
            >
              {a.name}
              {showMode ? ` · ${mode}` : ''}
            </button>
          );
        })}
        {!following && (
          <button type="button" className="chip" style={{ marginLeft: 'auto' }} onClick={() => setPick(null)}>
            Follow live
          </button>
        )}
      </div>
      {gone && <NotLive name={gone.name} sessionId={rows.find((r) => r.agentId === gone.id)?.session?.id ?? null} />}
      {watching && <WatchHeader entry={watching} agentName={agentName} />}
      <QueryState q={agentsQ} what="agents">
        {!live.length ? (
          <Empty>
            No agent is live right now. Past sessions are in <Link to="/runs">Runs</Link>.
          </Empty>
        ) : (
          <div className="feed-grid">
            <StepDetail
              step={selected}
              subIndex={selected && pick?.stepId === selected.id ? pick.sub : null}
              effect={selected ? effects.get(selected.id) : undefined}
            />
            <StepList
              steps={steps}
              effects={effects}
              selectedId={selected?.id ?? null}
              subIndex={pick?.sub ?? null}
              now={now}
              onSelect={(stepId, sub) => setPick(stepId === latest?.id && sub == null ? null : { stepId, sub })}
            />
          </div>
        )}
      </QueryState>
    </>
  );
}

/**
 * Only live agents (connected now) are on the feed; the one in the link, else the first with a session. An offline or
 * finished agent in the link is `gone`: its sessions are in the player (Runs). Pause and Stop still reach an offline
 * agent that may come back (it gets them on reconnect); a finished one never does.
 */
function pickAgent(agents: readonly Agent[], rows: readonly AgentContext[], requested: string | null) {
  const live = agents.filter(isLiveAgent);
  const gone = agents.find((a) => a.id === requested && !isLiveAgent(a));
  const withJob = live.filter((a) => rows.find((r) => r.agentId === a.id)?.session);
  const agentId = gone ? null : (requested ?? withJob[0]?.id ?? null);
  const agent = gone && !gone.finished_at ? gone : agents.find((a) => a.id === agentId);
  return { live, gone, agentId, agent };
}

/** The agent in the link isn't live: its session plays in the session player instead. */
function NotLive({ name, sessionId }: { name: string; sessionId: string | null }) {
  return (
    <div className="notice info" role="status" data-testid="agent-not-live">
      {name} isn't live any more.{' '}
      {sessionId ? (
        <Link to={`/runs?session=${sessionId}`}>Watch its session in the player</Link>
      ) : (
        <Link to="/runs">Its sessions are in Runs</Link>
      )}
    </div>
  );
}

type AgentCommand = 'pause' | 'resume' | 'stop';

/** One line on what a command did. Stop acts on the job in control; pause/resume wait for an offline agent. */
function commandOutcome(a: Pick<Agent, 'name' | 'status'>, cmd: AgentCommand, queued: boolean): string {
  if (cmd === 'stop') return queued ? `Stopping ${a.name}'s job.` : `${a.name} has no job to stop.`;
  if (a.status === 'offline') return `${a.name} is offline · it will ${cmd} when it reconnects.`;
  return `${cmd === 'pause' ? 'Pause' : 'Resume'} sent to ${a.name}.`;
}
