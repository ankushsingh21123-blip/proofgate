import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRepoUrl, validateSubmission, validateRole, scoreRepo, verdictFor, CHECKS } from '../lib/score.js';

test('parseRepoUrl accepts the shapes people paste and normalises them', () => {
  assert.deepEqual(parseRepoUrl('https://github.com/ankushsingh21123-blip/proofgate'), {
    owner: 'ankushsingh21123-blip', name: 'proofgate', url: 'https://github.com/ankushsingh21123-blip/proofgate',
  });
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
  assert.equal(validateRole({ company: 'Acme', title: 'Intern', required_language: 'x'.repeat(41) }).ok, false);
});

test('the checklist weights add up to 100', () => {
  assert.equal(CHECKS.reduce((sum, c) => sum + c.weight, 0), 100);
});

test('scoreRepo gives a clean repository full marks and a bare one nothing', () => {
  const full = scoreRepo(
    { language: 'JavaScript', license: { spdx_id: 'MIT' }, description: 'Scores a repository against a checklist', pushed_at: new Date().toISOString(), paths: ['README.md', 'LICENSE', '.gitignore', 'test/a.test.mjs', 'src/app.js'] },
    { required_language: 'JavaScript' }
  );
  assert.equal(full.score, 100);
  assert.equal(full.verdict, 'strong');
  const bare = scoreRepo({ language: 'Python', license: null, description: null, pushed_at: '2020-01-01T00:00:00Z', paths: ['src/main.py'] }, { required_language: 'JavaScript' });
  assert.equal(bare.score, 0);
  assert.equal(bare.verdict, 'thin');
});

test('a committed .env fails the hygiene check even when a .gitignore exists', () => {
  const r = scoreRepo({ language: 'JavaScript', license: { spdx_id: 'MIT' }, description: 'x'.repeat(20), pushed_at: new Date().toISOString(), paths: ['README.md', '.gitignore', '.env', 'test/a.test.mjs'] }, { required_language: 'JavaScript' });
  const hygiene = r.checks.find((c) => c.key === 'env_hygiene');
  assert.equal(hygiene.pass, false);
  assert.ok(r.score < 100);
});

test('scoreRepo reports unknown checks instead of failing them when the tree is unreadable', () => {
  const r = scoreRepo({ language: 'JavaScript', license: { spdx_id: 'MIT' }, description: 'x'.repeat(20), pushed_at: new Date().toISOString(), paths: null }, { required_language: 'JavaScript' });
  const unknown = r.checks.filter((c) => c.unknown).map((c) => c.key).sort();
  assert.deepEqual(unknown, ['env_hygiene', 'readme', 'tests']);
  assert.equal(r.score, 100);
});

test('verdict thresholds', () => {
  assert.equal(verdictFor(75), 'strong');
  assert.equal(verdictFor(74), 'mixed');
  assert.equal(verdictFor(45), 'mixed');
  assert.equal(verdictFor(44), 'thin');
});
