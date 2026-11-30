// pnpm --filter @roverqa/control rebuild-map [--project prj_...] [--data-dir ./data] [--embedder e5|hash] [--no-merge] [--force]
// Deletes the derived map (screens, transitions, flows, uncertain pairs) and recomputes it from raw data. On a map built
// by an older matcher it also merges the duplicate screens the current matcher finds, as merge corrections
// (`system:identity-v3`, undoable in the map), once per project; --force repeats that, --no-merge only replays.
// Run it while control is stopped: control caches the map in memory.
import { Control, type ControlOptions } from '../context.js';
import { StartupError } from '../util/errors.js';
import { controlOptions, exitOnSetupError, parse } from './options.js';

const USAGE = 'Usage: control rebuild-map [--project ID] [--data-dir DIR] [--embedder e5|hash] [--no-merge] [--force]';
let opts: ControlOptions | undefined;
let ctl: Control | undefined;
try {
  const { values } = parse({ project: { type: 'string' }, 'no-merge': { type: 'boolean' }, force: { type: 'boolean' } });
  if (values.help) {
    console.log(USAGE);
    process.exit(0);
  }
  opts = controlOptions(values);
  ctl = new Control(opts);
  const projects = ctl.store.projects().map((p) => p.id);
  if (values.project && !projects.includes(values.project))
    throw new StartupError(`project ${values.project} not found; known: ${projects.join(', ') || 'none'}`);
  await rebuild(ctl, values.project ? [values.project] : projects, values);
} catch (e) {
  ctl?.close();
  exitOnSetupError(e, USAGE, opts);
  throw e;
}
ctl.close();

async function rebuild(ctl: Control, ids: string[], values: { 'no-merge'?: boolean; force?: boolean }): Promise<void> {
  for (const id of ids) {
    const started = Date.now();
    const n = (t: string, where = '') =>
      (ctl.db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE project_id = ?${where}`).get(id) as { n: number }).n;
    const before = { screens: n('screens'), open_pairs: n('uncertain_pairs', " AND status = 'open'") };
    const cleanup = values['no-merge'] ? [] : await ctl.map.mergeIdentityDuplicates({ projectIds: [id], force: !!values.force });
    // Without a cleanup (done before, or --no-merge) a plain replay.
    const drv = cleanup.length > 0 ? ctl.map.currentDerivation(id)! : await ctl.map.rebuild(id, 'manual');
    console.log(
      JSON.stringify({
        project_id: id,
        map_version: drv.map_version,
        before,
        screens: n('screens'),
        open_pairs: n('uncertain_pairs', " AND status = 'open'"),
        transitions: n('transitions'),
        flows: n('flows'),
        merged: cleanup[0]?.merged ?? 0,
        merged_groups: cleanup[0]?.groups ?? [],
        ms: Date.now() - started,
      }),
    );
  }
}
