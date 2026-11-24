// Description stability: describe each labelled screenshot N times per prompt (and temperature), save raw + parsed.
// usage: npx tsx analysis/stability.ts manifest.json out.json [reps=5] [temps=0,0.7]
// manifest: [{ "label": "inbox", "file": "/abs/shot.png", "route": "sidebar" }, ...]  (same label = same screen, ground truth)
import { readFileSync, writeFileSync } from 'node:fs';
import { describe } from '../mcp/vision.js';
const [manifestPath, outPath, repsArg, tempsArg] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const reps = Number(repsArg ?? 5);
const temps = (tempsArg ?? '0,0.7').split(',').map(Number);
const out: any[] = [];
for (const m of manifest) {
  const b64 = readFileSync(m.file).toString('base64');
  for (const prompt of ['json', 'prose'] as const)
    for (const temp of temps)
      for (let r = 0; r < reps; r++) {
        const d = await describe(b64, prompt, temp);
        out.push({ ...m, prompt, temp, rep: r, raw: d.raw, parsed: d.parsed, ms: d.ms });
        console.error(m.label, m.route ?? '', prompt, temp, r, d.ms, 'ms');
      }
  writeFileSync(outPath, JSON.stringify(out, null, 1));
}
