// Mock OpenAI-compatible vision endpoint for the e2e test. No model, no network: it answers from e2e/scenario.json.
// - Describe calls get the canned description of the CURRENT screen.
// - Midscene planning calls get the scripted actions of the act whose `match` appears in the instruction, one per
//   call, then <complete>; the current screen then becomes the act's `to`.
// - Grey-zone picks choose the candidate with the current screen's title; Rover's deep-locate keeps the first pass,
//   Midscene's (a retried act) finds the scripted target again.
// - The current screen is kept per client (each agent container has its own address and its own app), so several
//   agents can run the script at once. POST /__reset sends every client back to the start screen.
// - Locate calls on the full screenshot (a replay's located step) get the scripted bbox; on a crop (Midscene's
//   deep-locate) the bbox mapped into that crop.
// - Test-only programming (POST /__program, cleared by /__reset), for the verdict tests:
//     {"symptoms": {"<question>": ["yes", "no", ...]}}  answers to the yes/no symptom question that contains
//       <question>, one per call, the last one repeated; questions not programmed are answered "yes".
//     {"broken": ["<target prompt>", ...]}  these targets can't be found or planned any more (a path that breaks).
//     {"break_after": {"<target prompt>": N}}  the same, once N acts with that target have started since programming
//       (discovery walks the path N times, every later replay finds it broken).
// Run: node e2e/mock-vision/server.mjs [port]   (SCENARIO=<file> to use another scenario)
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';

const scenario = JSON.parse(readFileSync(process.env.SCENARIO ?? new URL('../scenario.json', import.meta.url), 'utf8'));
const port = Number(process.argv[2] ?? process.env.PORT ?? 8000);
const MODEL = 'mock-vl-instruct';

/** Per client: the current screen, and the act in progress (which act and how many of its actions were handed out). */
const clients = new Map();
const state = (client) => {
  let s = clients.get(client);
  if (!s) {
    s = { current: scenario.start_screen, active: null };
    clients.set(client, s);
  }
  return s;
};
const stats = { calls: 0, describe: 0, plan: 0, grey_zone: 0, locate: 0, symptom: 0, other: 0, max_images: 0 };
/** Programmed by the test (POST /__program): symptom answers per question, targets that can't be found. */
let program = { symptoms: {}, broken: new Set(), breakAfter: new Map() };
/** Symptom answers given per programmed question, in order (GET /__stats). */
let asked = {};
const isBroken = (targetPrompt) => {
  const t = targetPrompt.toLowerCase();
  const b = program.breakAfter.get(t);
  return program.broken.has(t) || (b !== undefined && b.started >= b.after);
};

function countImages(v) {
  if (Array.isArray(v)) return v.reduce((n, x) => n + countImages(x), 0);
  if (v && typeof v === 'object') return v.type === 'image_url' ? 1 : Object.values(v).reduce((n, x) => n + countImages(x), 0);
  return 0;
}

function texts(messages) {
  return messages.flatMap((m) =>
    typeof m.content === 'string' ? [m.content] : (m.content ?? []).filter((c) => c.type === 'text').map((c) => c.text),
  );
}

const describeCurrent = (st) => JSON.stringify(scenario.screens[st.current]);

function greyZone(st, prompt) {
  const title = String(scenario.screens[st.current].title ?? '').toLowerCase();
  const lines = prompt.split('\n').filter((l) => /^\d+\. /.test(l));
  const hit = lines.find((l) => !l.startsWith('0.') && l.toLowerCase().includes(`title: ${title}`));
  return JSON.stringify({ choice: hit ? Number(hit.split('.')[0]) : 0 });
}

function plan(st, userText) {
  const lower = userText.toLowerCase();
  const act = scenario.acts.find((a) => lower.includes(a.match));
  if (!act) return '<planning>Nothing scripted for this instruction.</planning>\n<complete success="false">not scripted</complete>';
  const starting = !st.active || st.active.id !== act.id;
  if (starting && act.actions.some((a) => isBroken(a.target.prompt))) {
    st.active = null;
    return `<planning>The target is gone.</planning>\n<complete success="false">${act.id} broken by the test</complete>`;
  }
  if (starting) {
    st.active = { id: act.id, next: 0 };
    for (const a of act.actions) {
      const b = program.breakAfter.get(a.target.prompt.toLowerCase());
      if (b) b.started++;
    }
  }
  const a = act.actions[st.active.next];
  if (!a) {
    st.active = null;
    return `<planning>Done.</planning>\n<complete success="true">${act.id} done</complete>`;
  }
  st.active.next++;
  if (st.active.next === act.actions.length) st.current = act.to;
  const param = { locate: { prompt: a.target.prompt, bbox_2d: a.target.bbox } };
  if (a.type === 'Input') param.value = a.value;
  return `<planning>Step ${st.active.next} of ${act.id}.</planning>\n<log>${a.type} ${a.target.prompt}</log>\n<action-type>${a.type}</action-type>\n<action-param-json>\n${JSON.stringify(param)}\n</action-param-json>`;
}

/** Width and height of the first image in a request (PNG or JPEG header), or null. */
function imageSize(messages) {
  const m = JSON.stringify(messages).match(/data:image\/(png|jpeg|jpg);base64,([A-Za-z0-9+/=]+)/);
  if (!m) return null;
  const b = Buffer.from(m[2], 'base64');
  if (m[1] === 'png') return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  for (let i = 2; i + 9 < b.length; ) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1];
    if (marker >= 0xc0 && marker <= 0xc3) return { width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
    i += 2 + b.readUInt16BE(i + 2);
  }
  return null;
}

/** Size of the last full screenshot (planning calls). */
let screen = { width: 1280, height: 720 };
function rememberScreen(messages) {
  screen = imageSize(messages) ?? screen;
}

/** Midscene's search area around a first-pass rect (core 1.18 grounding/search-area: +100 px, at least 160000 px²). */
function searchArea(r) {
  const left0 = Math.max(r.left - 100, 0);
  const top0 = Math.max(r.top - 100, 0);
  const e = {
    left: left0,
    top: top0,
    width: Math.min(r.left - left0 + r.width + 100, screen.width - left0),
    height: Math.min(r.top - top0 + r.height + 100, screen.height - top0),
  };
  if (e.width * e.height >= 160_000) return e;
  const f = Math.sqrt(160_000 / (e.width * e.height));
  const w = Math.round(e.width * f);
  const h = Math.round(e.height * f);
  const left = Math.max(Math.round(e.left + e.width / 2 - w / 2), 0);
  const top = Math.max(Math.round(e.top + e.height / 2 - h / 2), 0);
  return { left, top, width: Math.min(w, screen.width - left), height: Math.min(h, screen.height - top) };
}

/**
 * Midscene's own deep-locate (an act retried with deepLocate): it crops the search area around the planned target and
 * asks for the element inside that crop. The answer is the scripted bbox (0-1000 of the screen) mapped into the crop,
 * so the retry clicks the same element as the first try.
 */
function midsceneLocate(prompt, messages) {
  const key = /## Output Format:\s*```json\s*\{\s*"(\w+)"/.exec(prompt)?.[1] ?? 'bbox';
  const wanted = /(?:Find|Tap): (.+)/.exec(prompt)?.[1]?.trim().toLowerCase() ?? '';
  const hit = scenario.acts.flatMap((a) => a.actions).find((a) => a.target && wanted.includes(a.target.prompt.toLowerCase()));
  if (!hit) return JSON.stringify({ [key]: [], error: `not scripted: ${wanted}` });
  if (isBroken(hit.target.prompt)) return JSON.stringify({ [key]: [], error: `broken by the test: ${wanted}` });
  const [x1, y1, x2, y2] = hit.target.bbox;
  // The whole screenshot (a replay locating a step's target): the scripted box as it is.
  const size = imageSize(messages);
  if (size && size.width === screen.width && size.height === screen.height) return JSON.stringify({ [key]: hit.target.bbox });
  const px = { left: (x1 * screen.width) / 1000, top: (y1 * screen.height) / 1000 };
  const r = { ...px, width: ((x2 - x1) * screen.width) / 1000, height: ((y2 - y1) * screen.height) / 1000 };
  const s = searchArea({ left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) });
  const nx = (v) => Math.round(((v - s.left) / s.width) * 1000);
  const ny = (v) => Math.round(((v - s.top) / s.height) * 1000);
  return JSON.stringify({ [key]: [nx(r.left), ny(r.top), nx(r.left + r.width), ny(r.top + r.height)] });
}

function answer(st, body) {
  const all = texts(body.messages ?? []);
  const prompt = all.join('\n');
  stats.calls++;
  stats.max_images = Math.max(stats.max_images, countImages(body.messages));
  if (prompt.includes('STRUCTURE of an app screen')) {
    stats.describe++;
    st.active = null;
    return describeCurrent(st);
  }
  if (prompt.includes('Which known screen')) {
    stats.grey_zone++;
    return greyZone(st, prompt);
  }
  if (prompt.includes('Find this UI element in the image')) {
    stats.locate++;
    return '{"bbox_2d": null}';
  }
  if (prompt.includes('helps identify UI elements')) {
    stats.locate++;
    return midsceneLocate(prompt, body.messages ?? []);
  }
  if (prompt.includes('Answer a yes/no question')) {
    stats.symptom++;
    const q = Object.keys(program.symptoms).find((k) => prompt.includes(k));
    if (!q) return '{"answer": "yes", "explanation": "Scripted answer."}';
    const list = program.symptoms[q];
    asked[q] = asked[q] ?? [];
    const n = asked[q].length;
    const a = list[Math.min(n, list.length - 1)];
    asked[q].push(a);
    return JSON.stringify({ answer: a, explanation: `Programmed answer ${n + 1} for this question.` });
  }
  if (prompt.includes('action-type') || prompt.includes('<complete')) {
    stats.plan++;
    rememberScreen(body.messages ?? []);
    // The instruction is in the user messages; the system prompt holds Midscene's own examples.
    const user = (body.messages ?? []).filter((m) => m.role === 'user');
    return plan(st, texts(user).join('\n'));
  }
  stats.other++;
  console.log(`unrecognised request: ${prompt.slice(0, 300).replace(/\s+/g, ' ')}`);
  return 'OK';
}

createServer(async (req, res) => {
  if (req.method === 'GET' && (req.url === '/v1/models' || req.url === '/health')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ id: MODEL, object: 'model', max_model_len: 32768 }] }));
    return;
  }
  if (req.method === 'GET' && req.url === '/__stats') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ...stats, asked, clients: Object.fromEntries([...clients].map(([k, v]) => [k, v.current])) }));
    return;
  }
  if (req.method === 'POST' && req.url === '/__reset') {
    clients.clear();
    program = { symptoms: {}, broken: new Set(), breakAfter: new Map() };
    asked = {};
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    return;
  }
  if (req.method === 'POST' && req.url === '/__program') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const p = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    Object.assign(program.symptoms, p.symptoms ?? {});
    for (const t of p.broken ?? []) program.broken.add(String(t).toLowerCase());
    for (const [t, n] of Object.entries(p.break_after ?? {})) program.breakAfter.set(t.toLowerCase(), { after: Number(n), started: 0 });
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    return;
  }
  if (req.method === 'POST' && req.url === '/v1/chat/completions') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const client = req.socket.remoteAddress ?? 'unknown';
    const st = state(client);
    const content = answer(st, body);
    if (process.env.MOCK_VISION_LOG)
      console.log(`[${stats.calls}] ${client} current=${st.current} -> ${content.slice(0, 160).replace(/\s+/g, ' ')}`);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: `mock-${stats.calls}`,
        object: 'chat.completion',
        model: MODEL,
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
        usage: { prompt_tokens: 1200, completion_tokens: 60, total_tokens: 1260 },
      }),
    );
    return;
  }
  res.writeHead(404).end();
}).listen(port, '0.0.0.0', () => console.log(`mock vision on :${port}, start screen ${scenario.start_screen}`));
