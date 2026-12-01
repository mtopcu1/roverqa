// Settings › Agents & hosts: summary cards, the hosts table with a row menu, and the Add host dialog.

import type { Host } from '@roverqa/shared';
import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router';
import { Badge, Empty, ErrorNote, Loading, Table } from '../../components/ui.js';
import { fmtSpan } from '../../data/format.js';
import { useAgentSessions, useM, useNow, useProjectId, useQ } from '../../data/hooks.js';
import {
  hostAgents,
  hostBadge,
  hostDot,
  hostLoad,
  hostSlotRows,
  hostsSummary,
  hostUpdateLine,
  lastSeen,
  platformLabel,
  shortImage,
} from '../../data/settings-view.js';
import { AddHostDialog } from './AddHost.js';
import { CopyButton, Dot, FieldScope, NumField, SaveRow, Section, SettingsPage, useDraft } from './common.js';

export function HostsSection() {
  const [adding, setAdding] = useState(false);
  return (
    <SettingsPage
      section="hosts"
      sub="Machines that run agents. Each host connects out to control — nothing needs to reach in."
      actions={
        <button type="button" className="btn primary" onClick={() => setAdding(true)}>
          + Add host
        </button>
      }
    >
      <HostsSummary />
      <HostsTable />
      <ReserveSlots />
      <RunningJobs />
      {adding && <AddHostDialog onClose={() => setAdding(false)} />}
    </SettingsPage>
  );
}

/**
 * How verification shares the agents (project settings): free slots discovery and missions leave alone, how many
 * verification jobs start in a row before a waiting discovery job, and how many engine leads per run and screen are
 * verified. docs/agent-hosts.md#reserved-slots
 */
function ReserveSlots() {
  const projectId = useProjectId();
  const project = useQ('getProject', projectId ? { params: { project_id: projectId } } : null);
  const update = useM('updateProject');
  const p = project.data;
  const [v, setV, dirty] = useDraft(
    p && {
      reserve_verification_slots: p.reserve_verification_slots,
      verification_burst: p.verification_burst,
      engine_lead_suspects_per_screen: p.engine_lead_suspects_per_screen,
    },
  );
  if (!p || v === undefined) return null;
  const clamp = (n: number | null | undefined, max: number) => Math.max(0, Math.min(max, n ?? 0));
  return (
    <Section title="Slots kept for verification" testId="reserve-form">
      <FieldScope error={update.error}>
        <div className="form-grid">
          <NumField
            label="Free slots discovery and missions leave alone"
            path="reserve_verification_slots"
            name="Slots kept for verification"
            value={v.reserve_verification_slots}
            min={0}
            max={16}
            onChange={(n) => setV({ ...v, reserve_verification_slots: clamp(n, 16) })}
            hint="Replays and cause analysis take them first. 0 = off; no reserve below 2 slots in total. Also in Launch › More options."
          />
          <NumField
            label="Verification jobs in a row before waiting discovery"
            path="verification_burst"
            name="Verification jobs in a row"
            value={v.verification_burst}
            min={0}
            max={100}
            onChange={(n) => setV({ ...v, verification_burst: clamp(n, 100) })}
            hint="After that many, a waiting discovery or mission job takes the next free slot, kept or not. 0 = verification always first."
          />
          <NumField
            label="Engine leads verified per run and screen"
            path="engine_lead_suspects_per_screen"
            name="Engine leads per run and screen"
            value={v.engine_lead_suspects_per_screen}
            min={0}
            max={1000}
            onChange={(n) => setV({ ...v, engine_lead_suspects_per_screen: clamp(n, 1000) })}
            hint="Leads past it are kept, not verified. A warning you file is always verified."
          />
        </div>
        <SaveRow
          dirty={dirty}
          pending={update.isPending}
          saved={update.isSuccess}
          error={update.error}
          onSave={() => update.mutate({ params: { project_id: p.id }, body: v })}
        />
      </FieldScope>
    </Section>
  );
}

/** Busy agents, their job and the app instance the job holds (docs/app-modes.md#one-app-per-agent). */
function RunningJobs() {
  const { rows, agents } = useAgentSessions();
  const busy = rows.filter((r) => r.job);
  if (!busy.length) return null;
  return (
    <section className="card" data-testid="running-jobs">
      <Table>
        <thead>
          <tr>
            <th>Agent</th>
            <th>Job</th>
            <th>App instance</th>
            <th>Session</th>
          </tr>
        </thead>
        <tbody>
          {busy.map(({ agentId, job, session }) => (
            <tr key={agentId}>
              <td>{agents.find((a) => a.id === agentId)?.name ?? agentId}</td>
              <td className="mono">
                {job?.kind} {job?.id}
              </td>
              <td className="mono" title={job?.app_instance?.url}>
                {job?.app_instance ? job.app_instance.id : <span className="muted">own app</span>}
              </td>
              <td className="secondary">{session ? `#${session.index}${session.started_fresh ? ' · fresh app' : ''}` : '—'}</td>
            </tr>
          ))}
        </tbody>
      </Table>
    </section>
  );
}

function HostsSummary() {
  const hosts = useQ('listHosts', {}, { refetchInterval: 30_000 });
  const now = useNow(10_000);
  const s = hostsSummary(hosts.data ?? [], now);
  return (
    <div className="summary-cards" data-testid="hosts-summary">
      <SummaryCard label="Hosts" value={String(s.hosts)} />
      <SummaryCard label="Agent slots" value={`${s.slotsUsed} / ${s.slotsMax} in use`} tone="accent" />
      <SummaryCard label="Agent image" value={s.image ? shortImage(s.image) : '—'} title={s.image ?? undefined} />
      <SummaryCard
        label="Pending join tokens"
        value={
          s.pending ? `${s.pending}${s.pendingExpiresIn != null ? ` · expires in ${fmtSpan(s.pendingExpiresIn)}` : ' · expired'}` : '0'
        }
        tone={s.pending ? 'warn' : undefined}
      />
    </div>
  );
}

function SummaryCard({ label, value, tone, title }: { label: string; value: string; tone?: 'accent' | 'warn'; title?: string }) {
  return (
    <div className="card summary-card" title={title}>
      <div className="meta">{label}</div>
      <div className={`summary-value ellipsis ${tone ? `c-${tone}` : ''}`}>{value}</div>
    </div>
  );
}

// Kept current by host.updated on the live feed (containers start and go); the poll is only a fallback.
function HostsTable() {
  const hosts = useQ('listHosts', {}, { refetchInterval: 30_000 });
  const now = useNow(1000);
  const list = hosts.data ?? [];
  return (
    <section className="card hosts-card" data-testid="hosts-table">
      {!hosts.data && (hosts.error ? <ErrorNote error={hosts.error} /> : <Loading what="Loading hosts" />)}
      {hosts.data && !list.length && <Empty>No hosts yet. Add one to run agents.</Empty>}
      {list.length > 0 && (
        <Table className="hosts">
          <thead>
            <tr>
              <th>Host</th>
              <th>Type</th>
              <th>Agents</th>
              <th>Resources</th>
              <th>Version</th>
              <th>Last seen</th>
              <th>Status</th>
              <th>
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {list.map((h) => (
              <HostRows key={h.id} h={h} now={now} />
            ))}
          </tbody>
        </Table>
      )}
      <div className="meta hosts-legend">
        Row menu: Set max agents · Run doctor · Update · Drain (finish jobs, accept no new ones) · Revoke & remove
      </div>
    </section>
  );
}

function HostRows({ h, now }: { h: Host; now: number }) {
  const load = hostLoad(h);
  const badge = hostBadge(h);
  const problem = h.problem && h.status !== 'pending' ? h.problem : null;
  const upd = hostUpdateLine(h);
  return (
    <>
      <tr className={problem ? 'has-fix' : ''} data-testid="host-row">
        <td>
          <span className="row host-name">
            <Dot tone={hostDot(h)} />
            <span className="mono">{h.name}</span>
          </span>
        </td>
        <td className="secondary">{platformLabel(h.platform)}</td>
        <td>{hostAgents(h)}</td>
        <td>
          {load ? (
            <div className="load" title={`${h.resources?.cpu_count} CPU · ${Math.round((h.resources?.mem_total_mb ?? 0) / 1024)} GB RAM`}>
              <div className="load-bar">
                <span className={`load-fill ${load.tone}`} style={{ width: `${load.bar}%` }} />
              </div>
              <span className="meta">{load.text}</span>
            </div>
          ) : (
            <span className="muted">—</span>
          )}
        </td>
        <td className="secondary">
          {h.version ?? '—'}
          {upd && (
            <div className={`meta update-line ${upd.tone}`} data-testid="host-update" title={upd.text}>
              {upd.text}
            </div>
          )}
        </td>
        <td className="secondary">{lastSeen(h.last_seen_at, now)}</td>
        <td>
          <Badge tone={badge.tone}>{badge.label}</Badge>
        </td>
        <td className="menu-cell">
          <HostMenu h={h} />
        </td>
      </tr>
      {h.status !== 'pending' && h.status !== 'revoked' && h.platform !== 'manual' && <HostSlots h={h} now={now} />}
      {problem && (
        <tr className="fix-row" data-testid="host-fix">
          <td colSpan={8}>
            <span className="fix warn inline">
              <span>
                {problem.message}
                {problem.fix ? ` — Fix: ${problem.fix}` : ''}
              </span>
              {problem.fix && <CopyButton text={problem.fix} className="btn xs" />}
            </span>
          </td>
        </tr>
      )}
    </>
  );
}

/** The host's containers and the job each one runs. They appear and go away live. */
function HostSlots({ h, now }: { h: Host; now: number }) {
  const rows = hostSlotRows(h, now);
  return (
    <tr className="slots-row" data-testid="host-slots">
      <td colSpan={8}>
        {rows.length === 0 ? (
          <span className="meta">No containers: {h.max_agents === 0 ? 'max agents is 0' : 'waiting for queued jobs'}</span>
        ) : (
          <ul className="host-slots" aria-label={`Containers on ${h.name}`}>
            {rows.map((r) => (
              <li key={r.key} className="host-slot" data-testid="host-slot">
                <Dot tone={r.tone} />
                <span className="slot-state secondary">{r.state}</span>
                <span className="slot-kind meta">{r.kind}</span>
                <span className="slot-label ellipsis" title={r.label}>
                  {r.href ? (
                    <Link className="slot-link" to={r.href}>
                      {r.label}
                    </Link>
                  ) : (
                    r.label
                  )}
                </span>
                <span className="mono meta" title="Container">
                  {r.container}
                </span>
                <span className="meta slot-age">{fmtSpan(r.age)}</span>
              </li>
            ))}
          </ul>
        )}
      </td>
    </tr>
  );
}

type MenuMode = 'menu' | 'max' | 'remove' | null;

function HostMenu({ h }: { h: Host }) {
  const [mode, setMode] = useState<MenuMode>(null);
  const ref = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const ids = useId();
  const update = useM('updateHost');
  const doctor = useM('runHostDoctor');
  const software = useM('updateHostSoftware');
  const revoke = useM('revokeHost');
  const remove = useM('removeHost');
  const connected = h.status === 'online' || h.status === 'degraded';
  const params = { host_id: h.id };
  // Closing from inside (Escape, Cancel, a finished action) puts focus back on the button; the open item may be gone.
  const close = () => {
    setMode(null);
    trigger.current?.focus();
  };
  // A choice that swaps the popup for a form moves focus into it: the number field, or Cancel before a removal.
  useEffect(() => {
    if (mode === 'max' || mode === 'remove') ref.current?.querySelector<HTMLElement>('[data-autofocus]')?.focus();
  }, [mode]);
  useEffect(() => {
    if (!mode) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setMode(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setMode(null);
      trigger.current?.focus();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [mode]);
  const err = update.error ?? doctor.error ?? software.error ?? revoke.error ?? remove.error;
  const revokeAndRemove = async () => {
    try {
      if (h.status !== 'revoked') await revoke.mutateAsync({ params });
      await remove.mutateAsync({ params });
      close();
    } catch {
      // shown below the menu via the mutation error
    }
  };
  if (h.platform === 'manual') return null;
  return (
    <div className="menu-wrap" ref={ref}>
      {/* A disclosure of plain buttons (Tab moves through them), not an ARIA menu: no arrow-key contract to keep. */}
      <button
        ref={trigger}
        type="button"
        className="btn sm icon"
        aria-label={`Actions for ${h.name}`}
        aria-expanded={mode !== null}
        aria-controls={mode ? `${ids}-popup` : undefined}
        onClick={() => setMode(mode ? null : 'menu')}
      >
        ⋯
      </button>
      {mode === 'menu' && (
        <div className="menu" id={`${ids}-popup`}>
          <button type="button" onClick={() => setMode('max')}>
            Set max agents
          </button>
          {/* Doctor and update run on the host: only offered while it is connected. */}
          {connected && (
            <>
              <button type="button" onClick={() => doctor.mutate({ params }, { onSuccess: close })}>
                Run doctor
              </button>
              <button type="button" onClick={() => software.mutate({ params, body: { version: null } }, { onSuccess: close })}>
                Update
              </button>
            </>
          )}
          {h.status !== 'revoked' && (
            <button type="button" onClick={() => update.mutate({ params, body: { draining: !h.draining } }, { onSuccess: close })}>
              {h.draining ? 'Stop draining' : 'Drain'}
            </button>
          )}
          <button type="button" className="danger" onClick={() => setMode('remove')}>
            Revoke & remove
          </button>
        </div>
      )}
      {mode === 'max' && (
        <MaxAgentsForm
          h={h}
          id={`${ids}-popup`}
          pending={update.isPending}
          onSet={(max_agents) => update.mutate({ params, body: { max_agents } }, { onSuccess: close })}
          onCancel={close}
        />
      )}
      {mode === 'remove' && (
        <RemoveConfirm
          h={h}
          id={`${ids}-popup`}
          pending={revoke.isPending || remove.isPending}
          onRemove={revokeAndRemove}
          onCancel={close}
        />
      )}
      {mode && <ErrorNote error={err} className="menu-error" />}
    </div>
  );
}

/** Max agents for one host; the number field gets focus when it opens (`data-autofocus`). */
function MaxAgentsForm(p: { h: Host; id: string; pending: boolean; onSet: (max: number) => void; onCancel: () => void }) {
  const [max, setMax] = useState(p.h.max_agents);
  return (
    <form
      className="menu menu-form"
      id={p.id}
      onSubmit={(e) => {
        e.preventDefault();
        p.onSet(max);
      }}
    >
      <label className="field">
        Max agents on {p.h.name}
        <input
          className="input"
          type="number"
          data-autofocus
          min={0}
          max={p.h.platform === 'windows-native' ? 1 : 64}
          value={max}
          onChange={(e) => setMax(Number(e.target.value))}
        />
      </label>
      <span className="meta">0 = take no jobs. Running agents finish first.</span>
      <div className="row">
        <button type="submit" className="btn sm primary" disabled={p.pending}>
          Set
        </button>
        <button type="button" className="btn sm" onClick={p.onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/** Confirms revoke & remove; Cancel has focus first so Enter never removes a host by accident. */
function RemoveConfirm(p: { h: Host; id: string; pending: boolean; onRemove: () => void; onCancel: () => void }) {
  return (
    <div className="menu menu-form" id={p.id} role="alertdialog" aria-label={`Remove ${p.h.name}`} aria-describedby={`${p.id}-text`}>
      <span id={`${p.id}-text`}>
        Revoke <b className="mono">{p.h.name}</b> and remove it? Its running jobs fail and it can never connect again.
      </span>
      <div className="row">
        <button type="button" className="btn sm danger" disabled={p.pending} onClick={p.onRemove}>
          Revoke & remove
        </button>
        <button type="button" className="btn sm" onClick={p.onCancel} data-autofocus>
          Cancel
        </button>
      </div>
    </div>
  );
}
