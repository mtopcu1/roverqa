import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { StepDetail, StepList } from '../components/StepViewer.js';
import { Empty, PageHead } from '../components/ui.js';
import { modeLabel } from '../data/derive.js';
import { useAgentSessions, useM, useNow, useSessionSteps } from '../data/hooks.js';

export function LiveFeed() {
  const [params, setParams] = useSearchParams();
  const now = useNow(1000);
  const { rows, agents } = useAgentSessions();
  const withJob = agents.filter((a) => rows.find((r) => r.agentId === a.id)?.session);
  const agentId = params.get('agent') ?? withJob[0]?.id ?? null;
  const ctx = rows.find((r) => r.agentId === agentId);
  const agent = agents.find((a) => a.id === agentId);
  const steps = useSessionSteps(ctx?.session?.id).data ?? [];
  const [pick, setPick] = useState<{ stepId: string; sub: number | null } | null>(null);
  const command = useM('commandAgent', ['listAgents']);

  const latest = [...steps].sort((a, b) => b.seq - a.seq)[0] ?? null;
  const selected = (pick && steps.find((s) => s.id === pick.stepId)) || latest;
  const following = !pick;

  return (
    <>
      <PageHead
        title="Live feed"
        sub="What each agent sees, thinks and does — step by step"
        actions={
          <>
            <button
              type="button"
              className="btn"
              disabled={!agent || command.isPending}
              onClick={() =>
                agent &&
                command.mutate({ params: { agent_id: agent.id }, body: { command: agent.status === 'paused' ? 'resume' : 'pause' } })
              }
            >
              {agent?.status === 'paused' ? 'Resume agent' : 'Pause agent'}
            </button>
            <button
              type="button"
              className="btn"
              disabled={!agent || command.isPending}
              onClick={() => agent && command.mutate({ params: { agent_id: agent.id }, body: { command: 'stop' } })}
            >
              Stop agent
            </button>
          </>
        }
      />
      <div className="chips" style={{ marginBottom: 20 }}>
        {agents.map((a) => {
          const r = rows.find((x) => x.agentId === a.id);
          const active = a.id === agentId;
          const mode = r?.job ? modeLabel(r.job.mode, r.job.kind) : null;
          const showMode = mode && (active || mode !== 'Discovery');
          return (
            <button
              type="button"
              key={a.id}
              className={`chip ${active ? 'active' : ''}`}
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
      {!agents.length ? (
        <Empty>No agents connected.</Empty>
      ) : (
        <div className="feed-grid">
          <StepDetail step={selected} subIndex={selected && pick?.stepId === selected.id ? pick.sub : null} />
          <StepList
            steps={steps}
            selectedId={selected?.id ?? null}
            subIndex={pick?.sub ?? null}
            now={now}
            onSelect={(stepId, sub) => setPick(stepId === latest?.id && sub == null ? null : { stepId, sub })}
          />
        </div>
      )}
    </>
  );
}
