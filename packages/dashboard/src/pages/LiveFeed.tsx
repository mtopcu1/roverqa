import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { WatchHeader } from '../components/pipeline/WatchHeader.js';
import { StepDetail, StepList } from '../components/StepViewer.js';
import { Empty, OfflineToggle, PageHead } from '../components/ui.js';
import { modeLabel, splitAgents } from '../data/derive.js';
import { useAgentSessions, useM, useNow, usePipeline, useSessionSteps } from '../data/hooks.js';
import { entryOfAgent, reproChipLabel } from '../data/pipeline-view.js';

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
  const pipeline = usePipeline().data;
  const watching = entryOfAgent(pipeline, agentId);
  const agentName = (id: string) => agents.find((a) => a.id === id)?.name ?? id;
  // One chip per online or recently active agent; old offline ones collapse into "+N offline" (the selected one stays).
  const [showOffline, setShowOffline] = useState(false);
  const { shown, offline } = splitAgents(agents, now, agentId);
  const chips = showOffline ? [...shown, ...offline] : shown;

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
        {chips.map((a) => {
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
        <OfflineToggle count={offline.length} open={showOffline} onToggle={() => setShowOffline((v) => !v)} />
        {!following && (
          <button type="button" className="chip" style={{ marginLeft: 'auto' }} onClick={() => setPick(null)}>
            Follow live
          </button>
        )}
      </div>
      {watching && <WatchHeader entry={watching} agentName={agentName} />}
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
