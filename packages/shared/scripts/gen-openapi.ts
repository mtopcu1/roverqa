// Writes openapi.json (control API) and engine-openapi.json (engine API) from the zod route tables. Run: pnpm --filter @roverqa/shared gen:openapi
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
// The package entry, as the openapi test reads it: every named schema is registered, routed or not.
import { buildEngineOpenApi, buildOpenApi } from '../src/index.js';

for (const [file, build] of [
  ['openapi.json', buildOpenApi],
  ['engine-openapi.json', buildEngineOpenApi],
] as const) {
  const out = fileURLToPath(new URL(`../${file}`, import.meta.url));
  writeFileSync(out, `${JSON.stringify(build(), null, 2)}\n`);
  console.log(`wrote ${out}`);
}
