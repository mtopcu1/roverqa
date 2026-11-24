// Shape of the synthetic sample data under fixtures/. The dashboard builds against these before control exists.
import { z } from 'zod';
import { ProjectConfig } from './config.js';
import { Finding } from './model/findings.js';
import { Host } from './model/hosts.js';
import { Derivation, Flow, MapCorrection, Screen, ScreenMember, ScreenObservation, Transition, UncertainPair } from './model/map.js';
import { Agent, AgentSession, Job, Run, Step } from './model/runs.js';
import { HealthReport, SecretMeta, UsageCapState, UsageCapTrip } from './model/settings.js';
import { AccountLimitSample, Claim, UsageRecord } from './model/usage.js';

/** One file per entry under fixtures/<dataset>/, named `<key>.json`. */
export const FixtureFiles = {
  project: ProjectConfig,
  agents: z.array(Agent),
  runs: z.array(Run),
  jobs: z.array(Job),
  sessions: z.array(AgentSession),
  steps: z.array(Step),
  observations: z.array(ScreenObservation),
  derivations: z.array(Derivation),
  screens: z.array(Screen),
  screen_members: z.array(ScreenMember),
  transitions: z.array(Transition),
  flows: z.array(Flow),
  corrections: z.array(MapCorrection),
  uncertain_pairs: z.array(UncertainPair),
  findings: z.array(Finding),
  claims: z.array(Claim),
  usage_records: z.array(UsageRecord),
  account_limits: z.array(AccountLimitSample),
} as const;
export type FixtureKey = keyof typeof FixtureFiles;

export const FixtureBundle = z.object(FixtureFiles);
export type FixtureBundle = z.infer<typeof FixtureBundle>;

/** Settings-section fixtures (secrets, health, usage caps), same folder, kept out of FixtureBundle so it stays stable. */
export const SettingsFixtureFiles = {
  secrets: z.array(SecretMeta),
  health: HealthReport,
  usage_caps: UsageCapState,
  usage_cap_events: z.array(UsageCapTrip),
} as const;
export type SettingsFixtureKey = keyof typeof SettingsFixtureFiles;

/** Hosts-section fixtures (agent hosts), same folder, kept out of FixtureBundle so it stays stable. */
export const HostFixtureFiles = {
  hosts: z.array(Host),
} as const;
export type HostFixtureKey = keyof typeof HostFixtureFiles;
