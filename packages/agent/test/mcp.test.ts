// MCP tool contract: every MCP_TOOLS entry is registered with its schema, and no image or base64 can leave.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MCP_TOOL_NAMES, MCP_TOOLS, type McpToolName } from '@roverqa/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { SessionHost } from '../src/host/session.js';
import { bridgeHandler, startToolBridge, type ToolBridge } from '../src/mcp/bridge.js';
import { renderToolOutput } from '../src/mcp/render.js';
import { assertTextOnly, createMcpServer, type ToolHandler } from '../src/mcp/server.js';
import { VisionClient } from '../src/vision/client.js';
import { FakeHands, FakeLink, SCREENS, sessionContext, visionEndpoint } from './helpers/fixtures.js';
import { memoryMatcher } from './helpers/mock-control.js';
import { MockVision } from './helpers/mock-vision.js';

const ARGS: Record<McpToolName, unknown> = {
  look: {},
  act: { instruction: 'click Tasks' },
  scroll: { direction: 'down' },
  route_to: { screen_id: 'scr_mock0001' },
  recall: {},
  find_screen: { query: 'task list' },
  report_suspect: { title: 't', severity: 'P3', expected: 'e', actual: 'a', steps: 's', symptom_check: 'Is X shown?' },
  claim: { area: 'Tasks' },
  release_claim: { claim_id: 'clm_test0001' },
  done: { outcome: 'completed', summary: 'ok' },
  shortlist: {},
  pick_target: { target_id: 'tgt_1', why: 'untried' },
  checklist: {},
};
/** Contract added these before the agent implements them (contract/exploration); the W2 agent PR removes this. */
const PENDING = new Set<McpToolName>(['shortlist', 'pick_target', 'checklist']);

let vision: MockVision;
let bridge: ToolBridge;
let host: SessionHost;
let client: Client;

beforeAll(async () => {
  vision = await new MockVision().start();
  const link = new FakeLink({
    'screen.identify': memoryMatcher().identify,
    'memory.find_screen': () => ({ matches: [] }),
    'claim.acquire': () => ({ claim_id: 'clm_test0001', granted: true, held_by_other: false, expires_at: '2026-11-24T10:10:00.000Z' }),
    'claim.release': () => ({ released: true }),
    'finding.dedupe_hint': () => ({ possible_duplicate: null }),
    'memory.route': () => ({ path: [], from_start: false }),
  });
  host = new SessionHost(
    sessionContext(),
    new FakeHands(SCREENS.list, [{ after: SCREENS.detail }]),
    new VisionClient(visionEndpoint(vision.url)),
    link,
    async () => {},
  );
  bridge = await startToolBridge(() => host);
  const server = createMcpServer(bridgeHandler(bridge.url, bridge.token));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  client = new Client({ name: 'test', version: '0' });
  await client.connect(b);
});
afterAll(async () => {
  await client.close();
  await bridge.close();
  await vision.stop();
});

describe('MCP tool contract', () => {
  it('registers exactly the tools in MCP_TOOLS, with their descriptions and input schemas', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...MCP_TOOL_NAMES].sort());
    for (const t of tools) {
      const def = MCP_TOOLS[t.name as McpToolName];
      expect(t.description).toBe(def.description);
      expect(Object.keys((t.inputSchema as { properties?: object }).properties ?? {}).sort()).toEqual(Object.keys(def.input.shape).sort());
    }
  });

  it('every tool answers with text content only: no images, no base64, no blob hashes', async () => {
    for (const name of MCP_TOOL_NAMES.filter((n) => !PENDING.has(n))) {
      const r = await client.callTool({ name, arguments: ARGS[name] as Record<string, unknown> });
      const content = r.content as { type: string; text?: string }[];
      expect(content.length, name).toBeGreaterThan(0);
      for (const c of content) {
        expect(c.type, name).toBe('text');
        expect(c.text, name).not.toMatch(/data:image|[A-Za-z0-9+/]{200,}|\b[0-9a-f]{64}\b/);
      }
      expect(r.isError, `${name}: ${content[0]?.text}`).toBeFalsy();
      expect(r.structuredContent).toBeUndefined();
    }
  });

  it('screen tools read like the spike: location, structure, anomalies, step number', async () => {
    const r = await client.callTool({ name: 'look', arguments: {} });
    const text = (r.content as { text: string }[])[0]!.text;
    expect(text).toMatch(/^You are on: .+\(known, visited \d+×\)\.$/m);
    expect(text).toMatch(/More content below \(use scroll\)\./);
    expect(text).toMatch(/Visual anomalies: none seen/);
    expect(text).toMatch(/\(step \d+\)$/);
  });

  it('rejects invalid input with a readable error', async () => {
    const r = await client.callTool({ name: 'act', arguments: { instruction: '' } });
    expect(r.isError).toBe(true);
  });

  it('withholds any reply that would carry image data', async () => {
    const leaky: ToolHandler = async () => ({ text: `here: data:image/png;base64,${'A'.repeat(300)}`, isError: false });
    const server = createMcpServer(leaky);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const c = new Client({ name: 'test', version: '0' });
    await c.connect(b);
    const r = await c.callTool({ name: 'look', arguments: {} });
    expect((r.content as { text: string }[])[0]!.text).toMatch(/withheld/);
    await c.close();
    expect(assertTextOnly(`sha ${'a'.repeat(64)}`)).toMatch(/withheld/);
    expect(assertTextOnly('plain text')).toBe('plain text');
  });

  it('every output schema is image-free: rendering a full output never includes ImageRef data', () => {
    const text = renderToolOutput('recall', {
      screens: [],
      flows_tested: [],
      open_findings: [],
      claimed_areas: [],
      vocabulary: ['Tasks'],
      suggestions: [],
    });
    expect(text).toContain('Tasks');
    const json = JSON.stringify(
      Object.fromEntries(MCP_TOOL_NAMES.map((n) => [n, z.toJSONSchema(MCP_TOOLS[n].output, { unrepresentable: 'any' })])),
    );
    expect(json.length).toBeGreaterThan(1000);
    expect(json).not.toMatch(/sha256|crop_of|"image"|"screenshot/);
  });
});
