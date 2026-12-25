import { query, json, readBody } from '../lib/db.js';
import { validateRole } from '../lib/score.js';

export default async function handler(req, res) {
  try {
    if (req.method === 'GET') {
      const { rows } = await query('SELECT id, company, title, required_language, created_at FROM roles ORDER BY id DESC');
      return json(res, 200, { roles: rows });
    }
    if (req.method === 'POST') {
      const body = await readBody(req);
      const v = validateRole(body);
      if (!v.ok) return json(res, 400, { error: v.error });
      const { rows } = await query(
        'INSERT INTO roles (company, title, required_language) VALUES ($1, $2, $3) RETURNING id, company, title, required_language, created_at',
        [v.value.company, v.value.title, v.value.language]
      );
      return json(res, 201, { role: rows[0] });
    }
    return json(res, 405, { error: 'method not allowed' });
  } catch (err) {
    return json(res, 500, { error: 'internal error', detail: String(err && err.message ? err.message : err) });
  }
}
