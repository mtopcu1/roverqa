// Renders the brand PNGs from the SVGs in public/ (favicon, app icons) and the social preview card
// (docs/assets/brand/social-preview.png, 1280×640). Commit the PNGs it writes; nothing else makes them.
// Run: pnpm --filter @roverqa/dashboard brand:png   (needs Playwright's Chromium, or set CHROMIUM_PATH)
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const PUBLIC = here('../public/');
const DOCS_BRAND = here('../../../docs/assets/brand/');
const FONTS = here('../node_modules/geist/dist/fonts/');

const BG = '#0E1014';

/** [source svg in public/, output path, size in px, background or null for transparent] */
const ICONS = [
  ['rover-favicon.svg', `${PUBLIC}favicon-32.png`, 32, null],
  // iOS rounds the corners itself and shows transparency as black: render on a full-bleed background.
  ['rover-app-icon.svg', `${PUBLIC}apple-touch-icon.png`, 180, BG],
  ['rover-app-icon.svg', `${PUBLIC}icon-192.png`, 192, null],
  ['rover-app-icon.svg', `${PUBLIC}icon-512.png`, 512, null],
];

const page = (body, css = '') => `<!doctype html><html><head><style>
  html, body { margin: 0; padding: 0; }
  ${css}
</style></head><body>${body}</body></html>`;

/** The social preview card (1280×640): lockup, tagline, sub-line. Fonts load from the geist package. */
function socialPreview() {
  const mark = readFileSync(`${PUBLIC}rover-mark-mint-on-dark.svg`, 'utf8').replace('<svg ', '<svg class="mark" ');
  const font = (file) => `url(data:font/ttf;base64,${readFileSync(`${FONTS}${file}`).toString('base64')})`;
  const css = `
    @font-face { font-family: Geist; src: ${font('geist-sans/Geist-Bold.ttf')}; font-weight: 700; }
    @font-face { font-family: Geist; src: ${font('geist-sans/Geist-Regular.ttf')}; font-weight: 400; }
    @font-face { font-family: "Geist Mono"; src: ${font('geist-mono/GeistMono-Regular.ttf')}; font-weight: 400; }
    body { width: 1280px; height: 640px; background: ${BG}; color: #E7E9EE; font-family: Geist;
      display: flex; flex-direction: column; align-items: center; justify-content: center; }
    .lockup { display: flex; align-items: center; gap: 28px; }
    .mark { width: 150px; height: 150px; }
    .word { font-size: 120px; line-height: 1; }
    .rover { font-weight: 700; letter-spacing: -0.03em; }
    .qa { font-family: "Geist Mono"; font-weight: 400; color: #6B7282; margin-left: 0.12em; }
    .tagline { margin-top: 56px; font-size: 40px; font-weight: 400; }
    .sub { margin-top: 18px; font-family: "Geist Mono"; font-size: 26px; color: #9AA1B0; }
    .dot { color: #4ADE9B; }`;
  const body = `
    <div class="lockup">${mark}<div class="word"><span class="rover">rover</span><span class="qa">QA</span></div></div>
    <div class="tagline">An AI that explores your app and files the bugs it finds.</div>
    <div class="sub">open source <span class="dot">·</span> vision-only <span class="dot">·</span> runs on your own GPU</div>`;
  return page(body, css);
}

// CHROMIUM_PATH: use another Chromium binary when Playwright's own isn't installed.
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
try {
  for (const [src, out, size, bg] of ICONS) {
    const svg = readFileSync(`${PUBLIC}${src}`, 'utf8').replace(/width="64" height="64"/, `width="${size}" height="${size}"`);
    const p = await browser.newPage({ viewport: { width: size, height: size }, deviceScaleFactor: 1 });
    await p.setContent(page(svg, `body { background: ${bg ?? 'transparent'}; } svg { display: block; }`));
    writeFileSync(out, await p.screenshot({ omitBackground: !bg }));
    await p.close();
    console.log(`wrote ${out}`);
  }
  const p = await browser.newPage({ viewport: { width: 1280, height: 640 }, deviceScaleFactor: 1 });
  await p.setContent(socialPreview());
  await p.evaluate(() => document.fonts.ready);
  const out = `${DOCS_BRAND}social-preview.png`;
  writeFileSync(out, await p.screenshot());
  console.log(`wrote ${out}`);
} finally {
  await browser.close();
}
