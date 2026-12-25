import { json } from '../lib/db.js';

export default function handler(req, res) {
  if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' });
  return json(res, 200, { ok: true, service: 'proofgate', time: new Date().toISOString() });
}
