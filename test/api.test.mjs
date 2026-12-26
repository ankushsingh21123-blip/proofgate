import test from 'node:test';
import assert from 'node:assert/strict';
import { __setQueryForTests } from '../lib/db.js';
import rolesHandler from '../api/roles.js';
import submissionsHandler from '../api/submissions/index.js';
import submissionHandler from '../api/submissions/[id].js';
import healthHandler from '../api/health.js';

/* An in-memory stand-in for Postgres: understands only the statements the
   handlers issue, and enforces the unique (role_id, repo_url) rule the same
   way the real constraint does. */
function fakeDb() {
  const roles = [];
  const subs = [];
  const seq = { roles: 0, subs: 0 };
  const db = async (text, params = []) => {
    const sql = text.replace(/\s+/g, ' ').trim();
    if (sql.startsWith('INSERT INTO roles')) {
      const row = { id: ++seq.roles, company: params[0], title: params[1], required_language: params[2], created_at: new Date().toISOString() };
      roles.push(row);
      return { rows: [row] };
    }
    if (sql.startsWith('SELECT id, company, title') && sql.includes('FROM roles ORDER BY')) return { rows: [...roles].reverse() };
    if (sql.startsWith('SELECT id, company, title') && sql.includes('WHERE id = $1')) return { rows: roles.filter((r) => r.id === params[0]) };
    if (sql.startsWith('SELECT id, role_id, candidate')) {
      let rows = [...subs].reverse();
      if (sql.includes('role_id = $1') && sql.includes('status = $2')) rows = rows.filter((r) => r.role_id === params[0] && r.status === params[1]);
      else if (sql.includes('role_id = $1')) rows = rows.filter((r) => r.role_id === params[0]);
      else if (sql.includes('status = $1')) rows = rows.filter((r) => r.status === params[0]);
      return { rows };
    }
    if (sql.startsWith('INSERT INTO submissions')) {
      const clash = subs.find((r) => r.role_id === params[0] && r.repo_url === params[2]);
      if (clash) { const err = new Error('duplicate key value violates unique constraint'); err.code = '23505'; throw err; }
      const row = {
        id: ++seq.subs, role_id: params[0], candidate: params[1], repo_url: params[2], repo_owner: params[3], repo_name: params[4],
        score: params[5], verdict: params[6], checks: JSON.parse(params[7]), status: 'pending', reviewer_note: null, created_at: new Date().toISOString(),
      };
      subs.push(row);
      return { rows: [row] };
    }
    if (sql.startsWith('SELECT * FROM submissions WHERE id = $1')) return { rows: subs.filter((r) => r.id === params[0]) };
    if (sql.startsWith('UPDATE submissions')) {
      const row = subs.find((r) => r.id === params[2]);
      if (!row) return { rows: [] };
      row.status = params[0]; row.reviewer_note = params[1];
      return { rows: [row] };
    }
    if (sql.startsWith('DELETE FROM submissions')) {
      const i = subs.findIndex((r) => r.id === params[0]);
      if (i >= 0) subs.splice(i, 1);
      return { rows: [] };
    }
    throw new Error('fake db: unhandled statement: ' + sql);
  };
  return { db, roles, subs };
}

function makeRes() {
  return {
    statusCode: 0, headers: {}, body: null,
    status(code) { this.statusCode = code; return this; },
    setHeader(k, v) { this.headers[k] = v; },
    end(payload) { this.body = payload ? JSON.parse(payload) : null; },
  };
}

const req = (method, body, query = {}) => ({ method, body, query });

const repoMeta = { language: 'JavaScript', license: { spdx_id: 'MIT' }, description: 'A queue that scores repositories', pushed_at: new Date().toISOString(), default_branch: 'main' };
const tree = { tree: [{ type: 'blob', path: 'README.md' }, { type: 'blob', path: 'LICENSE' }, { type: 'blob', path: '.gitignore' }, { type: 'blob', path: 'test/api.test.mjs' }] };

test('health answers, wrong method is refused', async () => {
  const ok = makeRes();
  await healthHandler(req('GET'), ok);
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.body.service, 'proofgate');
  const bad = makeRes();
  await healthHandler(req('POST'), bad);
  assert.equal(bad.statusCode, 405);
});

test('roles: create, list, and reject a bad body', async () => {
  const { db } = fakeDb();
  __setQueryForTests(db);
  const created = makeRes();
  await rolesHandler(req('POST', { company: 'Acme Labs', title: 'Full Stack Intern', required_language: 'JavaScript' }), created);
  assert.equal(created.statusCode, 201);
  assert.equal(created.body.role.company, 'Acme Labs');
  const listed = makeRes();
  await rolesHandler(req('GET'), listed);
  assert.equal(listed.body.roles.length, 1);
  const rejected = makeRes();
  await rolesHandler(req('POST', { company: '' }), rejected);
  assert.equal(rejected.statusCode, 400);
});

test('submissions: score a repository, refuse a duplicate, review it, delete it', async () => {
  const { db } = fakeDb();
  __setQueryForTests(db);
  const created = makeRes();
  await rolesHandler(req('POST', { company: 'Acme Labs', title: 'Full Stack Intern', required_language: 'JavaScript' }), created);
  const roleId = created.body.role.id;

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => ({ ok: true, status: 200, json: async () => (String(url).includes('/git/trees/') ? tree : repoMeta) });
  try {
    const sub = makeRes();
    await submissionsHandler(req('POST', { role_id: roleId, candidate: 'Ankush Singh', repo_url: 'https://github.com/ankushsingh21123-blip/proofgate' }), sub);
    assert.equal(sub.statusCode, 201);
    assert.equal(sub.body.submission.score, 100);
    assert.equal(sub.body.submission.verdict, 'strong');
    assert.equal(sub.body.submission.checks.length, 7);
    const id = sub.body.submission.id;

    const dup = makeRes();
    await submissionsHandler(req('POST', { role_id: roleId, candidate: 'Ankush Singh', repo_url: 'https://github.com/ankushsingh21123-blip/proofgate' }), dup);
    assert.equal(dup.statusCode, 409);

    const badBody = makeRes();
    await submissionsHandler(req('POST', { role_id: roleId, candidate: 'A', repo_url: 'nope' }), badBody);
    assert.equal(badBody.statusCode, 400);

    const missingRole = makeRes();
    await submissionsHandler(req('POST', { role_id: 999, candidate: 'Ankush Singh', repo_url: 'https://github.com/a/b' }), missingRole);
    assert.equal(missingRole.statusCode, 404);

    const list = makeRes();
    await submissionsHandler({ method: 'GET', body: null, query: {}, url: '/api/submissions?role_id=' + roleId }, list);
    assert.equal(list.body.submissions.length, 1);

    const accepted = makeRes();
    await submissionHandler({ method: 'PATCH', body: { status: 'accepted', reviewer_note: 'Good coverage' }, query: { id: String(id) } }, accepted);
    assert.equal(accepted.body.submission.status, 'accepted');
    assert.equal(accepted.body.submission.reviewer_note, 'Good coverage');

    const badStatus = makeRes();
    await submissionHandler({ method: 'PATCH', body: { status: 'maybe' }, query: { id: String(id) } }, badStatus);
    assert.equal(badStatus.statusCode, 400);

    const notFound = makeRes();
    await submissionHandler({ method: 'GET', body: null, query: { id: '9999' } }, notFound);
    assert.equal(notFound.statusCode, 404);

    const deleted = makeRes();
    await submissionHandler({ method: 'DELETE', body: null, query: { id: String(id) } }, deleted);
    assert.equal(deleted.body.deleted, id);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a repository GitHub cannot find is a 404, not a crash', async () => {
  const { db } = fakeDb();
  __setQueryForTests(db);
  const created = makeRes();
  await rolesHandler(req('POST', { company: 'Acme', title: 'Backend Intern' }), created);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 404, json: async () => ({}) });
  try {
    const res = makeRes();
    await submissionsHandler(req('POST', { role_id: created.body.role.id, candidate: 'Ankush Singh', repo_url: 'https://github.com/a/missing' }), res);
    assert.equal(res.statusCode, 404);
    assert.match(res.body.error, /not found/i);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a rate-limited GitHub lookup is a 502 that says why', async () => {
  const { db } = fakeDb();
  __setQueryForTests(db);
  const created = makeRes();
  await rolesHandler(req('POST', { company: 'Acme', title: 'Backend Intern' }), created);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 403, json: async () => ({}) });
  try {
    const res = makeRes();
    await submissionsHandler(req('POST', { role_id: created.body.role.id, candidate: 'Ankush Singh', repo_url: 'https://github.com/a/b' }), res);
    assert.equal(res.statusCode, 502);
    assert.equal(res.body.detail, 'rate_limited');
  } finally {
    globalThis.fetch = realFetch;
  }
});

import { requestReview } from '../public/review.js';

test('canceling either review makes no request, even when an empty note is allowed', async () => {
  for (const status of ['accepted', 'rejected']) {
    const canceled = await requestReview(3, status, () => null, () => assert.fail('unexpected review'));
    assert.equal(canceled, false);
  }
  const saved = await requestReview(3, 'accepted', () => '', (path, options) => {
    assert.equal(path, '/api/submissions/3');
    assert.equal(options.method, 'PATCH');
    assert.deepEqual(JSON.parse(options.body), { status: 'accepted', reviewer_note: '' });
  });
  assert.equal(saved, true);
});
