// Host doctor: the supervisor's own checks plus `roverqa-agent doctor` run in a throwaway agent container.
import { type DoctorCheck, errorMessage, HOST_CONTAINER_LABELS, type HostDoctorReport, worstStatus } from '@roverqa/shared';
import { z } from 'zod';
import type { Docker } from './docker.js';
import { dockerProblem, dockerUnreachableFix } from './docker-advice.js';

export const DOCTOR_TIMEOUT_MS = 120_000;
const LOW_DISK_MB = 2048;

/**
 * Parse the table `roverqa-agent doctor` prints (header, a dash row, one row per check). Columns are fixed-width;
 * their starts come from the dash row, so this survives width changes.
 */
export function parseDoctorTable(text: string): DoctorCheck[] {
  const lines = text.split('\n');
  const dashAt = lines.findIndex((l) => /^\s+-+\s+-+\s+---\s*$/.test(l));
  if (dashAt < 0) return [];
  const starts = [...lines[dashAt]!.matchAll(/-+/g)].map((m) => m.index!);
  if (starts.length < 3) return [];
  const [checkAt, detailAt, fixAt] = starts as [number, number, number];
  const status = { OK: 'ok', WARN: 'warn', FAIL: 'fail', SKIP: 'ok' } as const;
  const out: DoctorCheck[] = [];
  for (const line of lines.slice(dashAt + 1)) {
    const icon = line.slice(0, checkAt).trim() as keyof typeof status;
    if (!(icon in status)) continue;
    const detail = line.slice(detailAt, fixAt).trim();
    out.push({
      check: line.slice(checkAt, detailAt).trim(),
      status: status[icon],
      detail: icon === 'SKIP' ? `skipped${detail ? `: ${detail}` : ''}` : detail,
      fix: line.slice(fixAt).trim() || null,
    });
  }
  return out;
}

const AgentDoctorJson = z.object({
  roverqa_doctor: z.literal(1),
  checks: z.array(
    z.object({ check: z.string().min(1), status: z.enum(['ok', 'warn', 'fail', 'skip']), detail: z.string(), fix: z.string().nullable() }),
  ),
});

/**
 * The JSON line `roverqa-agent doctor` prints with ROVERQA_DOCTOR_JSON=1. Null when there is none (an agent image older
 * than the JSON output prints only the table). A skipped check is reported as ok with a "skipped:" detail.
 */
export function parseDoctorJson(text: string): DoctorCheck[] | null {
  for (const line of text.split('\n').reverse()) {
    if (!line.trimStart().startsWith('{"roverqa_doctor"')) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const r = AgentDoctorJson.safeParse(parsed);
    if (!r.success) continue;
    return r.data.checks.map((c) =>
      c.status === 'skip'
        ? { ...c, status: 'ok' as const, detail: `skipped${c.detail ? `: ${c.detail}` : ''}` }
        : { ...c, status: c.status },
    );
  }
  return null;
}

export interface DoctorDeps {
  docker: Docker;
  /** The Docker socket the supervisor uses (ROVERQA_DOCKER_SOCKET), named in the fix when Docker is unreachable. */
  dockerSocket?: string;
  hostId: string;
  /** URL the agent container would dial. */
  agentControlUrl: string;
  /** HostConfig of job containers (Init, /dev/shm, network), so the doctor's browser check sees what a job sees. */
  hostConfig: Record<string, unknown>;
  diskFreeMb: () => number;
  now: () => Date;
  timeoutMs?: number;
  /** Make sure the image is here (pull if missing). Throws with a readable message. */
  ensureImage: (image: string) => Promise<void>;
}

export async function runHostDoctor(d: DoctorDeps, image: string | null): Promise<HostDoctorReport> {
  const checks: DoctorCheck[] = [];
  const done = () => ({ ran_at: d.now().toISOString(), status: worstStatus(checks), checks });
  try {
    checks.push({ check: 'docker', status: 'ok', detail: `Docker ${await d.docker.version()} reachable`, fix: null });
  } catch (e) {
    checks.push({
      check: 'docker',
      status: 'fail',
      detail: errorMessage(e),
      fix: dockerUnreachableFix(errorMessage(e), d.dockerSocket),
    });
    return done();
  }
  const free = d.diskFreeMb();
  checks.push(
    free < LOW_DISK_MB
      ? { check: 'disk', status: 'warn', detail: `${free} MB free`, fix: 'Free disk space: docker system prune, or a bigger disk.' }
      : { check: 'disk', status: 'ok', detail: `${free} MB free`, fix: null },
  );
  if (!image) {
    checks.push({ check: 'agent image', status: 'fail', detail: 'no agent image set', fix: 'Set the agent image in the host menu.' });
    return done();
  }
  try {
    await d.ensureImage(image);
    checks.push({ check: 'agent image', status: 'ok', detail: image, fix: null });
  } catch (e) {
    checks.push({
      check: 'agent image',
      status: 'fail',
      detail: errorMessage(e),
      fix: 'Push the image to a registry this host can pull from (docker login on the host), or docker load it.',
    });
    return done();
  }
  checks.push(...(await agentDoctor(d, image)));
  return done();
}

/** `roverqa-agent doctor` in a throwaway container of the agent image. */
async function agentDoctor(d: DoctorDeps, image: string): Promise<DoctorCheck[]> {
  let id: string | null = null;
  try {
    id = await d.docker.create(`roverqa-doctor-${d.now().getTime()}`, {
      Image: image,
      Cmd: ['doctor'],
      // The agent needs a token to load its config; doctor never connects with it. PER_JOB: the vision endpoint and
      // the Claude token come from control with each job, so the doctor skips them instead of failing the host.
      Env: [
        `ROVERQA_CONTROL_URL=${d.agentControlUrl}`,
        'ROVERQA_AGENT_TOKEN=doctor-only',
        'ROVERQA_DOCTOR_PER_JOB=1',
        // Older agent images ignore this and print the table, which parseDoctorTable still reads.
        'ROVERQA_DOCTOR_JSON=1',
      ],
      Labels: { [HOST_CONTAINER_LABELS.kind]: 'doctor', [HOST_CONTAINER_LABELS.host]: d.hostId },
      HostConfig: d.hostConfig,
    });
    await d.docker.start(id);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      // nosemgrep: eval_nodejs -- setTimeout gets an arrow function, never a string
      timer = setTimeout(
        () => reject(new Error(`agent doctor did not finish in ${(d.timeoutMs ?? DOCTOR_TIMEOUT_MS) / 1000} s`)),
        d.timeoutMs ?? DOCTOR_TIMEOUT_MS,
      );
      timer.unref();
    });
    const code = await Promise.race([d.docker.wait(id), timeout]).finally(() => clearTimeout(timer));
    const out = await d.docker.logs(id);
    const rows = parseDoctorJson(out) ?? parseDoctorTable(out);
    if (rows.length > 0) return rows.map((r) => ({ ...r, check: `agent: ${r.check}` }));
    const last = out.trim().split('\n').at(-1) ?? '';
    return [
      {
        check: 'agent doctor',
        status: code === 0 ? 'warn' : 'fail',
        detail: `exit ${code}, no check table${last ? `: ${last.slice(0, 200)}` : ''}`,
        fix: 'Check that the agent image is built FROM roverqa/agent.',
      },
    ];
  } catch (e) {
    const p = dockerProblem(e);
    return [
      {
        check: 'agent doctor',
        status: 'fail',
        detail: p.detail,
        fix: p.fix ?? `Check that Docker runs and the agent image starts: docker run --rm ${image} doctor`,
      },
    ];
  } finally {
    if (id) await d.docker.remove(id).catch(() => {});
  }
}
