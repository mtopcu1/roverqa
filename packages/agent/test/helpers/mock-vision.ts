// Mocked OpenAI-compatible vision endpoint with canned answers. Records every request so tests can assert the
// one-image rule and the temperature.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { countImages } from '../../src/vision/client.js';

export interface VisionRequest {
  prompt: string;
  images: number;
  temperature: number | undefined;
  body: Record<string, unknown>;
}

export type VisionResponder = (req: VisionRequest, index: number) => string | { content: string; reasoning?: string; completion?: number };

export const CANNED_DESCRIPTION = {
  app_area: 'Tasks',
  screen_kind: 'list',
  title: 'All tasks (12)',
  nav_selected: 'Tasks',
  overlay: null,
  regions: ['header', 'left sidebar', 'main list'],
  primary_controls: ['New task', 'Filter'],
  anomalies: [],
  scrollable: { vertical: true, horizontal: false },
  more_content: { below: true, right: false },
};

/**
 * A distinct area name per number, in letters: identity keys treat digits as content, so "Area 1" and "Area 2"
 * would be one screen.
 */
export function areaName(n: number): string {
  let s = '';
  for (let k = n; k > 0; k = Math.floor((k - 1) / 26)) s = String.fromCharCode(65 + ((k - 1) % 26)) + s;
  return `Area ${s || 'Zero'}`;
}

export function defaultResponder(req: VisionRequest): string {
  if (req.prompt.includes('STRUCTURE of an app screen')) return JSON.stringify(CANNED_DESCRIPTION);
  if (req.prompt.includes('yes/no question')) return '{"answer":"yes","explanation":"An error banner is visible."}';
  if (req.prompt.includes('Which known screen')) return '{"choice": 1}';
  if (req.prompt.includes('bbox_2d')) return '{"bbox_2d": [400, 400, 600, 600]}';
  return 'OK';
}

export class MockVision {
  private server!: Server;
  readonly requests: VisionRequest[] = [];
  url = '';
  maxModelLen: number | null = 32_768;
  model = 'mock-vl-instruct';

  constructor(public responder: VisionResponder = defaultResponder) {}

  async start(): Promise<this> {
    this.server = createServer(async (req, res) => {
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: this.model, ...(this.maxModelLen ? { max_model_len: this.maxModelLen } : {}) }] }));
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        const msgs = body.messages as { content: { type: string; text?: string }[] }[];
        const prompt = msgs
          .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
          .filter((c) => c.type === 'text')
          .map((c) => c.text)
          .join('\n');
        const r: VisionRequest = { prompt, images: countImages(body), temperature: body.temperature as number | undefined, body };
        this.requests.push(r);
        const out = this.responder(r, this.requests.length - 1);
        const o = typeof out === 'string' ? { content: out } : out;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            model: this.model,
            choices: [{ message: { role: 'assistant', content: o.content, ...(o.reasoning ? { reasoning_content: o.reasoning } : {}) } }],
            usage: { prompt_tokens: 1000, completion_tokens: o.completion ?? 40 },
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/v1`;
    return this;
  }

  async stop(): Promise<void> {
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}
