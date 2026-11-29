#!/usr/bin/env node
// Size gate (a ratchet): production files over 800 lines and functions over 100 lines, in packages/*/src.
// scripts/ci/baselines/size.json lists the offenders that existed with their sizes. A new offender fails, and so does
// a listed one that grew. Shrinking or fixing one passes; lower the baseline with --update to keep the gain.
//
// A function is any function, method or arrow function, counted from its first to its last line (nested functions
// included, as ESLint's max-lines-per-function does). It is named by its place in the file: `outer > inner`, a method
// as `Class.method`, a callback as `callee(…)`. An offender that moves to another file under the same name (a split)
// is matched to its baseline entry, so moving code is not a new offender.
//
// Usage: node scripts/ci/size.mjs [--update]
import { readFileSync, writeFileSync } from 'node:fs';
import { parseFile, sourceFiles, walk } from './lib/source.mjs';

export const LIMITS = { fileLines: 800, functionLines: 100 };
const BASELINE = 'scripts/ci/baselines/size.json';
const inActions = process.env.GITHUB_ACTIONS === 'true';

const FUNCTION = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
  'ObjectMethod',
  'ClassMethod',
  'ClassPrivateMethod',
]);

const keyName = (k) =>
  !k ? null : k.type === 'Identifier' ? k.name : k.type === 'PrivateName' ? `#${k.id.name}` : 'value' in k ? String(k.value) : null;

function calleeName(c) {
  if (c.type === 'Identifier') return c.name;
  if (c.type === 'MemberExpression' && !c.computed) return `${calleeName(c.object) ?? '…'}.${keyName(c.property)}`;
  return null;
}

/** The name a function gets from where it is written. */
function ownName(node, parent) {
  if (node.id?.name) return node.id.name;
  if (node.key) return keyName(node.key) ?? '<computed>';
  if (!parent) return '<anonymous>';
  switch (parent.type) {
    case 'VariableDeclarator':
      return parent.id.type === 'Identifier' ? parent.id.name : '<destructured>';
    case 'ObjectProperty':
    case 'ClassProperty':
    case 'ClassPrivateProperty':
      return keyName(parent.key) ?? '<computed>';
    case 'AssignmentExpression':
      return parent.left.type === 'MemberExpression'
        ? (keyName(parent.left.property) ?? '<computed>')
        : (calleeName(parent.left) ?? '<assigned>');
    case 'CallExpression':
    case 'NewExpression':
      return `${calleeName(parent.callee) ?? '<call>'}(…)`;
    case 'ExportDefaultDeclaration':
      return 'default';
    default:
      return '<anonymous>';
  }
}

/** Lines of the file and of every function in it, functions by qualified name. */
export function measureSource(file, text) {
  const ast = parseFile(file, text);
  const functions = [];
  const names = new Map(); // node → qualified name
  const seen = new Map(); // qualified name → count, for duplicates
  walk(ast.program, (node, parent, ancestors) => {
    if (!FUNCTION.has(node.type)) return;
    const outer = [...ancestors].reverse().find((a) => names.has(a));
    const cls = [...ancestors].reverse().find((a) => a.type === 'ClassDeclaration' || a.type === 'ClassExpression');
    let own = ownName(node, parent);
    if ((node.type === 'ClassMethod' || node.type === 'ClassPrivateMethod') && cls?.id?.name) own = `${cls.id.name}.${own}`;
    let name = outer ? `${names.get(outer)} > ${own}` : own;
    const n = (seen.get(name) ?? 0) + 1;
    seen.set(name, n);
    if (n > 1) name = `${name} #${n}`;
    names.set(node, name);
    functions.push({ name, lines: node.loc.end.line - node.loc.start.line + 1, line: node.loc.start.line });
  });
  return { lines: text.split('\n').length - (text.endsWith('\n') ? 1 : 0), functions };
}

/** Offenders in the whole tree: `{ files: {path: lines}, functions: {"path :: name": lines} }`. */
export function measure(files = sourceFiles(), read = (f) => readFileSync(f, 'utf8')) {
  const out = { files: {}, functions: {} };
  const where = {};
  for (const file of files) {
    const m = measureSource(file, read(file));
    if (m.lines > LIMITS.fileLines) out.files[file] = m.lines;
    for (const f of m.functions)
      if (f.lines > LIMITS.functionLines) {
        out.functions[`${file} :: ${f.name}`] = f.lines;
        where[`${file} :: ${f.name}`] = `${file}:${f.line}`;
      }
  }
  return { ...out, where };
}

/** A function's name without its file and duplicate number (`#2`), to match code that moved. */
const fnName = (key) => key.slice(key.indexOf(' :: ') + 4).replace(/ #\d+$/, '');
const baseName = (path) => path.slice(path.lastIndexOf('/') + 1);

/**
 * What got worse than the baseline. An entry that is gone from the code covers one new entry of the same name
 * (function) or file name (file) that is no larger: the code moved.
 */
export function compare(base, now) {
  const worse = [];
  for (const [kind, limit, sameThing] of [
    ['files', LIMITS.fileLines, (a, b) => baseName(a) === baseName(b)],
    ['functions', LIMITS.functionLines, (a, b) => fnName(a) === fnName(b)],
  ]) {
    const gone = Object.keys(base[kind]).filter((k) => !(k in now[kind]));
    for (const [key, size] of Object.entries(now[kind])) {
      const was = base[kind][key];
      if (was !== undefined) {
        if (size > was) worse.push({ kind, key, size, message: `${key}: ${size} lines, was ${was} (limit ${limit})` });
        continue;
      }
      const moved = gone.findIndex((g) => sameThing(g, key) && base[kind][g] >= size);
      if (moved >= 0) {
        gone.splice(moved, 1);
        continue;
      }
      worse.push({ kind, key, size, message: `${key}: ${size} lines, over the limit of ${limit}` });
    }
  }
  return worse;
}

const sorted = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));

if (import.meta.url === `file://${process.argv[1]}`) {
  const now = measure();
  if (process.argv.includes('--update')) {
    const out = { limits: LIMITS, files: sorted(now.files), functions: sorted(now.functions) };
    writeFileSync(BASELINE, `${JSON.stringify(out, null, 2)}\n`);
    console.log(`baseline written: ${BASELINE} (${Object.keys(now.files).length} files, ${Object.keys(now.functions).length} functions)`);
    process.exit(0);
  }
  const base = JSON.parse(readFileSync(BASELINE, 'utf8'));
  const worse = compare(base, now);
  for (const w of worse) {
    const loc = w.kind === 'files' ? w.key : now.where[w.key];
    const [file, line] = loc.split(':');
    console.log(inActions ? `::error file=${file},line=${line ?? 1},title=size::${w.message}` : `size: ${w.message}`);
  }
  const better = [...Object.keys(base.files), ...Object.keys(base.functions)].filter(
    (k) => (now.files[k] ?? now.functions[k] ?? 0) < (base.files[k] ?? base.functions[k]),
  ).length;
  if (worse.length) {
    console.log('Split the file or function. Only if it must stay this size: node scripts/ci/size.mjs --update');
    process.exit(1);
  }
  if (better)
    console.log(`${better} offender(s) shrank or went away: run node scripts/ci/size.mjs --update and commit ${BASELINE} to keep it.`);
  console.log(
    `size: ${Object.keys(now.files).length} files over ${LIMITS.fileLines} lines, ${Object.keys(now.functions).length} functions over ${LIMITS.functionLines} lines; none new or grown`,
  );
}
