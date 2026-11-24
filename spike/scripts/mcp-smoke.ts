import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const c = new Client({ name: 'smoke', version: '0' });
await c.connect(new StdioClientTransport({ command: 'npx', args: ['tsx', 'mcp/server.ts'], env: { ...process.env } as any, stderr: 'ignore' }));
console.log((await c.listTools()).tools.map((t) => t.name));
for (const [name, args] of [['look', {}], ['act', { instruction: 'click Get started' }]] as const) {
  const t = Date.now();
  const r: any = await c.callTool({ name, arguments: args }, undefined, { timeout: 600000 });
  console.log(name, Date.now() - t, 'ms\n', r.content[0].text);
}
await c.close();
