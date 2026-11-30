// Settings for the property tests (fast-check), the same in every package. A pull request runs about 100 cases per
// property from a fixed seed, so a run is fast and repeats exactly; the nightly (e2e-nightly.yml) runs 1,000+ from
// a new seed. A failing property prints the seed and the path of the smallest counterexample: rerun it with
//   FUZZ_SEED=<seed> FUZZ_PATH=<path> pnpm --filter <package> exec vitest run fuzz
import type { Parameters } from 'fast-check';

const int = (v: string | undefined): number | undefined => (v && /^-?\d+$/.test(v) ? Number(v) : undefined);

/** fast-check parameters from FUZZ_RUNS (default 100), FUZZ_SEED (default fixed) and FUZZ_PATH (replay one case). */
export function fuzz<T>(extra: Parameters<T> = {}): Parameters<T> {
  const path = process.env.FUZZ_PATH;
  return { numRuns: int(process.env.FUZZ_RUNS) ?? 100, seed: int(process.env.FUZZ_SEED) ?? 20261130, ...(path ? { path } : {}), ...extra };
}
