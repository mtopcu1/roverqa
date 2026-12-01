// Fake GitHub REST API for the e2e test: just the calls control's issue filer makes (packages/control/src/github),
// kept in memory, plus two test-only routes to read and clear what was filed. No network, no auth check beyond
// "a bearer token was sent". Control reaches it through ROVERQA_GITHUB_API_URL (e2e/docker-compose.e2e.yml).
//   GET  /__issues  → every issue filed, with labels, body, comments and the files (path → bytes) of the evidence
//                    commit its body links to
//   POST /__reset   → forget everything
// Run: node e2e/fake-github/server.mjs [port]
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

const port = Number(process.argv[2] ?? process.env.PORT ?? 8700);

/** Per repo (owner/name): git objects, refs, labels, issues. */
const repos = new Map();
const repo = (name) => {
  let r = repos.get(name);
  if (!r) {
    r = { blobs: new Map(), trees: new Map(), commits: new Map(), refs: new Map(), labels: new Map(), issues: [] };
    repos.set(name, r);
  }
  return r;
};
let calls = 0;

const sha = (kind, body) =>
  // nosemgrep: node_sha1 -- fake git object ids for the GitHub test double, not a security hash
  createHash('sha1')
    .update(`${kind} ${JSON.stringify(body)} ${calls}`)
    .digest('hex');

/** Every path in a tree (with its base trees), for the test to check the evidence files. */
function treeFiles(r, treeSha) {
  const out = new Map();
  const walk = (s) => {
    const t = r.trees.get(s);
    if (!t) return;
    if (t.base) walk(t.base);
    for (const e of t.entries) out.set(e.path, r.blobs.get(e.sha)?.length ?? 0);
  };
  walk(treeSha);
  return Object.fromEntries(out);
}

function issueView(name, r, i) {
  // The commit the body's evidence links point at (…/raw/<sha>/<path>).
  const commit = /\/raw\/([0-9a-f]{40})\//.exec(i.body)?.[1];
  const c = commit ? [...r.commits.entries()].find(([k]) => k === commit) : null;
  return { repo: name, ...i, evidence_files: c ? treeFiles(r, c[1].tree) : {} };
}

function route(method, url, body) {
  const u = new URL(url, 'http://x');
  const p = u.pathname;
  if (method === 'GET' && p === '/__issues') return [200, [...repos].flatMap(([name, r]) => r.issues.map((i) => issueView(name, r, i)))];
  if (method === 'POST' && p === '/__reset') {
    repos.clear();
    return [200, { ok: true }];
  }
  const m = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(p);
  if (!m) return [404, { message: 'Not Found' }];
  const name = m[1];
  const rest = m[2] ?? '';
  const r = repo(name);
  const match = (m, re) => (method === m ? re.exec(rest) : null);
  const getRef = match('GET', /^\/git\/ref\/heads\/(.+)$/);
  const getCommit = match('GET', /^\/git\/commits\/([0-9a-f]+)$/);
  const patchRef = match('PATCH', /^\/git\/refs\/heads\/(.+)$/);
  if (method === 'GET' && rest === '') return [200, { full_name: name, private: true, permissions: { push: true, admin: false } }];
  if (getRef) {
    const head = r.refs.get(getRef[1]);
    return head ? [200, { object: { sha: head } }] : [404, { message: 'Not Found' }];
  }
  if (method === 'PUT' && rest.startsWith('/contents/')) {
    // The first commit of an empty repo (seedEmptyRepo).
    const path = decodeURIComponent(rest.slice('/contents/'.length));
    const blob = sha('blob', body.content);
    r.blobs.set(blob, Buffer.from(body.content, 'base64'));
    const tree = sha('tree', path);
    r.trees.set(tree, { base: null, entries: [{ path, sha: blob }] });
    const commit = sha('commit', body.message);
    r.commits.set(commit, { tree, parents: [], message: body.message });
    r.refs.set(body.branch, commit);
    return [201, { commit: { sha: commit } }];
  }
  if (getCommit) {
    const c = r.commits.get(getCommit[1]);
    return c ? [200, { sha: getCommit[1], tree: { sha: c.tree } }] : [404, { message: 'Not Found' }];
  }
  if (method === 'POST' && rest === '/git/blobs') {
    const s = sha('blob', body.content);
    r.blobs.set(s, Buffer.from(body.content, body.encoding === 'base64' ? 'base64' : 'utf8'));
    return [201, { sha: s }];
  }
  if (method === 'POST' && rest === '/git/trees') {
    const s = sha('tree', body);
    r.trees.set(s, { base: body.base_tree ?? null, entries: body.tree.map((e) => ({ path: e.path, sha: e.sha })) });
    return [201, { sha: s }];
  }
  if (method === 'POST' && rest === '/git/commits') {
    const s = sha('commit', body);
    r.commits.set(s, { tree: body.tree, parents: body.parents ?? [], message: body.message });
    return [201, { sha: s }];
  }
  if (method === 'POST' && rest === '/git/refs') {
    const branch = body.ref.replace(/^refs\/heads\//, '');
    if (r.refs.has(branch)) return [422, { message: 'Reference already exists' }];
    r.refs.set(branch, body.sha);
    return [201, { ref: body.ref, object: { sha: body.sha } }];
  }
  if (patchRef) {
    const head = r.refs.get(patchRef[1]);
    if (!head) return [422, { message: 'Reference does not exist' }];
    if (!body.force && !r.commits.get(body.sha)?.parents.includes(head)) return [422, { message: 'Update is not a fast forward' }];
    r.refs.set(patchRef[1], body.sha);
    return [200, { object: { sha: body.sha } }];
  }
  if (method === 'POST' && rest === '/labels') {
    if (r.labels.has(body.name)) return [422, { message: 'Validation Failed', errors: [{ resource: 'Label', code: 'already_exists' }] }];
    r.labels.set(body.name, body);
    return [201, body];
  }
  if (method === 'GET' && rest === '/issues') {
    const open = r.issues.filter((i) => i.state === 'open').reverse();
    return [200, open.slice(0, Number(u.searchParams.get('per_page') ?? 30))];
  }
  if (method === 'POST' && rest === '/issues') {
    const number = r.issues.length + 1;
    const i = {
      number,
      html_url: `https://github.com/${name}/issues/${number}`,
      state: 'open',
      title: body.title,
      body: body.body ?? '',
      labels: (body.labels ?? []).map((l) => ({ name: l })),
      comments: [],
    };
    r.issues.push(i);
    return [201, i];
  }
  const x = /^\/issues\/(\d+)(\/comments)?$/.exec(rest);
  const issue = x ? r.issues[Number(x[1]) - 1] : null;
  if (x && !issue) return [404, { message: 'Not Found' }];
  if (issue && method === 'GET' && !x[2]) return [200, issue];
  if (issue && method === 'PATCH' && !x[2]) {
    if (body.body !== undefined) issue.body = body.body;
    if (body.labels) issue.labels = body.labels.map((l) => ({ name: l }));
    if (body.state) issue.state = body.state;
    return [200, issue];
  }
  if (issue && method === 'POST' && x[2]) {
    issue.comments.push(body.body);
    return [201, { id: issue.comments.length, body: body.body }];
  }
  return [404, { message: `Not Found (fake GitHub: ${method} ${rest})` }];
}

createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200).end('ok');
    return;
  }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const text = Buffer.concat(chunks).toString('utf8');
  calls++;
  const testRoute = req.url.startsWith('/__');
  // nosemgrep: regex_dos -- constant, anchored, single quantifier: linear
  if (!testRoute && !/^Bearer \S+/.test(req.headers.authorization ?? '')) {
    res.writeHead(401, { 'content-type': 'application/json' }).end('{"message":"Bad credentials"}');
    return;
  }
  const [status, out] = route(req.method, req.url, text ? JSON.parse(text) : {});
  if (process.env.FAKE_GITHUB_LOG) console.log(`${req.method} ${req.url} -> ${status}`);
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(out));
}).listen(port, '0.0.0.0', () => console.log(`fake GitHub on :${port}`));
