// Control's outbox to an agent keeps only frames the agent has not acked; acked ones are deleted, and a frame not
// acked yet is still resent after a reconnect.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeAgent } from './fake-agent.js';
import { serverControl } from './helpers/control.js';

let srv: Awaited<ReturnType<typeof serverControl>>;
beforeEach(async () => {
  srv = await serverControl({ log: () => {} });
});
afterEach(async () => {
  await srv.cleanup();
});

const rows = (agentId: string) =>
  (srv.control.db.prepare('SELECT seq FROM agent_outbox WHERE agent_id = ? ORDER BY seq').all(agentId) as { seq: number }[]).map(
    (r) => r.seq,
  );

describe('agent outbox', () => {
  it('deletes acked frames and resends the rest after a reconnect', async () => {
    const agent = new FakeAgent({ url: srv.url, token: srv.agentToken, manualAck: true });
    await agent.connect();
    const id = agent.agentId!;
    srv.control.hub.sendDurable(id, 'agent.command', { command: 'pause', version: null });
    srv.control.hub.sendDurable(id, 'agent.command', { command: 'resume', version: null });
    await agent.waitFor((m) => m.type === 'agent.command' && m.seq === 2, { includePast: true });
    agent.sendRaw('ack', { up_to_seq: 1 });
    await new Promise((r) => setTimeout(r, 50));
    expect(rows(id)).toEqual([2]);

    await agent.kill();
    agent.lastControlSeq = 1;
    const resent = agent.waitFor((m) => m.type === 'agent.command' && m.seq === 2);
    await agent.connect();
    await resent;
    agent.ack();
    await new Promise((r) => setTimeout(r, 50));
    expect(rows(id)).toEqual([]);
  });
});
