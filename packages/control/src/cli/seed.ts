// pnpm --filter @roverqa/control seed [--dataset taskboard] [--data-dir ./data] [--embedder e5|hash] [--password <pw>]
// Loads shared/fixtures/<dataset> into the control database (dev only) and prints an API and an agent token.
import { Control, type ControlOptions } from '../context.js';
import { loadFixtureBundle } from '../fixtures.js';
import { seedFixtures } from '../seed.js';
import { controlOptions, exitOnSetupError, parse } from './options.js';

const USAGE = 'Usage: control seed [--dataset taskboard] [--data-dir DIR] [--embedder e5|hash] [--password PW]';
let opts: ControlOptions | undefined;
try {
  const { values } = parse({ dataset: { type: 'string' }, password: { type: 'string' } });
  if (values.help) {
    console.log(USAGE);
    process.exit(0);
  }
  opts = controlOptions(values);
  const bundle = loadFixtureBundle(values.dataset ?? 'taskboard');
  const ctl = new Control(opts);
  try {
    const result = await seedFixtures(ctl, bundle);
    const password = values.password ?? process.env.ROVERQA_ADMIN_PASSWORD ?? 'roverqa-dev';
    const firstStart = ctl.auth.isFirstStart();
    if (firstStart) ctl.auth.setPassword(password);
    const api = ctl.auth.createToken('dev seed (api)', 'api').secret;
    const agent = ctl.auth.createToken('dev seed (agent)', 'agent').secret;
    console.log(
      JSON.stringify(
        {
          seeded: result,
          db: `${ctl.config.data_dir}/control.db`,
          admin_password: firstStart ? password : '(unchanged: already set)',
          api_token: api,
          agent_token: agent,
        },
        null,
        2,
      ),
    );
  } finally {
    ctl.close();
  }
} catch (e) {
  exitOnSetupError(e, USAGE, opts);
  throw e;
}
