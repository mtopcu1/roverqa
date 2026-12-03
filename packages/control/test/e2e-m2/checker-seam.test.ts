// The checker seam, against both adapters, from state that was produced end to end. The one suite every checker
// adapter must pass (helpers/checker-contract.ts) runs here against the adapters control itself has behind its seam,
// after the scenario of this folder ran: a run, a discovery job and its replays, all as frames over the agent
// WebSocket (scenario.ts). Nothing the adapters answer from was written into a store by the test.
//
// What each adapter answers from:
// - built-in: the reports and the attempt ends control stored from the agent's `stream.record` frames. Its two leads,
//   its plans and its verdict (three replays, each a replay job that reached the agent) all come from those records.
// - engine: the recorded engine. Control sent it the same records over HTTP (POST /records), and the leads, the plan
//   and the verdict it serves were made from what it received (`engineRaises`, `engineJudges`).
//
// What was not produced over the wire, and why:
// - the map and the targets. The scenario sends records, and neither adapter has a map made from records in this
//   repository: the built-in checker answers both from control's own map, which only `observation` and `step`
//   frames with uploaded screenshots fill, and the recorded engine holds no map it could build. So the built-in
//   checker answers the map with an empty snapshot and the targets with unknown (no screen yet), and the recorded
//   engine answers with its defaults (an empty map, no targets left). The suite accepts each of these as the
//   shared record or as an unknown with a reason; it does not see a map with screens in it here.
import { JobId } from '@roverqa/shared';
import { afterEach } from 'vitest';
import type { CheckerAdapter } from '../../src/checker/seam.js';
import { type CheckerUnderTest, checkerContract } from '../helpers/checker-contract.js';
import { CHECKERS, closeAll, discoveryAndCheck, PROJECT } from './scenario.js';

afterEach(closeAll);

for (const checker of CHECKERS) {
  checkerContract(`${checker}, after a discovery and a verification over the wire`, async (): Promise<CheckerUnderTest> => {
    const d = await discoveryAndCheck(checker);
    const adapter: CheckerAdapter = { kind: checker, ...d.w.ctl.checkers.of(checker) };
    const judged = d.replays[0]?.plan.plan_id;
    if (!judged) throw new Error('the scenario replayed no plan');
    return {
      adapter,
      projectId: PROJECT,
      // The discovery job of the run: the job the targets question is about.
      jobId: JobId.parse(d.discovery.job.id),
      leadId: d.leadId,
      judgedPlanId: judged,
      // The built-in checker is a part of control and has no service that can be gone.
      ...(checker === 'engine'
        ? {
            breakIt: () => {
              d.w.engine.down = true;
            },
          }
        : {}),
    };
  });
}
