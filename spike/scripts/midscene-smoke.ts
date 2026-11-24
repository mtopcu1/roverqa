// Spike smoke test: one aiAsk + one multi-step aiAct, then dump the execution tasks (sub-step evidence for REPORT §3).
import { agentForComputer } from '@midscene/computer';
const t0 = Date.now();
const agent = await agentForComputer({ generateReport: false } as any);
console.log('agent ready', Date.now() - t0, 'ms');
const usages: any[] = [];
(agent as any).onLLMUsage = (u: any) => usages.push(u);
let t = Date.now();
const desc = await agent.aiAsk('Describe the structure of this screen in 3 lines.');
console.log('aiAsk', Date.now() - t, 'ms', desc);
t = Date.now();
const r = await agent.aiAct('Choose the Light theme, then click Get started');
console.log('aiAct', Date.now() - t, 'ms', r);
const dump: any = (agent as any).dump;
const execs = dump.executions ?? [];
for (const ex of execs) {
  console.log('EXEC', ex.name, ex.tasks?.length);
  for (const task of ex.tasks ?? []) {
    console.log('  ', task.type, task.subType, JSON.stringify(task.param)?.slice(0, 200), task.status, task.timing?.cost, JSON.stringify(task.usage ?? {}).slice(0,200), JSON.stringify(task.output)?.slice(0,200));
  }
}
console.log('usages', JSON.stringify(usages).slice(0, 1500));
await agent.destroy?.();
process.exit(0);
