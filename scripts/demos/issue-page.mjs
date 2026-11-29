// Renders a filed GitHub issue as a GitHub-style page for the demo stills and clips, so a private repo works too:
// GitHub renders the Markdown (`gh api /markdown`), evidence images are downloaded with your gh login and inlined.
// Input: DEMO_ISSUE_URL=https://github.com/<OWNER>/<REPO>/issues/<N> (needs `gh auth login`).
// With DEMO_FIXTURES=1 and no DEMO_ISSUE_URL it renders a built-in sample issue instead (dry runs, no GitHub).
import { execFileSync } from 'node:child_process';

const gh = (args, opts = {}) => execFileSync('gh', args, { maxBuffer: 64 << 20, ...opts });
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

/** Downloads an image URL from the issue's repo (raw or blob URL on the evidence branch) as a data URI. */
function inline(url, repo) {
  const m =
    url.match(/raw\.githubusercontent\.com\/([^/]+\/[^/]+)\/([^/]+)\/([^?#]+)/) ??
    url.match(/github\.com\/([^/]+\/[^/]+)\/(?:raw|blob)\/([^/]+)\/([^?#]+)/);
  if (!m || m[1].toLowerCase() !== repo.toLowerCase()) return null;
  const bytes = gh(['api', `repos/${m[1]}/contents/${m[3]}?ref=${m[2]}`, '-H', 'Accept: application/vnd.github.raw']);
  const type = m[3].endsWith('.jpg') || m[3].endsWith('.jpeg') ? 'image/jpeg' : 'image/png';
  return `data:${type};base64,${bytes.toString('base64')}`;
}

/** Scrolls an issue page so the Expected/Actual section and the evidence sit under the sticky title bar. */
export async function scrollToEvidence(page, { smooth = false, frame } = {}) {
  const target = await page.evaluate(() => {
    const h = [...document.querySelectorAll('.cbody h3')].find((x) => /Expected/.test(x.textContent));
    return h ? h.getBoundingClientRect().top + scrollY - 76 : 0;
  });
  if (!smooth) return page.evaluate((y) => scrollTo(0, y), target);
  const start = await page.evaluate(() => scrollY);
  const n = 36;
  for (let i = 1; i <= n; i++) {
    const t = i / n;
    const e = t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
    await page.evaluate((y) => scrollTo(0, y), start + (target - start) * e);
    await frame();
  }
}

/** A sample issue in Rover's format for dry runs: no GitHub, no evidence images. */
function sampleIssue() {
  const html = `<p><strong>Summary:</strong> Filtering tasks by an existing label shows "No tasks match".</p>
  <h3>Steps to reproduce</h3><ol><li>Sign in with the test account</li><li>Click <strong>Tasks</strong> in the sidebar</li>
  <li>Pick the label <code>bug</code> in the filter</li></ol>
  <h3>Expected / Actual</h3><table><tr><th>Expected</th><th>Actual</th></tr>
  <tr><td>The tasks with that label</td><td>"No tasks match"</td></tr></table>
  <details><summary>Evidence</summary><p>Screenshots of each step.</p></details>`;
  return {
    repo: 'example-org/taskboard',
    num: '42',
    html,
    labels: [{ name: 'rover-qa', color: '3fb950' }],
    issue: {
      title: 'Filtering tasks by an existing label shows "No tasks match"',
      user: { login: 'rover-qa[bot]' },
      created_at: new Date().toISOString(),
      comments: 0,
    },
  };
}

export function issuePage(url = process.env.DEMO_ISSUE_URL) {
  if (!url && process.env.DEMO_FIXTURES === '1') return render(sampleIssue());
  const m = url?.match(/github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)/);
  if (!m) throw new Error('set DEMO_ISSUE_URL to https://github.com/<OWNER>/<REPO>/issues/<N>');
  const [, repo, num] = m;
  const issue = JSON.parse(gh(['api', `repos/${repo}/issues/${num}`]).toString());
  const markdown = issue.body ?? '';
  let html = gh(['api', '/markdown', '-f', `text=${markdown}`, '-f', 'mode=gfm', '-f', `context=${repo}`]).toString();
  // GitHub may proxy images (camo) and keep the original in data-canonical-src; inline both forms.
  const urls = new Set([...markdown.matchAll(/https:\/\/[^\s)"'<>]+\.(?:png|jpe?g)/gi)].map((x) => x[0]));
  for (const u of urls) {
    const data = inline(u, repo);
    if (!data) continue;
    html = html.replace(/<img([^>]*?)src="([^"]+)"([^>]*?)data-canonical-src="([^"]+)"/g, (all, a, _src, b, canon) =>
      canon === u ? `<img${a}src="${data}"${b}` : all,
    );
    html = html.split(`src="${u}"`).join(`src="${data}"`);
  }
  return render({ repo, num, html, labels: issue.labels ?? [], issue });
}

function render({ repo, num, html: body, labels: issueLabels, issue }) {
  const html = body.replace(/<details>(\s*<summary>(?:(?!<\/summary>).)*Evidence)/s, '<details open>$1');
  const labels = issueLabels.map((l) => `<span class="label" style="--c:#${l.color}">${esc(l.name)}</span>`).join('');
  const date = new Date(issue.created_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  return `<!doctype html><html><head><meta charset="utf-8"><style>
  body{margin:0;background:#0d1117;color:#e6edf3;font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","Noto Sans",Helvetica,Arial,sans-serif}
  .top{height:62px;background:#010409;border-bottom:1px solid #30363d;display:flex;align-items:center;padding:0 32px;gap:12px;color:#e6edf3}
  .top b{font-weight:600}.top .sep{color:#7d8590}
  .wrap{max-width:1180px;margin:0 auto;padding:28px 32px}
  h1{font-size:32px;font-weight:400;margin:0 0 10px}h1 .num{color:#7d8590;font-weight:300}
  .state{display:inline-flex;align-items:center;gap:6px;background:#238636;color:#fff;border-radius:2em;padding:5px 12px;font-weight:500}
  .meta{display:flex;align-items:center;gap:10px;color:#7d8590;padding-bottom:18px;border-bottom:1px solid #30363d}
  .meta b{color:#e6edf3;font-weight:600}
  .grid{display:grid;grid-template-columns:1fr 260px;gap:28px;margin-top:22px}
  .comment{border:1px solid #30363d;border-radius:6px;overflow:hidden}
  .chead{background:#161b22;border-bottom:1px solid #30363d;padding:10px 16px;color:#7d8590}.chead b{color:#e6edf3}
  .cbody{padding:16px 20px}
  .cbody h1,.cbody h2,.cbody h3{border-bottom:1px solid #30363d;padding-bottom:.3em;font-weight:600;margin:20px 0 12px;font-size:20px}
  .cbody h3{font-size:16px;border:0}
  .cbody a{color:#4493f8;text-decoration:none}.cbody code{background:#6e768166;border-radius:6px;padding:.2em .4em;font:12px ui-monospace,SFMono-Regular,Menlo,monospace}
  .cbody pre{background:#161b22;border-radius:6px;padding:14px;overflow:auto}.cbody pre code{background:none;padding:0}
  .cbody img{max-width:100%;border-radius:6px;border:1px solid #30363d}
  .cbody table{border-collapse:collapse}.cbody td,.cbody th{border:1px solid #30363d;padding:6px 13px}
  .cbody details summary{cursor:pointer;color:#7d8590}
  .cbody td img{max-width:220px!important;display:block}.cbody p img{max-width:700px!important}
  .sticky{position:fixed;top:0;left:0;right:0;height:56px;background:#0d1117;border-bottom:1px solid #30363d;display:flex;align-items:center;
    gap:10px;padding:0 calc((100vw - 1180px)/2 + 32px);opacity:0;transition:opacity .15s;z-index:5;font-weight:600}
  .sticky .state{padding:3px 10px;font-size:12px}.sticky .num{color:#7d8590;font-weight:400}
  body.scrolled .sticky{opacity:1}
  .side h4{font-size:12px;color:#7d8590;margin:0 0 8px;font-weight:600}.side div{padding-bottom:16px;border-bottom:1px solid #30363d;margin-bottom:16px}
  .label{display:inline-block;padding:0 10px;margin:0 4px 4px 0;border-radius:2em;font-size:12px;font-weight:500;line-height:22px;
    color:color-mix(in srgb,var(--c) 70%,white);background:color-mix(in srgb,var(--c) 22%,transparent);border:1px solid color-mix(in srgb,var(--c) 45%,transparent)}
  </style></head><body>
  <div class="top"><svg height="32" viewBox="0 0 16 16" width="32" fill="#e6edf3"><path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z"/></svg>
  <span>${esc(repo.split('/')[0])}</span><span class="sep">/</span><b>${esc(repo.split('/')[1])}</b></div>
  <div class="sticky"><span class="state">● Open</span><span>${esc(issue.title)} <span class="num">#${num}</span></span></div>
  <script>addEventListener('scroll', () => document.body.classList.toggle('scrolled', scrollY > 180));</script>
  <div class="wrap">
    <h1>${esc(issue.title)} <span class="num">#${num}</span></h1>
    <div class="meta"><span class="state">● Open</span><span><b>${esc(issue.user.login)}</b> opened this issue on ${date} · ${issue.comments} comments</span></div>
    <div class="grid">
      <div class="comment"><div class="chead"><b>${esc(issue.user.login)}</b> commented on ${date}</div><div class="cbody">${html}</div></div>
      <div class="side"><div><h4>Labels</h4>${labels || '<span class="meta">None yet</span>'}</div><div><h4>Assignees</h4><span style="color:#7d8590">No one assigned</span></div></div>
    </div>
  </div></body></html>`;
}
