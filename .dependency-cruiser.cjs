// dependency-cruiser: import cycles and package boundaries. `node scripts/ci/deps.mjs` (part of CI `check`).
// Violations that existed when the gate was added are listed in scripts/ci/baselines/depcruise-known.json and
// allowed; a new one fails. Regenerate that file after fixing one (CONTRIBUTING.md#quality-gates).
// See CONTRIBUTING.md#quality-gates.
const PKG = '^packages/([^/]+)/';

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'no-circular',
      severity: 'error',
      comment: 'An import cycle. Break it (move the shared part into its own module), or, only if it must stay, baseline it.',
      from: { path: '^(packages|e2e)/' },
      to: { circular: true },
    },
    {
      name: 'dashboard-imports-backend',
      severity: 'error',
      comment: 'The dashboard runs in the browser and talks to control over HTTP: it never imports control, agent or host.',
      from: { path: '^packages/dashboard/' },
      to: { path: '^packages/(control|agent|host)/' },
    },
    {
      name: 'agent-or-host-imports-control',
      severity: 'error',
      comment: 'Agents and hosts talk to control over its protocol (packages/shared), never by importing control.',
      from: { path: '^packages/(agent|host)/' },
      to: { path: '^packages/control/' },
    },
    {
      name: 'only-shared-is-shared',
      severity: 'error',
      comment: 'A package imports only itself and @roverqa/shared. Move what two packages need into packages/shared.',
      from: { path: `${PKG}` },
      to: { path: '^packages/', pathNot: ['^packages/shared/', `^packages/$1/`] },
    },
    {
      name: 'no-relative-cross-package',
      severity: 'error',
      comment:
        "Another package's files are reached through its package name (@roverqa/shared), never by a relative path such as ../../shared/src.",
      from: { path: `${PKG}` },
      to: { dependencyTypes: ['local'], path: '^packages/', pathNot: `^packages/$1/` },
    },
    {
      name: 'e2e-relative-package',
      severity: 'error',
      comment: 'The e2e suite reaches the packages through their names, never by a relative path into them.',
      from: { path: '^e2e/' },
      to: { dependencyTypes: ['local'], path: '^packages/' },
    },
  ],
  options: {
    doNotFollow: { path: ['node_modules'] },
    exclude: { path: ['(^|/)dist/', '(^|/)node_modules/', '^packages/shared/fixtures/'] },
    // Type-only imports couple packages too.
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.base.json' },
    enhancedResolveOptions: {
      // Workspace packages resolve to their TypeScript source, as in the packages' own builds and tests.
      conditionNames: ['@roverqa/source', 'import', 'require', 'node', 'default'],
      exportsFields: ['exports'],
      mainFields: ['module', 'main', 'types'],
      extensions: ['.ts', '.tsx', '.mts', '.js', '.mjs', '.cjs', '.json'],
    },
    reporterOptions: { text: { highlightFocused: true } },
  },
};
