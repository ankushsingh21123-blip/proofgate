/** Read the public metadata ProofGate scores. Never throws on rate limits. */
export async function fetchRepoMeta(owner, name, token = process.env.GITHUB_TOKEN) {
  const headers = { 'user-agent': 'proofgate', accept: 'application/vnd.github+json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const get = async (path) => {
    const res = await fetch(`https://api.github.com${path}`, { headers });
    if (res.status === 404) return { error: 'not_found', status: 404 };
    if (res.status === 403 || res.status === 429) return { error: 'rate_limited', status: 429 };
    if (!res.ok) return { error: `github_${res.status}`, status: 502 };
    return { data: await res.json() };
  };
  const repo = await get(`/repos/${owner}/${name}`);
  if (repo.error) return repo;
  const branch = repo.data.default_branch || 'main';
  const tree = await get(`/repos/${owner}/${name}/git/trees/${encodeURIComponent(branch)}?recursive=1`);
  return {
    data: {
      language: repo.data.language || null,
      license: repo.data.license || null,
      description: repo.data.description || null,
      pushed_at: repo.data.pushed_at || null,
      stars: repo.data.stargazers_count ?? 0,
      html_url: repo.data.html_url,
      paths: tree.error ? null : (tree.data.tree || []).filter((n) => n.type === 'blob').map((n) => n.path),
    },
  };
}
