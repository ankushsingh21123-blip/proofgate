# ProofGate

Repo-proof scorecards for small hiring teams.

A hiring team posts a role with the language it cares about. A candidate submits a public GitHub repository. ProofGate reads the repository's public metadata from the GitHub API, scores it against a fixed checklist, stores the scorecard, and puts the submission in a review queue where a reviewer accepts or rejects it with a note.

I built this because "send me your GitHub" is the most common line in an internship application and the least useful one: a reviewer still has to open every repository and guess. ProofGate turns that into a scorecard with the checks written down, so the same checklist applies to every candidate and a rejection can say why.

## What it does

- Roles: create a role with a company, a title and the language the role needs.
- Submissions: paste a public repository URL; the service fetches the repository and scores it.
- Scorecard: seven checks with weights, each marked pass, fail, or unknown when GitHub could not be read.
- Review queue: accept or reject with a note; the note is stored with the submission.
- Duplicate guard: the same repository cannot enter the same role's queue twice.

## Checks and weights

| Check | Weight | How it is decided |
| --- | --- | --- |
| README present | 15 | a root-level README file in the repository tree |
| Licence declared | 10 | a licence object from the GitHub API, or a root LICENCE/COPYING file |
| Repository description | 10 | a description of at least ten characters |
| Test files present | 20 | a `test/`, `tests/`, `spec/` or `__tests__/` directory, or `*.test.*` / `*.spec.*` files |
| No committed `.env`, `.gitignore` present | 20 | file tree inspection |
| Pushed within 180 days | 10 | `pushed_at` from the GitHub API |
| Primary language matches the role | 15 | `language` from the GitHub API |

Score is the weighted share of the checks that could be read, from 0 to 100. A check that could not be read (for example when the GitHub tree call is rate limited) is marked unknown and removed from the denominator rather than counted as a failure. Verdicts: 75 and above is strong, 45 to 74 is mixed, below 45 is thin.

## API

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/health` | service and time |
| GET | `/api/roles` | list roles, newest first |
| POST | `/api/roles` | `{company, title, required_language}` |
| GET | `/api/submissions?role_id=&status=` | list submissions, newest first |
| POST | `/api/submissions` | `{role_id, candidate, repo_url}` - fetches and scores the repository |
| GET | `/api/submissions/:id` | one submission with its scorecard |
| PATCH | `/api/submissions/:id` | `{status, reviewer_note}` where status is pending, accepted or rejected |
| DELETE | `/api/submissions/:id` | remove a submission |

Errors are JSON: 400 for a body that fails validation, 404 for a role or repository that does not exist, 409 for a duplicate repository in the same role, 429 when GitHub rate limits the lookup, 502 when GitHub cannot be read.

## Stack

- Runtime: Vercel serverless functions in plain Node ESM, no framework and no build step.
- Database: Postgres on Neon, free plan. Schema in `schema.sql`, including a foreign key from submissions to roles and a `UNIQUE (role_id, repo_url)` constraint, so the duplicate guard is enforced by the database rather than by a check in application code.
- Frontend: static HTML and vanilla JavaScript in `public/`, calling the same JSON API.
- External API: the public GitHub REST API. An optional `GITHUB_TOKEN` environment variable raises the rate limit; without it the service still works and reports unknown checks instead of failing them.

## Running the tests

```
npm test
```

Fourteen tests run on Node's built-in test runner with no dependencies: eight cover the scoring rules (URL parsing, request validation, the unknown-check path, a committed `.env` failing the hygiene check, verdict thresholds), one checks cancellation in the browser review flow, and five drive the HTTP handlers end to end against an in-memory stand-in for Postgres (create a role, submit a repository with the GitHub API stubbed, refuse a duplicate with the real 23505 path, list with filters, accept with a note, reject an invalid status, delete, and the 404 and rate-limit paths).

## Deploying

1. Create a Neon Postgres database (free plan) and apply `schema.sql`.
2. Import this repository into Vercel as a project; it needs no build step.
3. Set `DATABASE_URL` to the pooled Neon connection string, and optionally `GITHUB_TOKEN` to raise the GitHub API rate limit.

## Honest notes

- The GitHub lookup is unauthenticated unless `GITHUB_TOKEN` is set, so on a busy shared IP the tree call can be rate limited; the scorecard then says which checks were unknown instead of guessing.
- The repository is read only through public metadata and the file tree. ProofGate does not clone, execute or trust the code it scores.
- Written by Claude (Anthropic), working through Instinct, on Ankush Singh's brief and under his direction. The design decisions, the checklist weights and the tests are his to explain.
