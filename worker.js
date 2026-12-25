/**
 * ProofGate - a repo-proof scorecard service for small hiring teams.
 *
 * A hiring team posts a role with the language it cares about. A candidate
 * submits a public repository URL. ProofGate fetches the repository's public
 * metadata from the GitHub API, scores it against a fixed checklist, stores the
 * scorecard in D1, and puts the submission in a review queue where a reviewer
 * accepts or rejects it with a note.
 *
 * Runtime: Cloudflare Workers (ES module). Storage: D1 (SQLite).
 * The pure functions at the top are exported so they can be unit tested in Node.
 */

export const CHECKS = [
  { key: 'readme', label: 'README present', weight: 15 },
  { key: 'license', label: 'Licence declared', weight: 10 },
  { key: 'description', label: 'Repository description', weight: 10 },
  { key: 'tests', label: 'Test files present', weight: 20 },
  { key: 'env_hygiene', label: 'No committed .env, .gitignore present', weight: 20 },
  { key: 'recent', label: 'Pushed within the last 180 days', weight: 10 },
  { key: 'language', label: 'Primary language matches the role', weight: 15 },
];

const GITHUB_REPO = /^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?(?:[?#].*)?$/i;

/** Parse a public GitHub repository URL into owner and name. */
export function parseRepoUrl(raw) {
  if (typeof raw !== 'string') return null;
  const url = raw.trim();
  const match = url.match(GITHUB_REPO);
  if (!match) return null;
  const owner = match[1];
  const name = match[2];
  if (owner.startsWith('.') || name.startsWith('.')) return null;
  return { owner, name, url: `https://github.com/${owner}/${name}` };
}

/** Validate a submission body. Returns {ok, value|error}. */
export function validateSubmission(body) {
  if (!body || typeof body !== 'object') return { ok: false, error: 'body must be a JSON object' };
  const roleId = Number(body.role_id);
  if (!Number.isInteger(roleId) || roleId <= 0) return { ok: false, error: 'role_id must be a positive integer' };
  const candidate = typeof body.candidate === 'string' ? body.candidate.trim() : '';
  if (candidate.length < 2 || candidate.length > 80) return { ok: false, error: 'candidate must be 2-80 characters' };
  const repo = parseRepoUrl(body.repo_url);
  if (!repo) return { ok: false, error: 'repo_url must be a public github.com repository URL' };
  return { ok: true, value: { roleId, candidate, repo } };
}

/** Validate a role body. */
export function validateRole(body) {
  if (!body || typeof body !== 'object') return { ok: false, error: 'body must be a JSON object' };
  const company = typeof body.company === 'string' ? body.company.trim() : '';
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  const language = body.required_language == null ? null : String(body.required_language).trim() || null;
  if (company.length < 2 || company.length > 80) return { ok: false, error: 'company must be 2-80 characters' };
  if (title.length < 2 || title.length > 120) return { ok: false, error: 'title must be 2-120 characters' };
  if (language && language.length > 40) return { ok: false, error: 'required_language must be 40 characters or fewer' };
  return { ok: true, value: { company, title, language } };
}

/**
 * Score repository metadata against the checklist.
 * meta: { language, license, description, pushed_at, paths: string[]|null }
 * paths is null when the file tree could not be read (API limit), and the
 * file-based checks are then reported as unknown instead of failed.
 */
export function scoreRepo(meta, role = {}) {
  const paths = Array.isArray(meta.paths) ? meta.paths.map((p) => String(p).toLowerCase()) : null;
  const has = (re) => (paths ? paths.some((p) => re.test(p)) : null);
  const pushedAt = meta.pushed_at ? Date.parse(meta.pushed_at) : NaN;
  const recent = Number.isFinite(pushedAt) ? Date.now() - pushedAt < 180 * 24 * 3600 * 1000 : null;
  const wanted = role.required_language ? String(role.required_language).toLowerCase() : null;

  const results = {
    readme: has(/^readme(\.(md|markdown|rst|txt))?$/),
    license: Boolean(meta.license && (meta.license.spdx_id || meta.license.key)) || has(/^(licen[cs]e|copying)(\.(md|txt))?$/),
    description: Boolean(meta.description && String(meta.description).trim().length >= 10),
    tests: has(/(^|\/)(tests?|__tests__|spec)\//) || has(/(\.|_)(test|spec)\.[a-z]+$/),
    env_hygiene: paths ? !has(/(^|\/)\.env($|\.)/) && has(/(^|\/)\.gitignore$/) : null,
    recent,
    language: wanted ? (meta.language ? String(meta.language).toLowerCase() === wanted : false) : null,
  };

  let earned = 0;
  let available = 0;
  const checks = CHECKS.map((c) => {
    const value = results[c.key];
    const counted = value !== null && value !== undefined;
    if (counted) available += c.weight;
    if (value === true) earned += c.weight;
    return { key: c.key, label: c.label, weight: c.weight, pass: value === true, unknown: !counted };
  });

  const score = available === 0 ? 0 : Math.round((earned / available) * 100);
  return { score, verdict: verdictFor(score), checks };
}

export function verdictFor(score) {
  if (score >= 75) return 'strong';
  if (score >= 45) return 'mixed';
  return 'thin';
}

const VALID_STATUS = new Set(['pending', 'accepted', 'rejected']);

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

async function githubFetch(path, env) {
  const headers = { 'user-agent': 'proofgate', accept: 'application/vnd.github+json' };
  if (env && env.GITHUB_TOKEN) headers.authorization = `Bearer ${env.GITHUB_TOKEN}`;
  const res = await fetch(`https://api.github.com${path}`, { headers });
  if (res.status === 404) return { error: 'not_found', status: 404 };
  if (res.status === 403 || res.status === 429) return { error: 'rate_limited', status: 429 };
  if (!res.ok) return { error: `github_${res.status}`, status: 502 };
  return { data: await res.json() };
}

/** Read the public metadata ProofGate scores. Never throws on rate limits. */
export async function fetchRepoMeta(owner, name, env) {
  const repo = await githubFetch(`/repos/${owner}/${name}`, env);
  if (repo.error) return repo;
  const branch = repo.data.default_branch || 'main';
  const tree = await githubFetch(`/repos/${owner}/${name}/git/trees/${encodeURIComponent(branch)}?recursive=1`, env);
  return {
    data: {
      language: repo.data.language || null,
      license: repo.data.license || null,
      description: repo.data.description || null,
      pushed_at: repo.data.pushed_at || null,
      stars: repo.data.stargazers_count ?? 0,
      html_url: repo.data.html_url,
      paths: tree.error ? null : (tree.data.tree || []).filter((n) => n.type === 'blob').map((n) => n.path),
    },
  };
}

async function handle(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (path === '/api/health') return json({ ok: true, service: 'proofgate', time: new Date().toISOString() });

  if (path === '/api/roles' && method === 'GET') {
    const { results } = await env.DB.prepare('SELECT id, company, title, required_language, created_at FROM roles ORDER BY id DESC').all();
    return json({ roles: results });
  }

  if (path === '/api/roles' && method === 'POST') {
    const body = await readJson(request);
    const v = validateRole(body);
    if (!v.ok) return json({ error: v.error }, 400);
    const row = await env.DB.prepare('INSERT INTO roles (company, title, required_language) VALUES (?, ?, ?)')
      .bind(v.value.company, v.value.title, v.value.language).run();
    const role = await env.DB.prepare('SELECT id, company, title, required_language, created_at FROM roles WHERE id = ?')
      .bind(row.meta.last_row_id).first();
    return json({ role }, 201);
  }

  if (path === '/api/submissions' && method === 'GET') {
    const roleId = Number(url.searchParams.get('role_id'));
    const status = url.searchParams.get('status');
    const where = [];
    const args = [];
    if (Number.isInteger(roleId) && roleId > 0) { where.push('role_id = ?'); args.push(roleId); }
    if (status) {
      if (!VALID_STATUS.has(status)) return json({ error: 'status must be pending, accepted or rejected' }, 400);
      where.push('status = ?'); args.push(status);
    }
    const sql = `SELECT id, role_id, candidate, repo_url, repo_owner, repo_name, score, verdict, checks, status, reviewer_note, created_at
                 FROM submissions ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT 200`;
    const stmt = args.length ? env.DB.prepare(sql).bind(...args) : env.DB.prepare(sql);
    const { results } = await stmt.all();
    return json({ submissions: results.map((r) => ({ ...r, checks: safeJson(r.checks) })) });
  }

  if (path === '/api/submissions' && method === 'POST') {
    const body = await readJson(request);
    const v = validateSubmission(body);
    if (!v.ok) return json({ error: v.error }, 400);
    const role = await env.DB.prepare('SELECT id, company, title, required_language FROM roles WHERE id = ?').bind(v.value.roleId).first();
    if (!role) return json({ error: 'role_id does not match a role' }, 404);
    const meta = await fetchRepoMeta(v.value.repo.owner, v.value.repo.name, env);
    if (meta.error === 'not_found') return json({ error: 'repository not found or not public' }, 404);
    if (meta.error) return json({ error: 'could not read the repository from GitHub', detail: meta.error }, 502);
    const scored = scoreRepo(meta.data, { required_language: role.required_language });
    const dup = await env.DB.prepare('SELECT id FROM submissions WHERE role_id = ? AND repo_url = ?')
      .bind(role.id, v.value.repo.url).first();
    if (dup) return json({ error: 'this repository is already in the queue for that role', submission_id: dup.id }, 409);
    const row = await env.DB.prepare(
      'INSERT INTO submissions (role_id, candidate, repo_url, repo_owner, repo_name, score, verdict, checks) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(role.id, v.value.candidate, v.value.repo.url, v.value.repo.owner, v.value.repo.name, scored.score, scored.verdict, JSON.stringify(scored.checks)).run();
    return json({ submission: { id: row.meta.last_row_id, role_id: role.id, candidate: v.value.candidate, repo_url: v.value.repo.url, score: scored.score, verdict: scored.verdict, checks: scored.checks, status: 'pending' } }, 201);
  }

  const one = path.match(/^\/api\/submissions\/(\d+)$/);
  if (one) {
    const id = Number(one[1]);
    const row = await env.DB.prepare('SELECT * FROM submissions WHERE id = ?').bind(id).first();
    if (!row) return json({ error: 'submission not found' }, 404);
    if (method === 'GET') return json({ submission: { ...row, checks: safeJson(row.checks) } });
    if (method === 'PATCH') {
      const body = await readJson(request);
      const status = body && body.status ? String(body.status) : row.status;
      if (!VALID_STATUS.has(status)) return json({ error: 'status must be pending, accepted or rejected' }, 400);
      const note = body && body.reviewer_note != null ? String(body.reviewer_note).trim().slice(0, 500) : row.reviewer_note;
      await env.DB.prepare('UPDATE submissions SET status = ?, reviewer_note = ? WHERE id = ?').bind(status, note, id).run();
      const updated = await env.DB.prepare('SELECT * FROM submissions WHERE id = ?').bind(id).first();
      return json({ submission: { ...updated, checks: safeJson(updated.checks) } });
    }
    if (method === 'DELETE') {
      await env.DB.prepare('DELETE FROM submissions WHERE id = ?').bind(id).run();
      return json({ deleted: id });
    }
    return json({ error: 'method not allowed' }, 405);
  }

  if (path.startsWith('/api/')) return json({ error: 'not found' }, 404);
  if (method === 'GET') return new Response(APP_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  return json({ error: 'method not allowed' }, 405);
}

async function readJson(request) {
  try { return await request.json(); } catch { return null; }
}

function safeJson(value) {
  if (typeof value !== 'string') return value ?? null;
  try { return JSON.parse(value); } catch { return null; }
}

export default {
  async fetch(request, env) {
    try {
      return await handle(request, env);
    } catch (err) {
      return json({ error: 'internal error', detail: String(err && err.message ? err.message : err) }, 500);
    }
  },
};

export const APP_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ProofGate - repo proof scorecards</title>
<style>
:root{--bg:#0f1115;--panel:#171a21;--line:#262b36;--ink:#e8ecf1;--dim:#9aa4b2;--ok:#3ddc97;--warn:#f5c451;--bad:#ef6b6b;--accent:#6aa8ff}
*{box-sizing:border-box}body{margin:0;font:15px/1.5 ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:var(--bg);color:var(--ink)}
header{padding:20px 24px;border-bottom:1px solid var(--line);display:flex;gap:12px;align-items:baseline}
h1{font-size:18px;margin:0}h1 span{color:var(--dim);font-weight:400;font-size:13px;margin-left:8px}
main{display:grid;grid-template-columns:320px 1fr;gap:20px;padding:20px 24px;align-items:start}
@media(max-width:820px){main{grid-template-columns:1fr}}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:16px}
.panel h2{font-size:13px;text-transform:uppercase;letter-spacing:.08em;color:var(--dim);margin:0 0 12px}
label{display:block;font-size:12px;color:var(--dim);margin:10px 0 4px}
input,select,textarea{width:100%;background:#0d1014;border:1px solid var(--line);color:var(--ink);border-radius:7px;padding:8px 10px;font:inherit}
button{background:var(--accent);color:#08111f;border:0;border-radius:7px;padding:9px 14px;font-weight:600;cursor:pointer;margin-top:12px}
button.ghost{background:transparent;color:var(--ink);border:1px solid var(--line);font-weight:500}
.role{padding:10px;border:1px solid var(--line);border-radius:8px;margin-bottom:8px;cursor:pointer}
.role.active{border-color:var(--accent)}
.role b{display:block}.role small{color:var(--dim)}
.card{border:1px solid var(--line);border-radius:10px;padding:14px;margin-bottom:12px;background:#12151b}
.row{display:flex;justify-content:space-between;gap:12px;align-items:center;flex-wrap:wrap}
.pill{font-size:11px;padding:3px 8px;border-radius:99px;border:1px solid var(--line);color:var(--dim)}
.strong{color:var(--ok);border-color:var(--ok)}.mixed{color:var(--warn);border-color:var(--warn)}.thin{color:var(--bad);border-color:var(--bad)}
.checks{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}
.chk{font-size:11px;padding:3px 8px;border-radius:99px;border:1px solid var(--line);color:var(--dim)}
.chk.pass{color:var(--ok);border-color:#1f5c43}.chk.fail{color:var(--bad);border-color:#5c2020}.chk.unknown{opacity:.6}
a{color:var(--accent)}.muted{color:var(--dim);font-size:12px}
#msg{font-size:13px;margin-top:10px;min-height:18px}
</style></head>
<body>
<header><h1>ProofGate<span>repo proof scorecards for hiring teams</span></h1></header>
<main>
  <section class="panel">
    <h2>Roles</h2>
    <div id="roles"></div>
    <form id="roleForm">
      <label>Company</label><input name="company" placeholder="Acme Labs" required>
      <label>Role title</label><input name="title" placeholder="Full Stack Intern" required>
      <label>Language the role needs</label><input name="required_language" placeholder="JavaScript">
      <button type="submit">Add role</button>
    </form>
  </section>
  <section>
    <div class="panel" style="margin-bottom:16px">
      <h2>Submit a repository</h2>
      <form id="subForm">
        <label>Role</label><select name="role_id" id="roleSelect" required></select>
        <label>Candidate</label><input name="candidate" placeholder="Ankush Singh" required>
        <label>Public GitHub repository</label><input name="repo_url" placeholder="https://github.com/owner/repo" required>
        <button type="submit">Score it</button>
        <div id="msg"></div>
      </form>
    </div>
    <div class="panel"><h2>Review queue</h2><div id="queue"><p class="muted">Loading...</p></div></div>
  </section>
</main>
<script>
const $ = (s) => document.querySelector(s);
let roles = [], activeRole = null;
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
async function api(path, opts) {
  const res = await fetch(path, Object.assign({ headers: { 'content-type': 'application/json' } }, opts || {}));
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || ('HTTP ' + res.status));
  return body;
}
function drawRoles() {
  $('#roles').innerHTML = roles.length ? roles.map((r) =>
    '<div class="role ' + (activeRole === r.id ? 'active' : '') + '" data-id="' + r.id + '"><b>' + esc(r.title) + '</b><small>' + esc(r.company) + (r.required_language ? ' - ' + esc(r.required_language) : '') + '</small></div>'
  ).join('') : '<p class="muted">No roles yet. Add one on the left.</p>';
  $('#roleSelect').innerHTML = roles.map((r) => '<option value="' + r.id + '">' + esc(r.company) + ' - ' + esc(r.title) + '</option>').join('');
  document.querySelectorAll('.role').forEach((el) => el.addEventListener('click', () => { activeRole = Number(el.dataset.id); drawRoles(); loadQueue(); }));
}
function card(s) {
  const checks = (s.checks || []).map((c) => '<span class="chk ' + (c.unknown ? 'unknown' : c.pass ? 'pass' : 'fail') + '">' + (c.pass ? '\\u2713' : c.unknown ? '?' : '\\u2715') + ' ' + esc(c.label) + '</span>').join('');
  return '<div class="card"><div class="row"><div><b>' + esc(s.candidate) + '</b> <span class="muted">#' + s.id + '</span><br>'
    + '<a href="' + esc(s.repo_url) + '" target="_blank" rel="noreferrer">' + esc(s.repo_owner + '/' + s.repo_name) + '</a></div>'
    + '<div style="text-align:right"><span class="pill ' + esc(s.verdict) + '">' + esc(s.verdict) + ' - ' + s.score + '/100</span><br>'
    + '<span class="muted">' + esc(s.status) + '</span></div></div>'
    + '<div class="checks">' + checks + '</div>'
    + (s.status === 'pending' ? '<div class="row" style="margin-top:10px"><button class="ghost" data-accept="' + s.id + '">Accept</button><button class="ghost" data-reject="' + s.id + '">Reject</button></div>' : '<p class="muted" style="margin:10px 0 0">' + esc(s.reviewer_note || '') + '</p>')
    + '</div>';
}
async function loadQueue() {
  const q = activeRole ? '?role_id=' + activeRole : '';
  const { submissions } = await api('/api/submissions' + q);
  $('#queue').innerHTML = submissions.length ? submissions.map(card).join('') : '<p class="muted">No submissions yet.</p>';
  document.querySelectorAll('[data-accept]').forEach((b) => b.addEventListener('click', () => review(Number(b.dataset.accept), 'accepted')));
  document.querySelectorAll('[data-reject]').forEach((b) => b.addEventListener('click', () => review(Number(b.dataset.reject), 'rejected')));
}
async function review(id, status) {
  const note = prompt(status === 'accepted' ? 'Acceptance note (optional)' : 'Why is this rejected?') || '';
  await api('/api/submissions/' + id, { method: 'PATCH', body: JSON.stringify({ status, reviewer_note: note }) });
  loadQueue();
}
$('#roleForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(e.target));
  try { await api('/api/roles', { method: 'POST', body: JSON.stringify(data) }); e.target.reset(); roles = (await api('/api/roles')).roles; drawRoles(); }
  catch (err) { $('#msg').textContent = err.message; }
});
$('#subForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(e.target));
  $('#msg').textContent = 'Fetching the repository from GitHub...';
  try {
    const { submission } = await api('/api/submissions', { method: 'POST', body: JSON.stringify(data) });
    $('#msg').textContent = 'Scored ' + submission.repo_url + ': ' + submission.verdict + ' (' + submission.score + '/100)';
    e.target.reset(); loadQueue();
  } catch (err) { $('#msg').textContent = err.message; }
});
(async () => { roles = (await api('/api/roles')).roles; drawRoles(); loadQueue(); })();
</script>
</body></html>`;
