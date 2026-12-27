import { query, json, readBody, VALID_STATUS } from '../../lib/db.js';
import { validateSubmission, scoreRepo } from '../../lib/score.js';
import { fetchRepoMeta } from '../../lib/github.js';

export default async function handler(req, res) {
  try {
    if (req.method === 'GET') {
      const url = new URL(req.url, 'http://localhost');
      const roleId = Number(url.searchParams.get('role_id'));
      const status = url.searchParams.get('status');
      const where = [];
      const args = [];
      if (Number.isInteger(roleId) && roleId > 0) { args.push(roleId); where.push(`role_id = $${args.length}`); }
      if (status) {
        if (!VALID_STATUS.has(status)) return json(res, 400, { error: 'status must be pending, accepted or rejected' });
        args.push(status); where.push(`status = $${args.length}`);
      }
      const sql = `SELECT id, role_id, candidate, repo_url, repo_owner, repo_name, score, verdict, checks, status, reviewer_note, created_at
                   FROM submissions ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT 200`;
      const { rows } = await query(sql, args);
      return json(res, 200, { submissions: rows });
    }

    if (req.method === 'POST') {
      const body = await readBody(req);
      const v = validateSubmission(body);
      if (!v.ok) return json(res, 400, { error: v.error });
      const role = await query('SELECT id, company, title, required_language FROM roles WHERE id = $1', [v.value.roleId]);
      if (!role.rows[0]) return json(res, 404, { error: 'role_id does not match a role' });
      const meta = await fetchRepoMeta(v.value.repo.owner, v.value.repo.name);
      if (meta.error === 'not_found') return json(res, 404, { error: 'repository not found or not public' });
      if (meta.error === 'rate_limited') return json(res, 429, { error: 'GitHub rate limit reached, try again shortly', detail: 'rate_limited' });
      if (meta.error) return json(res, 502, { error: 'could not read the repository from GitHub', detail: meta.error });
      const scored = scoreRepo(meta.data, { required_language: role.rows[0].required_language });
      try {
        const { rows } = await query(
          `INSERT INTO submissions (role_id, candidate, repo_url, repo_owner, repo_name, score, verdict, checks)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
           RETURNING id, role_id, candidate, repo_url, repo_owner, repo_name, score, verdict, checks, status, reviewer_note, created_at`,
          [role.rows[0].id, v.value.candidate, v.value.repo.url, v.value.repo.owner, v.value.repo.name, scored.score, scored.verdict, JSON.stringify(scored.checks)]
        );
        return json(res, 201, { submission: rows[0] });
      } catch (err) {
        if (err && err.code === '23505') return json(res, 409, { error: 'this repository is already in the queue for that role' });
        throw err;
      }
    }

    return json(res, 405, { error: 'method not allowed' });
  } catch (err) {
    return json(res, 500, { error: 'internal error', detail: String(err && err.message ? err.message : err) });
  }
}
