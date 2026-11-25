// Mock OpenAI-compatible vision endpoint for the e2e test. No model, no network: it answers from e2e/scenario.json.
// - Describe calls get the canned description of the CURRENT screen.
// - Midscene planning calls get the scripted actions of the act whose `match` appears in the instruction, one per
//   call, then <complete>; the current screen then becomes the act's `to`.
// - Grey-zone picks choose the candidate with the current screen's title; deep-locate keeps the first pass.
// - The current screen is kept per client (each agent container has its own address and its own app), so several
//   agents can run the script at once. POST /__reset sends every client back to the start screen.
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
  if (!st.active || st.active.id !== act.id) st.active = { id: act.id, next: 0 };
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
  if (prompt.includes('Answer a yes/no question')) {
    stats.symptom++;
    return '{"answer": "yes", "explanation": "Scripted answer."}';
  }
  if (prompt.includes('action-type') || prompt.includes('<complete')) {
    stats.plan++;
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
    res.end(JSON.stringify({ ...stats, clients: Object.fromEntries([...clients].map(([k, v]) => [k, v.current])) }));
    return;
  }
  if (req.method === 'POST' && req.url === '/__reset') {
    clients.clear();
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
