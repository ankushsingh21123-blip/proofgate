import { query, json, readBody, VALID_STATUS } from '../../lib/db.js';

export default async function handler(req, res) {
  try {
    const id = Number(req.query && req.query.id);
    if (!Number.isInteger(id) || id <= 0) return json(res, 400, { error: 'id must be a positive integer' });
    const found = await query('SELECT * FROM submissions WHERE id = $1', [id]);
    const row = found.rows[0];
    if (!row) return json(res, 404, { error: 'submission not found' });

    if (req.method === 'GET') return json(res, 200, { submission: row });

    if (req.method === 'PATCH') {
      const body = await readBody(req);
      const status = body && body.status ? String(body.status) : row.status;
      if (!VALID_STATUS.has(status)) return json(res, 400, { error: 'status must be pending, accepted or rejected' });
      const note = body && body.reviewer_note != null ? String(body.reviewer_note).trim().slice(0, 500) : row.reviewer_note;
      const { rows } = await query('UPDATE submissions SET status = $1, reviewer_note = $2 WHERE id = $3 RETURNING *', [status, note, id]);
      return json(res, 200, { submission: rows[0] });
    }

    if (req.method === 'DELETE') {
      await query('DELETE FROM submissions WHERE id = $1', [id]);
      return json(res, 200, { deleted: id });
    }

    return json(res, 405, { error: 'method not allowed' });
  } catch (err) {
    return json(res, 500, { error: 'internal error', detail: String(err && err.message ? err.message : err) });
  }
}
