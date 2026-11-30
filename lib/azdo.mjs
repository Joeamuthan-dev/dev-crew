// Azure DevOps pull requests: read the comment threads, post replies, mark threads fixed.
// Authenticates with a Personal Access Token (Code: read & write), sent only to dev.azure.com
// or <org>.visualstudio.com. The URL parsing is pure; the client takes `fetch` so it can be tested.

const API = '7.1';

/**
 * Where a repo lives on Azure DevOps, from its git remote URL, or null.
 * https://[user@]dev.azure.com/{org}/{project}/_git/{repo}
 * https://{org}.visualstudio.com/[DefaultCollection/]{project}/_git/{repo}
 * git@ssh.dev.azure.com:v3/{org}/{project}/{repo}
 */
export function parseAzdoRemote(url) {
  const u = String(url || '').trim();
  let m = /^https?:\/\/(?:[^@/]+@)?dev\.azure\.com\/([^/]+)\/([^/]+)\/_git\/([^/?#]+?)(?:\.git)?\/?$/i.exec(u);
  if (m) return azdo(m[1], m[2], m[3], `https://dev.azure.com/${m[1]}`);
  m = /^https?:\/\/(?:[^@/]+@)?([a-z0-9-]+)\.visualstudio\.com\/(?:DefaultCollection\/)?([^/]+)\/_git\/([^/?#]+?)(?:\.git)?\/?$/i.exec(u);
  if (m) return azdo(m[1], m[2], m[3], `https://${m[1]}.visualstudio.com`);
  m = /^(?:ssh:\/\/)?git@ssh\.dev\.azure\.com:(?:v3\/)?([^/]+)\/([^/]+)\/([^/]+?)(?:\.git)?$/i.exec(u);
  if (m) return azdo(m[1], m[2], m[3], `https://dev.azure.com/${m[1]}`);
  return null;
}

function azdo(org, project, repo, host) {
  const d = s => { try { return decodeURIComponent(s); } catch { return s; } };
  return { org: d(org), project: d(project), repo: d(repo), host };
}

/** The web page of a pull request. */
export const prWebUrl = (r, id) => `${r.host}/${encodeURIComponent(r.project)}/_git/${encodeURIComponent(r.repo)}/pullrequest/${id}`;

/** Thread statuses that still need an answer. */
const OPEN = new Set(['active', 'pending', 'unknown', '1', '6']);

/**
 * The threads a fixer should answer: human comments that are still open (not system notes,
 * not deleted, not already fixed, closed or won't fix).
 */
export function openThreads(threads) {
  const out = [];
  for (const t of threads || []) {
    if (!t || t.isDeleted) continue;
    const status = String(t.status == null ? 'active' : t.status).toLowerCase();
    if (!OPEN.has(status)) continue;
    const comments = (t.comments || []).filter(c => c && !c.isDeleted && c.commentType !== 'system' && c.commentType !== 3 && String(c.content || '').trim());
    if (!comments.length) continue;
    const ctx = t.threadContext || {};
    const pos = ctx.rightFileStart || ctx.leftFileStart || null;
    out.push({
      id: t.id,
      file: ctx.filePath ? String(ctx.filePath).replace(/^\//, '') : '',
      line: pos && pos.line ? pos.line : 0,
      comments: comments.map(c => ({ id: c.id, author: (c.author && c.author.displayName) || 'someone', text: String(c.content).slice(0, 4000) })),
    });
  }
  return out;
}

export function createAzdo({ token, fetch: f = globalThis.fetch }) {
  if (!token) throw new Error('Azure DevOps is not connected: add a Personal Access Token in Settings → Integrations → Azure DevOps.');
  const auth = 'Basic ' + Buffer.from(`:${token}`).toString('base64');
  const base = r => `${r.host}/${encodeURIComponent(r.project)}/_apis/git/repositories/${encodeURIComponent(r.repo)}`;
  async function call(method, url, body) {
    const res = await f(url, {
      method,
      headers: { authorization: auth, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'manual',
    });
    // A bad or expired token gets a 203 sign-in page or a redirect, not a 401.
    if (res.status === 203 || (res.status >= 300 && res.status < 400)) throw new Error('Azure DevOps refused the token: check it has not expired and has Code (read & write) access.');
    if (res.status === 401 || res.status === 403) throw new Error(`Azure DevOps refused the token (${res.status}): it needs Code (read & write) access to this project.`);
    if (res.status === 404) throw new Error('Azure DevOps could not find that pull request in this repo.');
    if (!res.ok) throw new Error(`Azure DevOps answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return res.status === 204 ? null : res.json();
  }
  return {
    pullRequest: (r, id) => call('GET', `${base(r)}/pullrequests/${id}?api-version=${API}`),
    threads: async (r, id) => ((await call('GET', `${base(r)}/pullRequests/${id}/threads?api-version=${API}`)) || {}).value || [],
    reply: (r, id, threadId, content, parentCommentId = 1) => call('POST', `${base(r)}/pullRequests/${id}/threads/${threadId}/comments?api-version=${API}`, { content, parentCommentId, commentType: 1 }),
    setStatus: (r, id, threadId, status) => call('PATCH', `${base(r)}/pullRequests/${id}/threads/${threadId}?api-version=${API}`, { status }),
  };
}
