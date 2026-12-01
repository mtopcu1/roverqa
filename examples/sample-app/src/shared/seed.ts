import type { Comment, Label, Member, Preferences, Priority, Project, Status, Task } from './types.ts';

/** The app's fixed "today", so due dates and overdue counts never drift. */
export const TODAY = '2026-11-20';

export const DEMO_EMAIL = 'alex@taskboard.test';
// nosemgrep: node_password -- the sample app's public demo login, shown on its sign-in page
export const DEMO_PASSWORD = 'demo1234';

export interface Seed {
  members: Member[];
  projects: Project[];
  labels: Label[];
  tasks: Task[];
  preferences: Record<string, Preferences>;
  passwords: Record<string, string>;
}

const MEMBERS: Member[] = [
  {
    id: 'm1',
    name: 'Alex Morgan',
    email: DEMO_EMAIL,
    title: 'Product lead',
    role: 'owner',
    status: 'active',
    avatarUrl: '/avatars/alex.svg',
    dateFormat: 'dmy',
    weeklySummary: true,
  },
  {
    id: 'm2',
    name: 'Priya Shah',
    email: 'priya@taskboard.test',
    title: 'Engineering manager',
    role: 'admin',
    status: 'active',
    avatarUrl: '/avatars/priya.svg',
    dateFormat: 'ymd',
    weeklySummary: true,
  },
  {
    id: 'm3',
    name: 'Jordan Lee',
    email: 'jordan@taskboard.test',
    title: 'Frontend engineer',
    role: 'member',
    status: 'active',
    avatarUrl: '/avatars/jordan.svg',
    dateFormat: 'dmy',
    weeklySummary: false,
  },
  {
    id: 'm4',
    name: 'Sam Rivera',
    email: 'sam@taskboard.test',
    title: 'Designer',
    role: 'member',
    status: 'active',
    avatarUrl: '/avatars/sam.png',
    dateFormat: 'ymd',
    weeklySummary: false,
  },
  {
    id: 'm5',
    name: 'Mei Chen',
    email: 'mei@taskboard.test',
    title: 'Marketing specialist',
    role: 'viewer',
    status: 'active',
    avatarUrl: '/avatars/mei.svg',
    dateFormat: 'dmy',
    weeklySummary: true,
  },
  {
    id: 'm6',
    name: 'Noah Kim',
    email: 'noah@taskboard.test',
    title: 'Support engineer',
    role: 'member',
    status: 'active',
    dateFormat: 'dmy',
    weeklySummary: false,
  },
];

const LABELS: Label[] = [
  { id: 'l1', name: 'Bug', color: '#dc2626' },
  { id: 'l2', name: 'Feature', color: '#2563eb' },
  { id: 'l3', name: 'Design', color: '#9333ea' },
  { id: 'l4', name: 'Docs', color: '#64748b' },
  { id: 'l5', name: 'Research', color: '#0d9488' },
  { id: 'l6', name: 'Security', color: '#ea580c' },
  { id: 'l7', name: 'Compliance', color: '#ca8a04' },
];

const PROJECTS: Project[] = [
  {
    id: 'p1',
    key: 'WEB',
    name: 'Website redesign',
    description: 'New marketing site with a refreshed look, faster pages and a self-serve pricing page.',
    ownerId: 'm1',
    memberIds: ['m1', 'm2', 'm3', 'm4'],
    starredBy: ['m2', 'm3'],
  },
  {
    id: 'p2',
    key: 'MOB',
    name: 'Mobile app',
    description: 'First release of the TaskBoard companion app for iOS and Android.',
    ownerId: 'm2',
    memberIds: ['m1', 'm2', 'm3'],
    starredBy: ['m3'],
  },
  {
    id: 'p3',
    key: 'MKT',
    name: 'Marketing launch',
    description: 'Launch campaign for the new website: blog posts, newsletter and partner outreach.',
    ownerId: 'm5',
    memberIds: ['m1', 'm4', 'm5'],
    starredBy: [],
  },
  {
    id: 'p4',
    key: 'KB',
    name: 'Customer onboarding and knowledge base migration',
    description: 'Move the help center to the new knowledge base and rebuild the first-week experience for new customers.',
    ownerId: 'm1',
    memberIds: ['m2', 'm3', 'm6'],
    starredBy: ['m2'],
  },
];

type Row = [
  project: string,
  title: string,
  status: Status,
  priority: Priority,
  assignee: string | null,
  labels: string[],
  due: string | null,
  description: string,
];

const ROWS: Row[] = [
  [
    'p1',
    'Audit current site navigation',
    'done',
    'medium',
    'm4',
    ['l5'],
    '2026-11-03',
    'List every top-level page and how users reach it today.',
  ],
  ['p1', 'Design new homepage hero', 'done', 'high', 'm4', ['l3'], '2026-11-07', 'Two variants of the hero section, light and dark.'],
  [
    'p1',
    'Build responsive header component',
    'review',
    'high',
    'm3',
    ['l2'],
    '2026-11-21',
    'Header with logo, main links and a collapsible menu below 768 px.',
  ],
  [
    'p1',
    'Fix broken footer links',
    'in_progress',
    'medium',
    'm3',
    ['l1'],
    '2026-11-18',
    'Three footer links point to pages that were removed last month.',
  ],
  ['p1', 'Write copy for the pricing page', 'todo', 'medium', 'm1', ['l4'], '2026-11-28', 'Plans, limits and a short FAQ.'],
  ['p1', 'Set up analytics events', 'todo', 'low', 'm2', ['l2'], '2026-12-05', 'Page views, sign-up clicks and pricing toggles.'],
  ['p1', 'Optimise hero images', 'in_progress', 'medium', 'm3', ['l2'], '2026-11-24', 'Serve modern formats and correct sizes.'],
  [
    'p1',
    'Accessibility review of forms',
    'todo',
    'high',
    'm4',
    ['l3', 'l5'],
    '2026-11-26',
    'Labels, focus order and error messages on all forms.',
  ],
  ['p1', 'Cookie banner shows twice on Safari', 'todo', 'urgent', 'm3', ['l1'], '2026-11-19', 'Reported by two customers this week.'],
  ['p1', 'Migrate blog to the new layout', 'todo', 'low', null, ['l2'], '2026-12-12', 'Keep old URLs working with redirects.'],
  [
    'p1',
    'Support C++ SDK snippets in docs',
    'todo',
    'low',
    'm2',
    ['l4'],
    '2026-12-15',
    'Code tabs on the developer page need a C++ option.',
  ],
  ['p1', 'Contact form spam protection', 'review', 'high', 'm2', ['l1', 'l2'], '2026-11-20', 'Add a honeypot field and rate limiting.'],
  ['p1', 'Dark theme for the marketing site', 'todo', 'medium', 'm4', ['l3'], '2026-12-10', 'Follow the system setting by default.'],
  ['p1', 'Update favicon and app icons', 'done', 'low', 'm4', ['l3'], '2026-11-05', 'New logo in all required sizes.'],
  ['p1', 'Page speed budget in CI', 'in_progress', 'medium', 'm2', ['l2'], '2026-11-27', 'Fail the build when the homepage gets slower.'],
  ['p1', 'Customer logos section', 'done', 'low', 'm1', ['l3'], '2026-11-10', 'Six logos with permission from each customer.'],
  ['p2', 'Sign-in screen', 'done', 'high', 'm3', ['l2'], '2026-11-04', 'Email and password, plus a magic link option.'],
  [
    'p2',
    'Push notification permissions',
    'in_progress',
    'medium',
    'm3',
    ['l2'],
    '2026-11-25',
    'Ask at the right moment, not on first launch.',
  ],
  [
    'p2',
    'Offline mode for task list',
    'todo',
    'high',
    'm2',
    ['l2', 'l5'],
    '2026-12-08',
    'Read-only offline cache of the last synced tasks.',
  ],
  ['p2', 'Crash when rotating on the detail screen', 'in_progress', 'urgent', 'm3', ['l1'], '2026-11-19', 'Happens on Android 15 only.'],
  ['p2', 'App store screenshots', 'todo', 'medium', 'm4', ['l3'], '2026-12-01', 'Five screenshots per platform, light theme.'],
  ['p2', 'Beta tester onboarding guide', 'todo', 'low', 'm1', ['l4'], '2026-12-03', 'One page: install, sign in, send feedback.'],
  ['p2', 'Sync conflicts research', 'review', 'medium', 'm2', ['l5'], '2026-11-22', 'Compare last-write-wins with field-level merge.'],
  ['p2', 'Pull to refresh', 'done', 'low', 'm3', ['l2'], '2026-11-06', 'On the task list and the board.'],
  [
    'p2',
    'Badge count is wrong after sync',
    'todo',
    'high',
    'm3',
    ['l1'],
    '2026-11-21',
    'The app icon badge keeps the old count until restart.',
  ],
  ['p2', 'Dark mode support', 'review', 'medium', 'm4', ['l3'], '2026-11-23', 'Follow the system theme.'],
  ['p2', 'Release checklist', 'todo', 'medium', null, ['l4'], '2026-12-10', 'Versioning, changelog, store submission.'],
  ['p2', 'Biometric unlock', 'todo', 'low', null, ['l2'], null, 'Optional Face ID / fingerprint unlock.'],
  ['p2', 'Reduce app size', 'in_progress', 'medium', 'm2', ['l5'], '2026-11-30', 'Target under 40 MB on both stores.'],
  ['p2', 'Tablet layout', 'todo', 'low', 'm4', ['l3'], null, 'Two-pane layout for large screens.'],
  ['p3', 'Launch blog post', 'in_progress', 'high', 'm5', ['l4'], '2026-11-24', 'Announce the new site and what changed.'],
  ['p3', 'Newsletter announcement', 'todo', 'medium', 'm5', ['l4'], '2026-11-27', 'Send to all subscribers on launch day.'],
  ['p3', 'Partner outreach list', 'done', 'medium', 'm1', ['l5'], '2026-11-12', 'Twenty partners with a contact person each.'],
  ['p3', 'Social media visuals', 'review', 'medium', 'm4', ['l3'], '2026-11-22', 'Square and wide formats for each channel.'],
  ['p3', 'Press kit', 'todo', 'low', 'm5', ['l3', 'l4'], '2026-12-02', 'Logos, screenshots and a short fact sheet.'],
  ['p3', 'Webinar planning', 'todo', 'medium', 'm1', ['l5'], '2026-12-09', 'Date, speakers and a registration page.'],
  ['p3', 'Launch day schedule', 'todo', 'high', 'm1', [], '2026-11-25', 'Who posts what and when.'],
  ['p3', 'Customer quotes', 'done', 'low', 'm5', ['l4'], '2026-11-14', 'Three short quotes approved by customers.'],
  ['p3', 'Ad campaign budget', 'in_progress', 'medium', 'm1', ['l5'], '2026-11-26', 'Split between search and social.'],
  ['p3', 'Landing page A/B test', 'todo', 'low', 'm3', ['l2', 'l5'], '2026-12-11', 'Two headlines, one week each.'],
  ['p4', 'Login page redesign', 'todo', 'high', 'm3', ['l3'], '2026-12-04', 'Single sign-on button first, then email and password.'],
  [
    'p4',
    'Move help articles to the knowledge base',
    'in_progress',
    'medium',
    'm2',
    ['l4'],
    '2026-12-10',
    'About 120 articles. Keep the old URLs working with redirects.',
  ],
  [
    'p4',
    'Retention rules for customer records',
    'todo',
    'high',
    'm2',
    ['l7'],
    '2026-12-02',
    'How long we keep onboarding notes and call recordings.',
  ],
  ['p4', 'Welcome email sequence', 'review', 'medium', 'm3', ['l2'], '2026-11-27', 'Three emails over the first week.'],
  ['p4', 'Consent text for product tours', 'todo', 'medium', null, ['l7'], '2026-12-14', 'Ask before recording sessions.'],
  ['p4', 'In-app onboarding checklist', 'todo', 'low', null, ['l2'], null, 'Five steps, each with a short video.'],
  ['p4', 'Interview five new customers', 'in_progress', 'medium', 'm2', ['l5'], '2026-11-25', 'What was hard in the first week?'],
];

const COMMENTS: Record<number, [author: string, body: string][]> = {
  3: [
    ['m2', 'Looks good on desktop. Can you check the menu on a small phone?'],
    ['m3', 'Fixed the overlap at 360 px, ready for another look.'],
  ],
  4: [['m1', 'The careers link is the one customers ask about most.']],
  9: [
    ['m1', 'Can we get this into the next release?'],
    ['m3', 'Found it: the banner script is included twice on the pricing page.'],
    ['m2', 'Nice catch. Please add a check so it cannot happen again.'],
  ],
  12: [['m4', 'The honeypot field must stay invisible to screen readers too.']],
  20: [
    ['m2', 'Can you attach the crash log?'],
    ['m3', 'Attached. It only happens when a comment is being edited.'],
  ],
  23: [['m1', 'Field-level merge sounds right for descriptions.']],
  31: [
    ['m5', 'First draft is in the shared folder.'],
    ['m1', 'Great start. Let us add two screenshots of the new pricing page.'],
  ],
  37: [['m4', 'I can do the visuals for the 10:00 post.']],
  41: [['m2', 'Please keep the current layout for the password reset link.']],
};

/** Estimates by task number; tasks that are not listed have none yet. */
const ESTIMATES: Record<number, string> = {
  3: '8h',
  4: '2h',
  5: '3h',
  7: '4h',
  8: '6h',
  9: '90m',
  12: '5h',
  15: '3h',
  18: '6h',
  19: '16h',
  20: '4h',
  25: '3h',
  29: '10h',
  31: '4h',
  32: '2h',
  37: '1h',
  39: '30m',
  41: '6h',
  42: '12h',
  43: '4h',
  44: '3h',
  46: '8h',
  47: '5h',
};

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function buildTasks(): Task[] {
  const counters: Record<string, number> = {};
  let commentSeq = 0;
  return ROWS.map((row, index) => {
    const [projectId, title, status, priority, assigneeId, labelIds, dueDate, description] = row;
    const project = PROJECTS.find((p) => p.id === projectId)!;
    counters[projectId] = (counters[projectId] ?? 0) + 1;
    const n = index + 1;
    const comments: Comment[] = (COMMENTS[n] ?? []).map(([authorId, body], i) => {
      commentSeq += 1;
      return { id: `c${commentSeq}`, authorId, body, createdAt: `2026-11-${pad(10 + (n % 9))}T${pad(9 + i)}:15:00.000Z` };
    });
    return {
      id: `t${n}`,
      key: `${project.key}-${counters[projectId]}`,
      projectId,
      title,
      description,
      status,
      priority,
      assigneeId,
      labelIds: [...labelIds],
      dueDate,
      estimate: ESTIMATES[n] ?? '',
      comments,
      commentCount: comments.length,
    };
  });
}

/** A fresh deep copy of the demo data. Same output on every call. */
export function createSeed(): Seed {
  const preferences: Record<string, Preferences> = {};
  const passwords: Record<string, string> = {};
  for (const m of MEMBERS) {
    preferences[m.id] = { theme: 'light', showDoneOnBoard: true };
    passwords[m.id] = DEMO_PASSWORD;
  }
  return structuredClone({
    members: MEMBERS,
    projects: PROJECTS,
    labels: LABELS,
    tasks: buildTasks(),
    preferences,
    passwords,
  });
}
