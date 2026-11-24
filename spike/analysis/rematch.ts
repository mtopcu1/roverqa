// Re-derive the screen map from a run's logged embeddings (derived layer is recomputable), for a given rule/threshold.
// usage: SPIKE_MATCH_SINGLE_LINK=0|1 npx tsx analysis/rematch.ts /root/spike-s0/run 0.985
import Database from 'better-sqlite3';
import { Matcher } from '../mcp/matcher.js';
const db = new Database(`${process.argv[2]}/steps.sqlite`, { readonly: true });
const m = new Matcher(Number(process.argv[3] ?? 0.985));
const rows = db.prepare('select id, canonical, emb from steps where emb is not null order by id').all() as any[];
const name = (c: string) => c.split('; ').filter((x) => /^(area|kind|overlay)/.test(x)).map((x) => x.split(': ')[1]).join(' / ');
let newCount = 0;
for (const r of rows) if (m.assign(JSON.parse(r.emb), r.canonical, name(r.canonical)).isNew) newCount++;
console.log(JSON.stringify({ threshold: m.threshold, single_link: process.env.SPIKE_MATCH_SINGLE_LINK === '1', observations: rows.length, screens: m.screens.length, list: m.screens.map((s) => `${s.id} [${s.visits}] ${s.name}`) }, null, 1));
