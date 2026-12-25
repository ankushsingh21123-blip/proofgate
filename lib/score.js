/** Pure scoring rules for ProofGate. No I/O, so every rule is testable. */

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
  const match = raw.trim().match(GITHUB_REPO);
  if (!match) return null;
  const [, owner, name] = match;
  if (owner.startsWith('.') || name.startsWith('.')) return null;
  return { owner, name, url: `https://github.com/${owner}/${name}` };
}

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

export function verdictFor(score) {
  if (score >= 75) return 'strong';
  if (score >= 45) return 'mixed';
  return 'thin';
}

/**
 * meta: { language, license, description, pushed_at, paths: string[]|null }
 * paths is null when the file tree could not be read; the file-based checks are
 * then reported as unknown and removed from the denominator, never counted as
 * failures.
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
