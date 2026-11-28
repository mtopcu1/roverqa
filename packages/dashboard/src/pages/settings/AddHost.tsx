// "Add host" dialog: (1) type, (2) name and capacity, (3) the copy-paste command with the join token filled in,
// (4) a live connection checklist while the host enrolls.
import type { ApiResponse, HostPlatform } from '@roverqa/shared';
import { useEffect, useState } from 'react';
import { ErrorNote } from '../../components/ui.js';
import { useM, useQ } from '../../data/hooks.js';
import { connectionChecklist, hostsSummary } from '../../data/settings-view.js';
import { CopyButton } from './common.js';

type Kind = Exclude<HostPlatform, 'linux-native'>;

const TYPES: { kind: Kind; title: string; desc: string }[] = [
  { kind: 'docker', title: 'Docker host', desc: 'Supervisor starts agent containers · recommended' },
  { kind: 'windows-native', title: 'Windows', desc: 'Native install · 1 agent per machine' },
  { kind: 'manual', title: 'Manual', desc: 'Start agent containers yourself' },
];

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

export function AddHostDialog({ onClose }: { onClose: () => void }) {
  const [kind, setKind] = useState<Kind>('docker');
  const [name, setName] = useState('');
  const [max, setMax] = useState(4);
  const [enrollment, setEnrollment] = useState<ApiResponse<'createHost'> | null>(null);
  const [agentToken, setAgentToken] = useState<ApiResponse<'createToken'> | null>(null);
  const create = useM('createHost', ['listHosts']);
  const token = useM('createToken', ['listTokens']);
  const remove = useM('removeHost', ['listHosts']);
  const hosts = useQ('listHosts', {});
  const created = enrollment != null || agentToken != null;
  const host = useQ('getHost', enrollment ? { params: { host_id: enrollment.host.id } } : null, { refetchInterval: 2_000 });
  const live = host.data ?? enrollment?.host ?? null;
  const maxAgents = kind === 'windows-native' ? 1 : max;
  const validName = NAME_RE.test(name);

  const cancel = () => {
    // A host that never joined is just clutter: remove it again. Joined hosts stay.
    if (live && live.status === 'pending') remove.mutate({ params: { host_id: live.id } }, { onSuccess: onClose });
    else onClose();
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && cancel();
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  });

  const generate = () => {
    if (kind === 'manual') token.mutate({ body: { name, scope: 'agent' } }, { onSuccess: setAgentToken });
    else create.mutate({ body: { name, platform: kind, max_agents: maxAgents, agent_image: null } }, { onSuccess: setEnrollment });
  };
  const image = hostsSummary(hosts.data ?? [], 0).image ?? '<AGENT_IMAGE>';
  const command = enrollment
    ? enrollment.command
    : agentToken
      ? [
          'docker run -d --name roverqa-agent --restart unless-stopped \\',
          `  -e ROVERQA_CONTROL_URL='${window.location.origin}' \\`,
          `  -e ROVERQA_AGENT_TOKEN='${agentToken.secret}' \\`,
          `  ${image}`,
        ].join('\n')
      : null;
  const checklist = live ? connectionChecklist(live) : [];

  return (
    <div className="modal-backdrop">
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="add-host-title" data-testid="add-host">
        <header className="modal-head">
          <h2 id="add-host-title">Add host</h2>
          <button type="button" className="btn icon ghost" aria-label="Close" onClick={cancel}>
            ✕
          </button>
        </header>

        <div className="step-label">1 Type</div>
        <fieldset className="type-cards" aria-label="Host type" disabled={created}>
          {TYPES.map((t) => (
            <label key={t.kind} className={`type-card ${kind === t.kind ? 'selected' : ''}`}>
              <input type="radio" name="host-type" className="sr-only" checked={kind === t.kind} onChange={() => setKind(t.kind)} />
              <span className="type-title">{t.title}</span>
              <span className="type-desc">{t.desc}</span>
            </label>
          ))}
        </fieldset>

        <div className="step-label">2 {kind === 'manual' ? 'Name' : 'Name and capacity'}</div>
        <div className="host-fields">
          <label className="field">
            {kind === 'manual' ? 'Token name' : 'Host name'}
            <input
              className="input mono"
              value={name}
              disabled={created}
              placeholder={kind === 'manual' ? 'my-laptop-agent' : 'gpu-box-2'}
              onChange={(e) => setName(e.target.value.trim())}
            />
          </label>
          {kind !== 'manual' && (
            <label className="field">
              Max agents
              <input
                className="input"
                type="number"
                min={1}
                max={kind === 'windows-native' ? 1 : 64}
                value={maxAgents}
                disabled={created || kind === 'windows-native'}
                onChange={(e) => setMax(Math.max(1, Number(e.target.value)))}
              />
            </label>
          )}
        </div>
        {name && !validName && <div className="meta c-warn">Letters, digits, _ . - only.</div>}

        <div className="step-label row">
          3 Run this on the {kind === 'manual' ? 'machine' : 'host'}
          <span className="spacer" />
          {command && <CopyButton text={command} />}
        </div>
        {command ? (
          <>
            <pre className="code-block" data-testid="host-command">
              {command}
            </pre>
            {kind !== 'windows-native' ? (
              <div className="notice warn warn-icon">
                {kind === 'docker'
                  ? 'The supervisor gets Docker access — that is root on this machine. Use dedicated test machines only.'
                  : 'The agent drives a browser with your test accounts. Use dedicated test machines only.'}
              </div>
            ) : (
              <div className="notice warn warn-icon">
                Run in PowerShell as the user whose desktop the agent drives. Use a dedicated test machine only.
              </div>
            )}
            <div className="meta">
              {kind === 'manual'
                ? 'The agent token is shown only once. Revoke it in the setup wizard under Control & agents.'
                : 'Join token works once and expires in 60 min. The host swaps it for its own credential, revocable here.'}
            </div>
          </>
        ) : (
          <div className="row">
            <button type="button" className="btn primary" disabled={!validName || create.isPending || token.isPending} onClick={generate}>
              {kind === 'manual' ? 'Create agent token' : 'Create join token'}
            </button>
            <span className="meta">The command appears here with the token filled in.</span>
          </div>
        )}
        <ErrorNote error={create.error ?? token.error ?? remove.error} />

        <div className="step-label">4 Connection</div>
        <div className="checklist" data-testid="host-checklist" aria-live="polite">
          {kind === 'manual' ? (
            <div className="check-item todo">Agents started this way appear under the “manual” host once they connect.</div>
          ) : checklist.length ? (
            checklist.map((c) => (
              <div key={c.key} className={`check-item ${c.state}`} data-state={c.state}>
                <span className="dot" />
                {c.text}
              </div>
            ))
          ) : (
            <div className="check-item todo">Waiting for the command to run…</div>
          )}
        </div>

        <footer className="modal-foot">
          <button type="button" className="btn" onClick={cancel}>
            Cancel
          </button>
          {created && (
            <button type="button" className="btn primary" onClick={onClose}>
              Done
            </button>
          )}
        </footer>
      </div>
    </div>
  );
}
