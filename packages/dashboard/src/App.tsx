// Stub page: renders an overview of the synthetic sample dataset so the toolchain is proven end to end.

import type { FixtureBundle } from '@roverqa/shared';
import findings from '@roverqa/shared/fixtures/taskboard/findings.json';
import flows from '@roverqa/shared/fixtures/taskboard/flows.json';
import runs from '@roverqa/shared/fixtures/taskboard/runs.json';
import screens from '@roverqa/shared/fixtures/taskboard/screens.json';
import { overview } from './summary.js';

const data = { findings, flows, runs, screens } as unknown as Pick<FixtureBundle, 'runs' | 'screens' | 'flows' | 'findings'>;

export function App() {
  const o = overview(data);
  return (
    <main style={{ fontFamily: 'system-ui, sans-serif', padding: 24 }}>
      <h1>Rover QA</h1>
      <p>Dashboard stub, showing the synthetic TaskBoard sample dataset.</p>
      <ul>
        <li>Runs: {o.runs}</li>
        <li>Steps (finished runs): {o.steps}</li>
        <li>Screens: {o.screens}</li>
        <li>Flows: {o.flows}</li>
        <li>
          Findings:{' '}
          {Object.entries(o.findingsByStatus)
            .map(([s, n]) => `${s} ${n}`)
            .join(', ')}
        </li>
      </ul>
    </main>
  );
}
