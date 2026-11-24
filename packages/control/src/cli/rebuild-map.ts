// pnpm --filter @roverqa/control rebuild-map [--project prj_...] [--data-dir ./data] [--embedder e5|hash]
// Deletes the derived map (screens, transitions, flows, uncertain pairs) and recomputes it from raw data.
import { Control } from '../context.js';
import { controlOptions, parse } from './options.js';

const { values } = parse({ project: { type: 'string' } });
if (values.help) {
  console.log('Usage: control rebuild-map [--project ID] [--data-dir DIR] [--embedder e5|hash]');
  process.exit(0);
}
const ctl = new Control(controlOptions(values));
try {
  const ids = values.project ? [values.project] : ctl.store.projects().map((p) => p.id);
  for (const id of ids) {
    const started = Date.now();
    const drv = await ctl.map.rebuild(id, 'manual');
    const n = (t: string) => (ctl.db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE project_id = ?`).get(id) as { n: number }).n;
    console.log(
      JSON.stringify({
        project_id: id,
        map_version: drv.map_version,
        screens: n('screens'),
        transitions: n('transitions'),
        flows: n('flows'),
        uncertain_pairs: n('uncertain_pairs'),
        ms: Date.now() - started,
      }),
    );
  }
} finally {
  ctl.close();
}
