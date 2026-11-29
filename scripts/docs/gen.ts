// Writes the generated reference tables into marked regions of docs/reference/*.md:
//
//   <!-- generated:<name>:start -->  …  <!-- generated:<name>:end -->
//
// The code is the single source of truth: the zod contract (settings, run metrics, API routes), the health-check
// registry, the CLI usage strings and the env vars the packages read. Output is sorted and has no timestamps, so
// it only changes when the code does.
//
// docs/reference/decisions.md is generated whole from docs/reference/decisions/*.md (scripts/docs/decisions.ts); the
// check also fails on a duplicate decision id or a superseded_by that names no decision.
//
//   pnpm docs:gen          rewrite the regions
//   pnpm docs:gen --check  exit 1 if a region is out of date (CI: docs-gen-drift)

import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { HealthService } from '@roverqa/control';
import { API_ROUTES, type RouteDef, RunMetrics, Settings } from '@roverqa/shared';
import { decisionProblems, loadDecisions, renderDecisions } from './decisions.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
// zod is a dependency of the contract package, not of the repo root: load the copy the schemas use.
const zodPath = createRequire(join(ROOT, 'packages/shared/package.json')).resolve('zod');
const { z } = (await import(pathToFileURL(zodPath).href)) as typeof import('zod');
const rel = (p: string) => relative(ROOT, p).split('\\').join('/');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');

// ------------------------------------------------------------------------------------------ helpers

type Json = Record<string, unknown> & {
  type?: string | string[];
  properties?: Record<string, Json>;
  required?: string[];
  items?: Json;
  additionalProperties?: Json | boolean;
  anyOf?: Json[];
  oneOf?: Json[];
  enum?: unknown[];
  const?: unknown;
  default?: unknown;
  format?: string;
  pattern?: string;
};

const cell = (s: string) => s.replaceAll('|', '\\|').replaceAll('\n', ' ');
const code = (s: string) => (s.includes('`') ? `\`\` ${s} \`\`` : `\`${s}\``);

function table(head: string[], rows: string[][]): string {
  return [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`)].join(
    '\n',
  );
}

function jsonSchema(schema: import('zod').ZodType): Json {
  return z.toJSONSchema(schema, { target: 'draft-2020-12', io: 'input', unrepresentable: 'any' }) as Json;
}

/** Short type label for a JSON schema node. */
function typeOf(s: Json): string {
  if (s.const !== undefined) return JSON.stringify(s.const);
  if (s.enum) return s.enum.map((v) => JSON.stringify(v)).join(' | ');
  const alts = s.anyOf ?? s.oneOf;
  if (alts) return [...new Set(alts.map(typeOf))].join(' | ');
  if (Array.isArray(s.type)) return s.type.join(' | ');
  if (s.type === 'array') return `${s.items ? typeOf(s.items) : 'any'}[]`;
  if (s.type === 'object' && !s.properties && s.additionalProperties && typeof s.additionalProperties === 'object')
    return `record<${typeOf(s.additionalProperties)}>`;
  if (s.type === 'string' && s.format) return `string (${s.format})`;
  return s.type ?? 'any';
}

/** Object node with properties, looking through nullable/optional unions. */
function objectOf(s: Json): Json | null {
  if (s.properties) return s;
  for (const alt of s.anyOf ?? s.oneOf ?? []) {
    const o = objectOf(alt);
    if (o) return o;
  }
  return null;
}

/** One row per leaf field: path, type, default. Arrays of objects recurse as `field[].sub`. */
function fields(s: Json, prefix = ''): { path: string; type: string; def: string }[] {
  const rows: { path: string; type: string; def: string }[] = [];
  const obj = objectOf(s);
  if (!obj?.properties) return rows;
  for (const name of Object.keys(obj.properties).sort()) {
    const p = obj.properties[name]!;
    const path = prefix ? `${prefix}.${name}` : name;
    const inner = objectOf(p);
    const itemObj = p.type === 'array' && p.items ? objectOf(p.items) : null;
    if (inner && Object.keys(inner.properties ?? {}).length > 0) rows.push(...fields(p, path));
    else if (itemObj) rows.push(...fields(itemObj, `${path}[]`));
    else {
      const required = obj.required?.includes(name) ?? false;
      const def = p.default !== undefined ? code(JSON.stringify(p.default)) : required ? 'required' : 'optional';
      rows.push({ path, type: typeOf(p), def });
    }
  }
  return rows;
}

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(join(ROOT, dir), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const p = `${dir}/${e.name}`;
    if (e.isDirectory()) {
      if (e.name !== 'node_modules' && e.name !== 'test' && e.name !== '__tests__') walk(p, out);
    } else if (/\.tsx?$/.test(e.name) && !/\.(test|spec)\.tsx?$/.test(e.name)) out.push(p);
  }
  return out;
}

// ------------------------------------------------------------------------------------------ sections

/** Global settings (`GET/PUT /api/v1/settings`) with their defaults. */
function settings(): string {
  const rows = fields(jsonSchema(Settings)).map((f) => [code(f.path), code(f.type), f.def]);
  return table(['Setting', 'Type', 'Default'], rows);
}

/** Fields of a run's metrics row (`RunMetrics`). */
function runMetrics(): string {
  const rows = fields(jsonSchema(RunMetrics)).map((f) => [code(f.path), code(f.type)]);
  return table(['Field', 'Type'], rows);
}

/**
 * Auth per route, as control's `authenticate()` (packages/control/src/http/app.ts) applies it: public routes are
 * open, the agent transport takes an agent token, the supervisor hub a host credential, everything else a dashboard
 * session or an API token.
 */
function authOf(r: RouteDef): string {
  if (r.public) return 'none';
  if (r.tag === 'agent-transport') return 'agent token';
  if (r.tag === 'host-transport') return 'host credential';
  return 'session or API token';
}

function apiRoutes(): string {
  const routes = [...(API_ROUTES as readonly RouteDef[])].sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
  return table(
    ['Method', 'Path', 'Auth', 'Operation', 'Summary'],
    routes.map((r) => [code(r.method.toUpperCase()), code(r.path), authOf(r), code(r.operationId), r.summary]),
  );
}

/** Env vars the packages read: `process.env.X`, `env.X`, `env['X']`, `env:X` secret refs, `*_ENV = 'X'` constants. */
function envVars(): string {
  const READ = [
    /\b(?:process\.)?env\.([A-Z][A-Z0-9_]*)\b/g,
    /\benv\[\s*['"]([A-Z][A-Z0-9_]*)['"]\s*\]/g,
    /['"`]env:([A-Z][A-Z0-9_]*)['"`]/g,
    /\b[A-Z_]*ENV\s*=\s*['"]([A-Z][A-Z0-9_]*)['"]/g,
  ];
  const PREFIX = /\benv\[\s*`([A-Z][A-Z0-9_]*)\$\{/g;
  const found = new Map<string, { pkgs: Set<string>; files: Set<string> }>();
  const add = (name: string, pkg: string, file: string) => {
    const e = found.get(name) ?? { pkgs: new Set(), files: new Set() };
    e.pkgs.add(pkg);
    e.files.add(file);
    found.set(name, e);
  };
  // Comments mention variables they don't read (`env:NAME` in an example): drop them first. Keeps `://` in URLs.
  const strip = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  for (const pkg of ['control', 'agent', 'host']) {
    for (const file of walk(`packages/${pkg}/src`)) {
      const src = strip(read(file));
      for (const re of READ) for (const m of src.matchAll(re)) add(m[1]!, pkg, file);
      for (const m of src.matchAll(PREFIX)) add(`${m[1]}<NAME>`, pkg, file);
    }
  }
  // Default secret refs in the contract (`SecretRef.default('env:…')`): read by whoever loads that config.
  for (const file of walk('packages/shared/src')) {
    for (const m of strip(read(file)).matchAll(READ[2]!)) add(m[1]!, 'shared (default ref)', file);
    // Read at run time by shared code every component uses (the logger).
    for (const m of strip(read(file)).matchAll(READ[0]!)) add(m[1]!, 'shared (logger)', file);
  }
  const rows = [...found.keys()].sort().map((name) => {
    const e = found.get(name)!;
    const files = [...e.files].sort().map((f) => `[${f.replace(/^packages\//, '')}](../../${f})`);
    return [code(name), [...e.pkgs].sort().join(', '), files.join('<br>')];
  });
  return table(['Variable', 'Read by', 'Where'], rows);
}

/** CLI usage lines, taken from the help text each command prints. */
function cli(): string {
  const sources: { file: string; line: RegExp }[] = [
    { file: 'packages/agent/src/cli.ts', line: /^\s+(roverqa-agent [a-z].*)$/gm },
    { file: 'packages/host/src/cli.ts', line: /^\s+(roverqa-host(?: .*)?)$/gm },
    { file: 'packages/control/src/cli/start.ts', line: /Usage: (control [a-z-]+.*?)['"]\)/g },
    { file: 'packages/control/src/cli/seed.ts', line: /Usage: (control [a-z-]+.*?)['"]\)/g },
    { file: 'packages/control/src/cli/rebuild-map.ts', line: /Usage: (control [a-z-]+.*?)['"]\)/g },
  ];
  const rows: string[][] = [];
  for (const { file, line } of sources) {
    const src = read(file);
    const before = rows.length;
    for (const m of src.matchAll(line)) {
      const usage = m[1]!.trim();
      const [bin, sub = ''] = usage.split(/\s+/);
      const command = sub && !sub.startsWith('[') && !sub.startsWith('-') ? `${bin} ${sub}` : bin!;
      const flags = [...usage.matchAll(/--[a-z][a-z-]*/g)].map((f) => f[0]);
      rows.push([
        code(command),
        flags.length ? flags.map(code).join(' ') : '—',
        code(usage),
        `[${rel(join(ROOT, file)).replace(/^packages\//, '')}](../../${file})`,
      ]);
    }
    if (rows.length === before) throw new Error(`no usage line found in ${file}: did its help text change?`);
  }
  rows.sort((a, b) => a[0]!.localeCompare(b[0]!));
  return table(['Command', 'Flags', 'Usage', 'Source'], rows);
}

// ---- health checks

/** `${expr}` in a fix template → `<EXPR>`: the last property name, in UPPER_SNAKE case. */
function placeholder(expr: string, consts: Map<string, string>): string {
  const e = expr.trim();
  if (consts.has(e)) return consts.get(e)!;
  const chain = e.match(/^[\w$.!?[\]]+/)?.[0] ?? e;
  const last =
    chain
      .replace(/\[\d+\]|!|\?/g, '')
      .split('.')
      .pop() ?? 'VALUE';
  return `<${last.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase()}>`;
}

/** String and template literals in a code span, with `${…}` turned into placeholders. */
function literals(span: string, consts: Map<string, string>, fns: Map<string, { param: string; body: string }>): string[] {
  const out: string[] = [];
  // Drop method-call arguments (`.replace('a', 'b')`): they edit a hint, they aren't one.
  const s = span
    .replace(/\.\w+\((?:[^()]|\([^()]*\))*\)/g, '')
    // 'text: ' + CONST → one hint.
    .replace(/'((?:[^'\\]|\\.)*)'\s*\+\s*([A-Z][A-Z0-9_]+)\b/g, (all, a: string, c: string) =>
      consts.has(c) ? `'${a}${consts.get(c)}'` : all,
    );
  const re = /'((?:[^'\\]|\\.)*)'|`((?:[^`\\]|\\.)*)`|\b([A-Z][A-Z0-9_]*)\(([^)]*)\)|\b([A-Z][A-Z0-9_]+)\b/g;
  for (const m of s.matchAll(re)) {
    if (m[1] !== undefined) out.push(m[1]);
    else if (m[2] !== undefined) out.push(m[2].replace(/\$\{([^}]*)\}/g, (_, x: string) => placeholder(x, consts)));
    else if (m[3] && fns.has(m[3])) {
      const f = fns.get(m[3])!;
      out.push(
        f.body.replace(/\$\{([^}]*)\}/g, (_, x: string) => (x.trim() === f.param ? `<${f.param.toUpperCase()}>` : placeholder(x, consts))),
      );
    } else if (m[5] && consts.has(m[5])) out.push(consts.get(m[5])!);
  }
  return out;
}

/** Fix hints per check function in checks.ts: the literals assigned to `fix` (or a `…Fix` variable). */
function fixHints(): Map<string, string[]> {
  const src = read('packages/control/src/health/checks.ts');
  const consts = new Map<string, string>();
  for (const m of src.matchAll(/^(?:export )?const ([A-Z][A-Z0-9_]*)\s*=\s*(?:'((?:[^'\\]|\\.)*)'|([\d_]+));/gm))
    consts.set(m[1]!, m[2] ?? m[3]!.replaceAll('_', ''));
  const fns = new Map<string, { param: string; body: string }>();
  for (const m of src.matchAll(/^const ([A-Z][A-Z0-9_]*)\s*=\s*\((\w+)(?::[^)]*)?\)\s*=>\s*`([^`]*)`/gm))
    fns.set(m[1]!, { param: m[2]!, body: m[3]! });

  const hints = new Map<string, string[]>();
  const starts = [...src.matchAll(/^export (?:async )?function (check\w+)/gm)];
  starts.forEach((m, i) => {
    const body = src.slice(m.index, starts[i + 1]?.index ?? src.length);
    const found: string[] = [];
    // `fix: …,` / `fix = …;` / `fix ??= …;` / `const resetFix = …;` up to the end of the expression.
    for (const a of body.matchAll(/\b\w*[fF]ix\b\s*(?::|\?\?=|=)(?!=)\s*([\s\S]*?)(?:,\s*\n|,\s*\}|;|\s\}|\n\s*\})/g))
      found.push(...literals(a[1]!, consts, fns));
    // A hint is a sentence or a command: skip bare tokens such as a platform name in a condition.
    hints.set(m[1]!, [...new Set(found.filter((h) => h.trim().includes(' ')))]);
  });
  return hints;
}

/** Health checks from control's registry (`HealthService.defs()`), with one sample endpoint and project. */
function healthChecks(): string {
  const stubSettings = { get: () => ({ vision_endpoints: [{ id: '<ENDPOINT_ID>', name: '<ENDPOINT_NAME>' }] }) };
  const stubStore = { projects: () => [{ id: '<PROJECT_ID>', name: '<PROJECT_NAME>', github: { repo: '<OWNER>/<REPO>' } }] };
  const stubBus = { tap: () => () => {} };
  // biome-ignore lint/suspicious/noExplicitAny: defs() only reads settings and projects; the bus and secrets are only hooked.
  const svc = new HealthService({ settings: stubSettings, secrets: {} } as any, stubStore as any, stubBus as any);
  const fnOf = (run: string) => run.match(/\b(check\w+)\(/)?.[1] ?? null;
  const hints = fixHints();
  const rows = svc.defs().map((d) => {
    const fn = fnOf(d.run.toString());
    const fixes = fn ? (hints.get(fn) ?? []) : [];
    return [code(d.name), code(d.id), code(d.kind), fn ? code(fn) : '—', fixes.length ? fixes.map(code).join('<br>') : '—'];
  });
  return table(['Check', 'id', 'Kind', 'Function', 'Fix hints (when warn or fail)'], rows);
}

// ------------------------------------------------------------------------------------------ regions

const REGIONS: { file: string; name: string; render: () => string }[] = [
  { file: 'docs/reference/settings.md', name: 'settings', render: settings },
  { file: 'docs/reference/settings.md', name: 'health-checks', render: healthChecks },
  { file: 'docs/reference/settings.md', name: 'run-metrics', render: runMetrics },
  { file: 'docs/reference/api.md', name: 'api-routes', render: apiRoutes },
  { file: 'docs/reference/commands.md', name: 'cli', render: cli },
  { file: 'docs/reference/commands.md', name: 'env', render: envVars },
];

const check = process.argv.includes('--check');
const files = new Map<string, string>();
for (const r of REGIONS) files.set(r.file, files.get(r.file) ?? read(r.file));

const stale: string[] = [];
for (const r of REGIONS) {
  const start = `<!-- generated:${r.name}:start -->`;
  const end = `<!-- generated:${r.name}:end -->`;
  const text = files.get(r.file)!;
  const a = text.indexOf(start);
  const b = text.indexOf(end);
  if (a < 0 || b < a) throw new Error(`${r.file}: missing region markers ${start} … ${end}`);
  const body = `${start}\n<!-- Generated by \`pnpm docs:gen\` from the code. Don't edit by hand. -->\n\n${r.render()}\n\n${end}`;
  const next = text.slice(0, a) + body + text.slice(b + end.length);
  if (next !== text) stale.push(`${r.file} (${r.name})`);
  files.set(r.file, next);
}

// Whole generated pages: their source is a directory of files, not the code.
const decisions = loadDecisions(join(ROOT, 'docs/reference/decisions'));
const problems = decisionProblems(decisions);
if (problems.length) {
  console.error(`Decision files have problems (docs/reference/decisions/):\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  process.exit(1);
}
const DECISIONS_PAGE = 'docs/reference/decisions.md';
const page = renderDecisions(decisions.map((d) => d.decision));
if (page !== read(DECISIONS_PAGE)) stale.push(`${DECISIONS_PAGE} (from docs/reference/decisions/*.md)`);
files.set(DECISIONS_PAGE, page);

if (check) {
  if (stale.length) {
    console.error(
      `Generated docs are out of date:\n${stale.map((s) => `  - ${s}`).join('\n')}\n\nRun pnpm docs:gen and commit the result.`,
    );
    process.exit(1);
  }
  console.log('Generated docs are up to date.');
} else {
  for (const [file, text] of files) writeFileSync(join(ROOT, file), text);
  console.log(stale.length ? `Updated:\n${stale.map((s) => `  - ${s}`).join('\n')}` : 'Generated docs were already up to date.');
}
