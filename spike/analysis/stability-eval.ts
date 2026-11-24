// Scores description variants for matching: intra-screen vs inter-screen e5 cosine, and matcher clustering accuracy.
// usage: npx tsx analysis/stability-eval.ts descriptions.json [filter: temp=0|temp=0.7|all]
import { readFileSync } from 'node:fs';
import { embed, cosine, Matcher } from '../mcp/matcher.js';
const rows = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const tempFilter = process.argv[3] ?? 'all';
const norm = (v: any) => (v == null ? 'none' : String(v).toLowerCase().trim());
const variants: Record<string, (r: any) => string | null> = {
  prose: (r) => (r.prompt === 'prose' ? r.raw.replace(/\s+/g, ' ') : null),
  json_full: (r) => (r.prompt === 'json' && r.parsed ? JSON.stringify(r.parsed) : null),
  json_core: (r) => r.prompt === 'json' && r.parsed ? [`area: ${norm(r.parsed.app_area)}`, `kind: ${norm(r.parsed.screen_kind)}`, `title: ${norm(r.parsed.title)}`, `nav: ${norm(r.parsed.nav_selected)}`, `overlay: ${norm(r.parsed.overlay)}`, `regions: ${(r.parsed.regions ?? []).map(norm).join(', ')}`].join('; ') : null,
  json_id: (r) => r.prompt === 'json' && r.parsed ? [`area: ${norm(r.parsed.app_area)}`, `title: ${norm(r.parsed.title)}`, `overlay: ${norm(r.parsed.overlay)}`].join('; ') : null,
};
const res: any = {};
for (const [name, fn] of Object.entries(variants)) {
  const items: { label: string; text: string; v: number[]; file: string }[] = [];
  for (const r of rows) {
    if (tempFilter !== 'all' && `temp=${r.temp}` !== tempFilter) continue;
    const t = fn(r);
    if (t) items.push({ label: r.label, text: t, v: await embed(t), file: r.file });
  }
  const intra: number[] = [], inter: number[] = [];
  for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++) (items[i].label === items[j].label ? intra : inter).push(cosine(items[i].v, items[j].v));
  const exactDup = new Set(items.map((x) => x.label + '|' + x.text)).size;
  // Clustering at several thresholds: purity = each true screen lands in one cluster, no cluster mixes screens.
  const sweep: any[] = [];
  for (const th of [0.9, 0.92, 0.94, 0.95, 0.96, 0.97, 0.98]) {
    const m = new Matcher(th);
    const assign = items.map((x) => m.assign(x.v, x.text, x.label).screen.id);
    const labels = [...new Set(items.map((x) => x.label))];
    // same-screen agreement: share of observations assigned to the majority cluster of their label
    let agree = 0;
    for (const l of labels) {
      const ids = assign.filter((_, i) => items[i].label === l);
      const counts = ids.reduce((a: any, id) => ((a[id] = (a[id] ?? 0) + 1), a), {});
      agree += Math.max(...(Object.values(counts) as number[]));
    }
    // false merges: clusters containing >1 label
    const clusters: Record<number, Set<string>> = {};
    assign.forEach((id, i) => (clusters[id] ??= new Set()).add(items[i].label));
    const mixed = Object.values(clusters).filter((s) => s.size > 1).length;
    sweep.push({ th, clusters: m.screens.length, true_screens: labels.length, same_screen_rate: +(agree / items.length).toFixed(3), mixed_clusters: mixed });
  }
  const mn = (a: number[]) => +Math.min(...a).toFixed(4), mx = (a: number[]) => +Math.max(...a).toFixed(4), av = (a: number[]) => +(a.reduce((s, x) => s + x, 0) / a.length).toFixed(4);
  res[name] = { n: items.length, distinct_texts: exactDup, intra: { min: mn(intra), mean: av(intra) }, inter: { max: mx(inter), mean: av(inter) }, margin: +(Math.min(...intra) - Math.max(...inter)).toFixed(4), sweep };
}
console.log(JSON.stringify(res, null, 1));
