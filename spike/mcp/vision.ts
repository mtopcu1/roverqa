// Structural screen description straight from the OpenAI-compatible vision endpoint (the Midscene "insight" role).
// A direct call (not agent.aiAsk) so the spike controls prompt, temperature and output format exactly.

const BASE = process.env.MIDSCENE_MODEL_BASE_URL!;
const KEY = process.env.MIDSCENE_MODEL_API_KEY ?? 'none';
const MODEL = process.env.MIDSCENE_MODEL_NAME!;

export const PROMPTS = {
  // v1: free prose. Kept for the stability comparison.
  prose: `Describe the structure of this app screen in 3-5 sentences: which section of the app it is, the layout regions, and the main controls. Ignore the specific data shown (names, numbers, dates, message text).`,
  // v2: structured JSON, structure only, fixed vocabulary for screen_kind. The one used in the run.
  json: `You document the STRUCTURE of an app screen for a navigation map. Ignore content: names, numbers, dates, message bodies, list item text.
Return ONLY a JSON object, no prose:
{"app_area": "<section of the app in focus: the highlighted navigation item or the page title, 1-3 words>",
 "screen_kind": "<one of: list, detail, form, settings, wizard-step, dashboard, chat, dialog, empty-state, error, loading, other>",
 "title": "<main heading text, verbatim>",
 "nav_selected": "<text of the highlighted navigation item, or null>",
 "overlay": "<name of an open dialog, menu, popover or drawer, or null>",
 "regions": ["<up to 6 layout regions, top-left to bottom-right, generic names like 'left sidebar', 'header', 'main list', 'detail pane', 'footer bar'>"],
 "primary_controls": ["<up to 8 visible button or tab labels, verbatim>"],
 "anomalies": ["<visible defects only: error messages, broken layout, overlapping or cut-off text, raw placeholders like {name} or undefined/NaN, blank areas that should have content. Empty list if none>"]}`,
};

export type Description = {
  raw: string;
  parsed: any | null;
  canonical: string; // the text that gets embedded
  ms: number;
  usage: any;
};

export function canonicalize(parsed: any, raw: string): string {
  if (!parsed) return raw.replace(/\s+/g, ' ').trim();
  const norm = (v: any) => (v == null ? 'none' : String(v).toLowerCase().trim());
  // Order matters a little for e5; the identity-bearing fields go first. primary_controls are left out:
  // they vary with data and scroll (see REPORT §4).
  return [
    `area: ${norm(parsed.app_area)}`,
    `kind: ${norm(parsed.screen_kind)}`,
    `title: ${norm(parsed.title)}`,
    `nav: ${norm(parsed.nav_selected)}`,
    `overlay: ${norm(parsed.overlay)}`,
    `regions: ${(parsed.regions ?? []).map(norm).join(', ')}`,
  ].join('; ');
}

export function parseJson(text: string): any | null {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    return JSON.parse(m[0]);
  } catch {
    return null;
  }
}

export async function describe(pngBase64: string, prompt: keyof typeof PROMPTS = 'json', temperature = 0): Promise<Description> {
  const t0 = Date.now();
  // Ollama's native /api/chat honours think:false; its OpenAI-compatible endpoint still let qwen3-vl think ~1k tokens
  // per call (8-20 s). SPIKE_VISION_NATIVE=0 falls back to the OpenAI-compatible path.
  const native = process.env.SPIKE_VISION_NATIVE !== '0';
  const img = pngBase64.replace(/^data:image\/\w+;base64,/, '');
  const url = native ? `${BASE.replace(/\/v1\/?$/, '')}/api/chat` : `${BASE.replace(/\/$/, '')}/chat/completions`;
  const body = native
    ? { model: MODEL, stream: false, think: false, ...(prompt === 'json' ? { format: 'json' } : {}), options: { temperature }, messages: [{ role: 'user', content: PROMPTS[prompt], images: [img] }] }
    : {
        model: MODEL,
        temperature,
        reasoning_effort: 'none',
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${img}` } }, { type: 'text', text: PROMPTS[prompt] }] }],
      };
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(180_000),
  });
  if (!res.ok) throw new Error(`vision ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const j: any = await res.json();
  const raw: string = (native ? j.message?.content : j.choices?.[0]?.message?.content) ?? '';
  const usage = native ? { prompt_tokens: j.prompt_eval_count, completion_tokens: j.eval_count } : j.usage;
  const parsed = prompt === 'json' ? parseJson(raw) : null;
  return { raw, parsed, canonical: canonicalize(parsed, raw), ms: Date.now() - t0, usage };
}
