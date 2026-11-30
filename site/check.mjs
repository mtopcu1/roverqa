// Checks the built site (bash site/build.sh first): every internal link and asset resolves, every #fragment exists,
// and nothing loads from another origin (no CDN, fonts, analytics or embeds). Node built-ins only.
// Usage (bash, repo root): node site/check.mjs [OUT_DIR]   (default: dist/site)
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const out = resolve(process.argv[2] ?? 'dist/site');
const errors = [];
const fail = (file, msg) => errors.push(`${relative(out, file) || file}: ${msg}`);

function files(dir) {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
}

// Attributes that make the browser fetch something on page load.
const LOADING = /<(script|img|source|video|audio|iframe|embed|object|link)\b[^>]*>/gi;
const ATTR = /\s(href|src|poster|srcset|data)\s*=\s*"([^"]*)"/gi;
const ANCHOR = /<a\b[^>]*\shref\s*=\s*"([^"]*)"/gi;
const ID = /\sid\s*=\s*"([^"]*)"/gi;

function checkLocal(file, url, fromRoot) {
  const path = url.split('#')[0].split('?')[0];
  if (!path) return;
  const target = path.startsWith('/') ? join(out, path) : join(fromRoot ? out : dirname(file), path);
  const resolved = target.endsWith('/') || (existsSync(target) && statSync(target).isDirectory()) ? join(target, 'index.html') : target;
  if (!existsSync(resolved)) fail(file, `missing ${url}`);
}

const all = files(out);
for (const file of all.filter((f) => f.endsWith('.html'))) {
  const html = readFileSync(file, 'utf8');
  const ids = new Set([...html.matchAll(ID)].map((m) => m[1]));

  for (const [tag, name] of [...html.matchAll(LOADING)].map((m) => [m[0], m[1].toLowerCase()])) {
    for (const [, attr, value] of tag.matchAll(ATTR)) {
      // <link rel="canonical"> only names a URL; nothing is fetched.
      if (name === 'link' && /rel="canonical"/.test(tag)) continue;
      const urls = attr === 'srcset' ? value.split(',').map((s) => s.trim().split(/\s+/)[0]) : [value];
      for (const url of urls) {
        if (/^(https?:)?\/\//i.test(url)) fail(file, `loads from another origin: <${name} ${attr}="${url}">`);
        else checkLocal(file, url);
      }
    }
  }

  for (const [, href] of html.matchAll(ANCHOR)) {
    if (/^(https?:|mailto:)/i.test(href)) continue;
    if (href.startsWith('#')) {
      if (href.length > 1 && !ids.has(href.slice(1))) fail(file, `no element with id ${href}`);
      continue;
    }
    checkLocal(file, href);
  }
}

for (const file of all.filter((f) => f.endsWith('.css'))) {
  for (const [, url] of readFileSync(file, 'utf8').matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)) {
    if (/^(https?:)?\/\//i.test(url)) fail(file, `loads from another origin: ${url}`);
    else if (!url.startsWith('data:')) checkLocal(file, url);
  }
}

for (const file of all.filter((f) => f.endsWith('.webmanifest'))) {
  for (const icon of JSON.parse(readFileSync(file, 'utf8')).icons ?? []) checkLocal(file, icon.src, true);
}

for (const required of ['index.html', '404.html', 'CNAME', 'robots.txt', 'sitemap.xml', 'fonts/OFL.txt']) {
  if (!existsSync(join(out, required))) fail(out, `missing ${required}`);
}

if (errors.length) {
  for (const e of errors) console.error(`::error::${e}`);
  console.error(`${errors.length} problem(s) in ${out}`);
  process.exit(1);
}
console.log(`ok: ${all.length} files, every internal link and asset resolves, nothing loads from another origin`);
