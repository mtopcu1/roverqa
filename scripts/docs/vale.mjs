#!/usr/bin/env node
// Runs Vale (prose linter, config in .vale.ini) on the docs.
//
// Downloads a pinned Vale release once into node_modules/.cache/vale, checks its SHA-256, and runs it.
// Set VALE_BIN to use a Vale binary you installed yourself.
// Exit code 1 when Vale reports an error; warnings and suggestions are printed (and annotated on GitHub) only.
//
// Usage: node scripts/docs/vale.mjs [files or dirs...]   (default: README.md CONTRIBUTING.md docs)

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const VERSION = '3.27.0';
// From https://github.com/errata-ai/vale/releases/download/v3.27.0/vale_3.27.0_checksums.txt
const ASSETS = {
  'linux-x64': ['Linux_64-bit.tar.gz', 'c80d62f6bce87b81843ac5b512a26e63213927b957adba0a64fc594570da2000'],
  'linux-arm64': ['Linux_arm64.tar.gz', 'dcaee812fd892c5750702d16ed348a1f7113be57c73cf36fe9e016c789cae6e2'],
  'darwin-x64': ['macOS_64-bit.tar.gz', '0288ab603ee6d67240ac5b97e67b0915efcfc28bb33f212a885110a2a5a6e2bc'],
  'darwin-arm64': ['macOS_arm64.tar.gz', '91bcd6352a832e5995a61dde73ee6367c5006669c6efa4091e0404ec8d7dd7e3'],
  'win32-x64': ['Windows_64-bit.zip', '26e61cc58ac4180866d068dc2325d2625560c8cc518de7e7b5523211a5ab0cbc'],
  'win32-arm64': ['Windows_arm64.zip', '61fcda27c55f14c89b35b00c19cc5bef896142707adbfbaf194ed020f8516a35'],
};
const DEFAULT_TARGETS = ['README.md', 'CONTRIBUTING.md', 'docs'];

const root = process.cwd();

async function valeBinary() {
  if (process.env.VALE_BIN) return process.env.VALE_BIN;
  const key = `${process.platform}-${process.arch}`;
  const asset = ASSETS[key];
  if (!asset) throw new Error(`No pinned Vale build for ${key}. Install Vale ${VERSION} and set VALE_BIN.`);
  const [suffix, sha256] = asset;
  const dir = join(root, 'node_modules', '.cache', 'vale', VERSION);
  const bin = join(dir, process.platform === 'win32' ? 'vale.exe' : 'vale');
  if (existsSync(bin)) return bin;

  const file = `vale_${VERSION}_${suffix}`;
  const url = `https://github.com/errata-ai/vale/releases/download/v${VERSION}/${file}`;
  console.error(`Downloading Vale ${VERSION} (${file})…`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Download failed: ${res.status} ${url}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== sha256) throw new Error(`Checksum mismatch for ${file}: expected ${sha256}, got ${actual}`);

  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const archive = join(dir, file);
  writeFileSync(archive, bytes);
  // bsdtar (macOS, Windows 10+) and GNU tar both read .tar.gz; bsdtar also reads .zip.
  execFileSync('tar', ['-xf', archive, '-C', dir], { stdio: 'inherit' });
  rmSync(archive);
  if (!existsSync(bin)) throw new Error(`Vale binary not found after extracting ${file}`);
  return bin;
}

/** GitHub Actions workflow command, escaped per the runner's rules. */
function annotate(level, file, line, col, title, message) {
  const esc = (s) => s.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
  const prop = (s) => esc(s).replaceAll(':', '%3A').replaceAll(',', '%2C');
  const kind = level === 'error' ? 'error' : level === 'warning' ? 'warning' : 'notice';
  console.log(`::${kind} file=${prop(file)},line=${line},col=${col},title=${prop(title)}::${esc(message)}`);
}

const bin = await valeBinary();
const targets = process.argv.slice(2).length > 0 ? process.argv.slice(2) : DEFAULT_TARGETS;
const run = spawnSync(bin, ['--output=JSON', '--no-exit', ...targets], { encoding: 'utf8', maxBuffer: 64 << 20 });
if (run.error) throw run.error;
if (run.status !== 0) {
  process.stderr.write(run.stderr);
  process.exit(run.status ?? 1);
}

/** @type {Record<string, {Line: number, Span: [number, number], Check: string, Message: string, Severity: string}[]>} */
const report = JSON.parse(run.stdout || '{}');
const counts = { error: 0, warning: 0, suggestion: 0 };
const inActions = process.env.GITHUB_ACTIONS === 'true';
for (const file of Object.keys(report).sort()) {
  const rel = relative(root, file) || file;
  for (const a of report[file]) {
    counts[a.Severity] = (counts[a.Severity] ?? 0) + 1;
    console.log(`${rel}:${a.Line}:${a.Span[0]} ${a.Severity} ${a.Check} ${a.Message}`);
    if (inActions) annotate(a.Severity, rel, a.Line, a.Span[0], a.Check, a.Message);
  }
}
console.log(`Vale ${VERSION}: ${counts.error} errors, ${counts.warning} warnings, ${counts.suggestion} suggestions.`);
if (counts.error > 0) {
  console.log('Errors fail the build. Fix the wording, or see docs/STYLE.md#check-the-docs for the rules.');
  process.exit(1);
}
