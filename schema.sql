-- ProofGate schema (PostgreSQL / Neon)
CREATE TABLE IF NOT EXISTS roles (
  id SERIAL PRIMARY KEY,
  company TEXT NOT NULL,
  title TEXT NOT NULL,
  required_language TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS submissions (
  id SERIAL PRIMARY KEY,
  role_id INTEGER NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  candidate TEXT NOT NULL,
  repo_url TEXT NOT NULL,
  repo_owner TEXT NOT NULL,
  repo_name TEXT NOT NULL,
  score INTEGER NOT NULL,
  verdict TEXT NOT NULL,
  checks JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected')),
  reviewer_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- the duplicate guard is a constraint, not a check in application code
  CONSTRAINT submissions_role_repo_unique UNIQUE (role_id, repo_url)
);

CREATE INDEX IF NOT EXISTS idx_submissions_role ON submissions(role_id);
