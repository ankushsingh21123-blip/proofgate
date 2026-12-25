import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { parseRepoUrl, validateSubmission, validateRole, scoreRepo, verdictFor } from '../worker.js';

/* ---------- a small in-memory stand-in for D1 ---------- */
class FakeDB {
  constructor() { this.roles = []; this.subs = []; this.seq = { roles: 0, subs: 0 }; }
  prepare(sql) {
    const db = this;
    const run = (args) => {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.startsWith('INSERT INTO roles')) {
        const id = ++db.seq.roles;
        db.roles.push({ id, company: args[0], title: args[1], required_language: args[2], created_at: '2026-12-25 00:00:00' });
        return { rows: [], meta: { last_row_id: id } };
      }
      if (s.startsWith('INSERT INTO submissions')) {
        const id = ++db.seq.subs;
        db.subs.push({ id, role_id: args[0], candidate: args[1], repo_url: args[2], repo_owner: args[3], repo_name: args[4], score: args[5], verdict: args[6], checks: args[7], status: 'pending', reviewer_note: null, created_at: '2026-12-25 00:00:00' });
        return { rows: [], meta: { last_row_id: id } };
      }
      if (s.startsWith('UPDATE submissions')) {
        const row = db.subs.find((r) => r.id === args[2]);
        if (row) { row.status = args[0]; row.reviewer_note = args[1]; }
        return { rows: [], meta: {} };
      }
      if (s.startsWith('DELETE FROM submissions')) {
        db.subs = db.subs.filter((r) => r.id !== args[0]);
        return { rows: [], meta: {} };
      }
      throw new Error('fake db: unhandled run: ' + s);
    };
    const first = (args) => {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.includes('FROM roles WHERE id = ?')) return db.roles.find((r) => r.id === args[0]) || null;
      if (s.startsWith('SELECT id FROM submissions')) return db.subs.find((r) => r.role_id === args[0] && r.repo_url === args[1]) || null;
      if (s.startsWith('SELECT * FROM submissions WHERE id = ?')) return db.subs.find((r) => r.id === args[0]) || null;
      throw new Error('fake db: unhandled first: ' + s);
    };
    const all = (args) => {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.includes('FROM roles ORDER BY id DESC')) return [...db.roles].reverse();
      if (s.startsWith('SELECT id, role_id, candidate')) {
        let rows = [...db.subs].reverse();
        if (s.includes('role_id = ?') && s.includes('status = ?')) rows = rows.filter((r) => r.role_id === args[0] && r.status === args[1]);
        else if (s.includes('role_id = ?')) rows = rows.filter((r) => r.role_id === args[0]);
        else if (s.includes('status = ?')) rows = rows.filter((r) => r.status === args[0]);
        return rows;
      }
      throw new Error('fake db: unhandled all: ' + s);
    };
    const bound = (...args) => ({ run: async () => run(args), first: async () => first(args), all: async () => ({ results: all(args) }) });
    return { bind: bound, run: async () => run([]), first: async () => first([]), all: async () => ({ results: all([]) }) };
  }
}

const ghStub = (repo, tree) => async (url) => {
  const body = url.includes('/git/trees/') ? { tree } : repo;
  return { ok: true, status: 200, json: async () => body };
};

const baseRepo = { language: 'JavaScript', license: { spdx_id: 'MIT' }, description: 'A queue that scores repositories', pushed_at: new Date().toISOString(), default_branch: 'main', stargazers_count: 3, html_url: 'https://github.com/x/y' };
const goodTree = [
  { type: 'blob', path: 'README.md' }, { type: 'blob', path: 'LICENSE' }, { type: 'blob', path: '.gitignore' },
  { type: 'blob', path: 'test/api.test.mjs' }, { type: 'blob', path: 'src/worker.js' },
];

const call = (path, init = {}, env) => worker.fetch(new Request('https://pg.test' + path, init), env);

/* ---------- pure functions ---------- */
test('parseRepoUrl accepts the shapes people paste and normalises them', () => {
  assert.deepEqual(parseRepoUrl('https://github.com/ankushsingh21123-blip/devboard'), { owner: 'ankushsingh21123-blip', name: 'devboard', url: 'https://github.com/ankushsingh21123-blip/devboard' });
  assert.equal(parseRepoUrl('github.com/a/b'), null);
  assert.equal(parseRepoUrl('https://gitlab.com/a/b'), null);
  assert.equal(parseRepoUrl('https://github.com/a/b/tree/main'), null);
  assert.equal(parseRepoUrl('https://github.com/a/b.git').name, 'b');
});

test('validateSubmission rejects what it cannot store', () => {
  assert.equal(validateSubmission({ role_id: 0, candidate: 'Al', repo_url: 'https://github.com/a/b' }).ok, false);
  assert.equal(validateSubmission({ role_id: 1, candidate: 'A', repo_url: 'https://github.com/a/b' }).ok, false);
  assert.equal(validateSubmission({ role_id: 1, candidate: 'Ankush', repo_url: 'https://example.com/a/b' }).ok, false);
  assert.equal(validateSubmission({ role_id: 1, candidate: 'Ankush', repo_url: 'https://github.com/a/b' }).ok, true);
});

test('validateRole needs a company and a title', () => {
  assert.equal(validateRole({ company: 'Acme', title: 'Intern' }).ok, true);
  assert.equal(validateRole({ company: '', title: 'Intern' }).ok, false);
  assert.equal(validateRole({ company: 'Acme' }).ok, false);
});

test('scoreRepo gives a clean repository full marks and a thin one a low score', () => {
  const full = scoreRepo({ ...baseRepo, paths: goodTree.map((n) => n.path) }, { required_language: 'JavaScript' });
  assert.equal(full.score, 100);
  assert.equal(full.verdict, 'strong');
  const bare = scoreRepo({ language: 'Python', license: null, description: null, pushed_at: '2020-01-01T00:00:00Z', paths: ['src/main.py'] }, { required_language: 'JavaScript' });
  assert.equal(bare.score, 0);
  assert.equal(bare.verdict, 'thin');
});

test('scoreRepo reports unknown checks instead of failing them when the tree is unreadable', () => {
  const r = scoreRepo({ ...baseRepo, paths: null }, { required_language: 'JavaScript' });
  const unknown = r.checks.filter((c) => c.unknown).map((c) => c.key).sort();
  assert.deepEqual(unknown, ['env_hygiene', 'readme', 'tests']);
  assert.ok(r.score > 0 && r.score <= 100);
});

test('verdict thresholds', () => {
  assert.equal(verdictFor(75), 'strong');
  assert.equal(verdictFor(74), 'mixed');
  assert.equal(verdictFor(45), 'mixed');
  assert.equal(verdictFor(44), 'thin');
});

/* ---------- HTTP endpoints ---------- */
test('health, roles, submissions, review and delete work end to end', async () => {
  const env = { DB: new FakeDB(), GITHUB_TOKEN: '' };
  const health = await call('/api/health', {}, env);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).service, 'proofgate');

  const created = await call('/api/roles', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ company: 'Acme Labs', title: 'Full Stack Intern', required_language: 'JavaScript' }) }, env);
  assert.equal(created.status, 201);
  const role = (await created.json()).role;
  assert.equal(role.company, 'Acme Labs');

  const bad = await call('/api/submissions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role_id: role.id, candidate: 'A', repo_url: 'nope' }) }, env);
  assert.equal(bad.status, 400);

  const realFetch = globalThis.fetch;
  globalThis.fetch = ghStub(baseRepo, goodTree);
  try {
    const sub = await call('/api/submissions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role_id: role.id, candidate: 'Ankush Singh', repo_url: 'https://github.com/ankushsingh21123-blip/devboard' }) }, env);
    assert.equal(sub.status, 201);
    const submission = (await sub.json()).submission;
    assert.equal(submission.score, 100);
    assert.equal(submission.verdict, 'strong');
    assert.equal(submission.checks.length, 7);

    const dup = await call('/api/submissions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role_id: role.id, candidate: 'Ankush Singh', repo_url: 'https://github.com/ankushsingh21123-blip/devboard' }) }, env);
    assert.equal(dup.status, 409);

    const list = await call('/api/submissions?role_id=' + role.id, {}, env);
    assert.equal((await list.json()).submissions.length, 1);

    const patched = await call('/api/submissions/' + submission.id, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'accepted', reviewer_note: 'Good test coverage' }) }, env);
    assert.equal(patched.status, 200);
    assert.equal((await patched.json()).submission.status, 'accepted');

    const badStatus = await call('/api/submissions/' + submission.id, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'maybe' }) }, env);
    assert.equal(badStatus.status, 400);

    const missing = await call('/api/submissions/9999', {}, env);
    assert.equal(missing.status, 404);

    const del = await call('/api/submissions/' + submission.id, { method: 'DELETE' }, env);
    assert.equal((await del.json()).deleted, submission.id);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a repository GitHub cannot find comes back as 404, not a crash', async () => {
  const env = { DB: new FakeDB() };
  const created = await call('/api/roles', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ company: 'Acme', title: 'Backend Intern' }) }, env);
  const role = (await created.json()).role;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 404, json: async () => ({}) });
  try {
    const res = await call('/api/submissions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role_id: role.id, candidate: 'Ankush Singh', repo_url: 'https://github.com/a/does-not-exist' }) }, env);
    assert.equal(res.status, 404);
    assert.match((await res.json()).error, /not found/i);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('the page is served at the root and unknown API paths 404', async () => {
  const env = { DB: new FakeDB() };
  const page = await call('/', {}, env);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /ProofGate/);
  const nope = await call('/api/nope', {}, env);
  assert.equal(nope.status, 404);
});
