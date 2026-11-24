// Revisit 5 screens by 3 routes each (rail click from Chat, rail click from another section, Back after leaving), screenshot each arrival.
// Writes a manifest for analysis/stability.ts. Runs against the app in whatever post-setup state it is in.
import { agentForComputer } from '@midscene/computer';
import { mkdirSync, writeFileSync } from 'node:fs';
const out = process.argv[2] ?? '/root/spike-s0/routes';
mkdirSync(out, { recursive: true });
const agent: any = await agentForComputer({ generateReport: false, replanningCycleLimit: 4 } as any);
const targets = ['Calendar', 'Data', 'Notifications', 'Marketplace', 'Settings'];
const manifest: any[] = [];
const shot = async (label: string, route: string) => {
  const b64 = (await agent.interface.screenshotBase64()).replace(/^data:image\/\w+;base64,/, '');
  const file = `${out}/${label}-${route}.png`;
  writeFileSync(file, Buffer.from(b64, 'base64'));
  manifest.push({ label, route, file });
  writeFileSync(`${out}/manifest.json`, JSON.stringify(manifest, null, 1));
  console.error('shot', file);
};
const act = async (i: string) => { try { await agent.aiAct(i); } catch (e: any) { console.error('act failed', i, e?.message); } await new Promise((r) => setTimeout(r, 800)); };
for (const t of targets) {
  const label = t.toLowerCase();
  await act('press Escape');
  await act('click "Chat" in the far-left navigation rail');
  await act(`click "${t}" in the far-left navigation rail`);
  await shot(label, 'from-chat');
  await act('click "Vault" in the far-left navigation rail');
  await act(`click "${t}" in the far-left navigation rail`);
  await shot(label, 'from-other');
  await act('click "Chat" in the far-left navigation rail');
  await act('press the keyboard shortcut Alt+Left Arrow to go back');
  await shot(label, 'back');
}
process.exit(0);
