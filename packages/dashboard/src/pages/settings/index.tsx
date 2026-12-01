// Settings router: /settings/:section → the section page; unknown sections go to Health.
import { Navigate, useParams } from 'react-router';
import { AccountSection } from './Account.js';
import { AppearanceSection } from './Appearance.js';
import { BrainSection } from './Brain.js';
import { DataSection } from './Data.js';
import { GitHubSection } from './GitHub.js';
import { HealthSection } from './Health.js';
import { HostsSection } from './Hosts.js';
import { LimitsSection } from './Limits.js';
import { TargetSection } from './Project.js';
import { RulesetSection } from './Ruleset.js';
import { SecretsSection } from './Secrets.js';
import { VisionSection } from './Vision.js';

const PAGES = {
  health: HealthSection,
  secrets: SecretsSection,
  vision: VisionSection,
  brain: BrainSection,
  hosts: HostsSection,
  target: TargetSection,
  ruleset: RulesetSection,
  github: GitHubSection,
  limits: LimitsSection,
  data: DataSection,
  account: AccountSection,
  appearance: AppearanceSection,
} as const;

export function SettingsRoute() {
  const { section = 'health' } = useParams();
  const Page = PAGES[section as keyof typeof PAGES];
  return Page ? <Page key={section} /> : <Navigate to="/settings/health" replace />;
}
