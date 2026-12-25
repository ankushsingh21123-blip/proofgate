/** Postgres access for ProofGate. One pooled client per warm function instance. */

let pool;
let queryImpl = null;

async function realQuery(text, params = []) {
  if (!pool) {
    // PROOFGATE_URL is the connection string from this app's own Neon database
    // (created with the PROOFGATE prefix in the Vercel integration). DATABASE_URL
    // is the fallback for a plain single-database setup.
    const connectionString = process.env.PROOFGATE_URL || process.env.DATABASE_URL;
    if (!connectionString) throw new Error('DATABASE_URL is not set');
    const { default: pg } = await import('pg');
    pool = new pg.Pool({
      connectionString,
      max: 3,
      ssl: /sslmode=require|neon\.tech/.test(connectionString) ? { rejectUnauthorized: false } : undefined,
    });
  }
  return pool.query(text, params);
}

/** Run one parameterised statement. Swappable in tests. */
export async function query(text, params = []) {
  return (queryImpl || realQuery)(text, params);
}

/** Test seam: replace the database with an in-memory stand-in. */
export function __setQueryForTests(fn) {
  queryImpl = fn;
}

export function json(res, status, body) {
  res.status(status);
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(body));
}

export async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

export const VALID_STATUS = new Set(['pending', 'accepted', 'rejected']);
