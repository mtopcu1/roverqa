// Agent scoping: an agent token proves which agent is talking, not which data it may touch. Every id an agent sends
// (job, session, finding, claim, observation, screen, project) must belong to a job control assigned to that agent,
// so one agent (or a target app that hijacked it) cannot write steps, findings, usage or memory into another job or
// project, or read another project's memory. Project-wide checks need a job the agent holds now: once it has ended,
// the agent can no longer write to or read that project's memory (its late outbox messages get a short grace).
import type { AgentMessage as AgentMsg, RpcMethod, RpcParams } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import { all, one } from '../store/rows.js';
import { ControlError } from '../util/errors.js';

interface OwnJob {
  project_id: string;
  run_id: string | null;
  finding_id: string | null;
}

/** The id in a stored `jobs.app_instance_json`; null when the job has no instance of its own. */
function instanceId(json: string | null): string | null {
  if (!json) return null;
  const v: unknown = JSON.parse(json);
  return typeof v === 'object' && v !== null && 'id' in v && typeof v.id === 'string' ? v.id : null;
}

const refuse = (what: string) => new ControlError('not_found', `${what} is not part of this agent's jobs`);

/** Job states in which the agent holds the job (queued jobs have no agent; the others have ended). */
const LIVE = `('assigned', 'starting', 'running', 'paused', 'stopping')`;
/**
 * How long after a job ends its agent may still send project-wide durable messages (observations, usage): its outbox
 * can hold messages written during the job, sent after a reconnect. Live calls (RPCs) get no such grace.
 */
const LATE_DURABLE_MS = 15 * 60_000;

export class AgentScope {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  /** The job, if control assigned it to this agent. */
  job(agentId: string, jobId: string): OwnJob {
    const j = one<OwnJob>(this.db, 'SELECT project_id, run_id, finding_id FROM jobs WHERE id = ? AND agent_id = ?', jobId, agentId);
    if (!j) throw refuse(`job ${jobId}`);
    return j;
  }

  /**
   * The project, if this agent holds a job in it now, or (with `lateMs`) held one that ended at most that long ago.
   */
  project(agentId: string, projectId: string, lateMs = 0): void {
    const since = new Date(this.now() - lateMs).toISOString();
    const held = one(
      this.db,
      `SELECT 1 FROM jobs WHERE agent_id = ? AND project_id = ? AND (status IN ${LIVE} OR (? > 0 AND ended_at >= ?)) LIMIT 1`,
      agentId,
      projectId,
      lateMs,
      since,
    );
    if (!held) throw refuse(`project ${projectId}`);
  }

  /** Live repro progress: the job must be this agent's, and the finding the one that job reproduces. */
  reproProgress(agentId: string, p: { job_id: string; finding_id: string }): void {
    const j = this.job(agentId, p.job_id);
    if (j.finding_id !== p.finding_id) throw refuse(`finding ${p.finding_id}`);
  }

  /** The session, if it belongs to one of this agent's jobs; returns that job's id. */
  session(agentId: string, sessionId: string): string {
    const s = one<{ job_id: string }>(
      this.db,
      'SELECT s.job_id FROM sessions s JOIN jobs j ON j.id = s.job_id WHERE s.id = ? AND j.agent_id = ?',
      sessionId,
      agentId,
    );
    if (!s) throw refuse(`session ${sessionId}`);
    return s.job_id;
  }

  /** The session exists in this project (any agent's: observations may cite the project's history). */
  private sessionIn(sessionId: string, projectId: string, mayBeMissing = false): void {
    const s = one<{ project_id: string }>(
      this.db,
      'SELECT j.project_id FROM sessions s JOIN jobs j ON j.id = s.job_id WHERE s.id = ?',
      sessionId,
    );
    if (s ? s.project_id !== projectId : !mayBeMissing) throw refuse(`session ${sessionId}`);
  }

  /** An agent's own job, and the payload's project and run must be that job's. */
  private jobWith(agentId: string, jobId: string, projectId: string, runId?: string | null): OwnJob {
    const j = this.job(agentId, jobId);
    if (j.project_id !== projectId) throw refuse(`project ${projectId}`);
    if (runId !== undefined && runId !== j.run_id) throw refuse(`run ${runId}`);
    return j;
  }

  /** Same project as an existing row, when the row exists (missing rows are left to the method's own not_found). */
  private rowProject(agentId: string, table: 'observations' | 'screens' | 'findings', id: string): void {
    const r = one<{ project_id: string }>(this.db, `SELECT project_id FROM ${table} WHERE id = ?`, id);
    if (r) this.project(agentId, r.project_id);
  }

  /**
   * The app instance a job may report on: its own. A job without one of its own (it runs on the project's shared
   * instance) may name any instance that no other job holds.
   */
  private appInstance(jobId: string, instance: string): void {
    const own = one<{ app_instance_json: string | null }>(this.db, 'SELECT app_instance_json FROM jobs WHERE id = ?', jobId);
    const ownId = instanceId(own?.app_instance_json ?? null);
    if (ownId !== null) {
      if (ownId !== instance) throw refuse(`app instance ${instance}`);
      return;
    }
    const others = all<{ app_instance_json: string }>(
      this.db,
      `SELECT app_instance_json FROM jobs WHERE id != ? AND app_instance_json IS NOT NULL AND status IN ${LIVE}`,
      jobId,
    );
    if (others.some((o) => instanceId(o.app_instance_json) === instance)) throw refuse(`app instance ${instance}`);
  }

  /** Throws ControlError('not_found') when a durable message reaches outside the agent's jobs. */
  durable(agentId: string, msg: AgentMsg): void {
    switch (msg.type) {
      case 'session.started': {
        const s = msg.payload.session;
        if (s.agent_id !== agentId) throw refuse(`session ${s.id}`);
        this.job(agentId, s.job_id);
        // An id that already exists must stay with its job (no taking over someone else's session).
        if (one(this.db, 'SELECT 1 FROM sessions WHERE id = ?', s.id) && this.session(agentId, s.id) !== s.job_id) {
          throw refuse(`session ${s.id}`);
        }
        return;
      }
      case 'session.ended':
        this.session(agentId, msg.payload.session_id);
        return;
      case 'observation': {
        const o = msg.payload.observation;
        this.project(agentId, o.project_id, LATE_DURABLE_MS);
        this.sessionIn(o.session_id, o.project_id);
        return;
      }
      case 'step': {
        const st = msg.payload.step;
        this.jobWith(agentId, st.job_id, st.project_id, st.run_id);
        if (this.session(agentId, st.session_id) !== st.job_id) throw refuse(`session ${st.session_id}`);
        return;
      }
      case 'finding.suspect': {
        const s = msg.payload.suspect;
        this.jobWith(agentId, s.job_id, s.project_id);
        if (this.session(agentId, s.session_id) !== s.job_id) throw refuse(`session ${s.session_id}`);
        return;
      }
      case 'repro.result': {
        const j = this.job(agentId, msg.payload.attempt.job_id);
        if (j.finding_id !== msg.payload.finding_id) throw refuse(`finding ${msg.payload.finding_id}`);
        return;
      }
      case 'repro.analysis': {
        const j = this.job(agentId, msg.payload.job_id);
        if (j.finding_id !== msg.payload.finding_id) throw refuse(`finding ${msg.payload.finding_id}`);
        return;
      }
      case 'usage':
        for (const r of msg.payload.records) {
          if (r.agent_id !== null && r.agent_id !== agentId) throw refuse(`agent ${r.agent_id}`);
          if (r.job_id) this.jobWith(agentId, r.job_id, r.project_id);
          else this.project(agentId, r.project_id, LATE_DURABLE_MS);
          // Accounting may arrive before its session row; only a session of another project is refused.
          if (r.session_id) this.sessionIn(r.session_id, r.project_id, true);
        }
        return;
      case 'element.outcome': {
        const o = msg.payload.outcome;
        this.jobWith(agentId, o.job_id, o.project_id);
        this.sessionIn(o.session_id, o.project_id);
        return;
      }
      case 'action.fact': {
        const f = msg.payload.fact;
        this.jobWith(agentId, f.job_id, f.project_id);
        if (f.session_id) this.sessionIn(f.session_id, f.project_id);
        return;
      }
      case 'verify.attempt':
        this.job(agentId, msg.payload.attempt.job_id);
        return;
      case 'stream.record':
      case 'job.outcome':
        this.job(agentId, msg.payload.job_id);
        return;
      case 'assignment.result': {
        this.job(agentId, msg.payload.job_id);
        // The result closes the assignment it names, so that assignment must be this job's. One control never opened
        // is left to the store (it stores nothing and says so).
        const id = msg.payload.result.assignment_id;
        const a = one<{ job_id: string }>(this.db, 'SELECT job_id FROM assignments WHERE id = ?', id);
        if (a && a.job_id !== msg.payload.job_id) throw refuse(`assignment ${id}`);
        return;
      }
      case 'app.health': {
        this.job(agentId, msg.payload.job_id);
        const h = msg.payload.health;
        // A host's check comes from the host. An agent speaks for its own checks only,
        if (h.reporter !== 'agent') throw refuse(`a health check reported by ${h.reporter}`);
        // and only about the app instance its job runs on.
        this.appInstance(msg.payload.job_id, h.app_instance);
        return;
      }
      case 'route.edge_broken': {
        const e = msg.payload.edge;
        this.jobWith(agentId, e.job_id, e.project_id);
        this.sessionIn(e.session_id, e.project_id);
        return;
      }
      // job.accepted / job.rejected / job.status: Runs already ignores jobs that are not this agent's.
      // account_limits: describes the agent's own Claude account, not a job.
    }
  }

  /** Throws ControlError('not_found') when an RPC names something outside the agent's jobs. */
  rpc<M extends RpcMethod>(agentId: string, method: M, params: RpcParams<M>): void {
    // A union of { method, params } pairs, so each case below narrows params to its method's type.
    const call = { method, params } as RpcCall;
    switch (call.method) {
      case 'steer.assign':
      case 'steer.skip':
      case 'memory.vocabulary':
      case 'memory.recall':
      case 'claim.acquire':
        this.job(agentId, call.params.job_id);
        return;
      case 'claim.renew':
      case 'claim.release': {
        const c = one<{ job_id: string }>(this.db, 'SELECT job_id FROM claims WHERE id = ?', call.params.claim_id);
        if (c) this.job(agentId, c.job_id);
        return;
      }
      case 'screen.identify':
        this.project(agentId, call.params.observation.project_id);
        this.sessionIn(call.params.observation.session_id, call.params.observation.project_id);
        return;
      case 'screen.resolve_grey_zone':
        this.rowProject(agentId, 'observations', call.params.observation_id);
        return;
      case 'memory.route':
        this.rowProject(agentId, 'screens', call.params.to_screen_id);
        if (call.params.from_screen_id) this.rowProject(agentId, 'screens', call.params.from_screen_id);
        return;
      case 'finding.dedupe_hint':
        this.rowProject(agentId, 'findings', call.params.finding_id);
        return;
      // memory.find_screen: already scoped to the agent's current job. blob.missing: content-addressed, no ids.
      case 'memory.find_screen':
      case 'blob.missing':
        return;
      default:
        // A method added to the contract has to be placed here (scoped, or listed above as needing no check).
        call satisfies never;
    }
  }
}

/** One RPC call as a union of `{ method, params }` pairs, so a switch on `method` narrows `params`. */
type RpcCall = { [M in RpcMethod]: { method: M; params: RpcParams<M> } }[RpcMethod];
