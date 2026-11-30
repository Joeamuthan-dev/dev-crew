import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAzdoRemote, openThreads, createAzdo, prWebUrl } from '../lib/azdo.mjs';
import { threadsText, parseReplies, lessonsFromReplies, repliesToPost, prCommentRules } from '../lib/prcomments.mjs';
import { taskSystemPrompt } from '../lib/prompts.mjs';
import { maskSettings, settingsFromForm } from '../lib/settings.mjs';

test('Azure DevOps remotes in all three forms', () => {
  const want = { org: 'marvel-technologies', project: 'DataEzapi', repo: 'DataEzapi', host: 'https://dev.azure.com/marvel-technologies' };
  assert.deepEqual(parseAzdoRemote('https://marvel-technologies@dev.azure.com/marvel-technologies/DataEzapi/_git/DataEzapi'), want);
  assert.deepEqual(parseAzdoRemote('git@ssh.dev.azure.com:v3/marvel-technologies/DataEzapi/DataEzapi'), want);
  assert.deepEqual(parseAzdoRemote('https://acme.visualstudio.com/DefaultCollection/My%20Project/_git/api.git'), { org: 'acme', project: 'My Project', repo: 'api', host: 'https://acme.visualstudio.com' });
  assert.equal(parseAzdoRemote('https://github.com/Joeamuthan-dev/dev-crew.git'), null);
  assert.equal(prWebUrl(want, 7), 'https://dev.azure.com/marvel-technologies/DataEzapi/_git/DataEzapi/pullrequest/7');
});

const threads = [
  { id: 1, status: 'active', threadContext: { filePath: '/Controllers/DomainsController.cs', rightFileStart: { line: 42 } }, comments: [{ id: 1, author: { displayName: 'Priya' }, content: 'Validate the id before querying.', commentType: 'text' }, { id: 2, author: { displayName: 'Sam' }, content: '+1', commentType: 'text' }] },
  { id: 2, status: 'fixed', comments: [{ id: 1, author: { displayName: 'Priya' }, content: 'Typo', commentType: 'text' }] },
  { id: 3, status: 'active', comments: [{ id: 1, content: 'Policy check passed', commentType: 'system' }] },
  { id: 4, status: 'active', isDeleted: true, comments: [{ id: 1, content: 'gone' }] },
  { id: 5, status: 'pending', comments: [{ id: 1, author: { displayName: 'Lee' }, content: 'Why sync here?', commentType: 'text' }] },
];

test('only open human threads are answered, with file and line', () => {
  const open = openThreads(threads);
  assert.deepEqual(open.map(t => t.id), [1, 5]);
  assert.equal(open[0].file, 'Controllers/DomainsController.cs');
  assert.equal(open[0].line, 42);
  assert.equal(open[0].comments.length, 2);
  const text = threadsText(open);
  assert.match(text, /### Thread 1 on Controllers\/DomainsController\.cs:42/);
  assert.match(text, /### Thread 5 \(general comment\)/);
  assert.match(text, /Lee: Why sync here\?/);
});

const report = `## Summary
Done.
## Replies
\`\`\`json
[{"thread": 1, "action": "fixed", "reply": "Good catch: the id is now validated (DomainsController.cs:40).", "commit": "a1b2c3d", "lesson": "Validate route ids before querying the database", "role": "backend"},
 {"thread": 5, "action": "answered", "reply": "It is sync because EF6 ... ", "lesson": "", "role": "nobody"},
 {"thread": 99, "action": "fixed", "reply": "not a thread we gave"},
 {"thread": 1, "action": "fixed", "reply": "duplicate"},
 {"thread": 2, "action": "bogus", "reply": ""}]
\`\`\``;

test('replies are read for the given threads only, once each', () => {
  const r = parseReplies(report, [1, 5], ['backend', 'qa']);
  assert.deepEqual(r.map(x => x.thread), [1, 5]);
  assert.equal(r[0].action, 'fixed');
  assert.equal(r[0].commit, 'a1b2c3d');
  assert.equal(r[0].role, 'backend');
  assert.equal(r[1].role, ''); // not a role on this crew
  assert.deepEqual(parseReplies('## Summary\nno replies', [1]), []);
});

test('each fixed comment becomes a lesson for the role that should have caught it', () => {
  const r = parseReplies(report, [1, 5], ['backend']);
  const l = lessonsFromReplies(r, id => ({ backend: 'Backend Engineer' }[id] || id));
  assert.equal(l.length, 1);
  assert.equal(l[0].text, 'Backend Engineer: Validate route ids before querying the database (from a PR review comment)');
  assert.equal(l[0].source, 'pr-comment');
  assert.equal(lessonsFromReplies([{ ...r[0], action: 'declined' }]).length, 0);
});

test('the owner edits replies, picks which to post, and resolves only fixed threads', () => {
  const drafts = parseReplies(report, [1, 5], ['backend']);
  const out = repliesToPost(drafts, [{ thread: 1, reply: ' Fixed in DomainsController.cs:40. ', resolve: true }, { thread: 5, post: false }, { thread: 77, reply: 'x' }]);
  assert.deepEqual(out.map(x => [x.thread, x.reply, x.resolve]), [[1, 'Fixed in DomainsController.cs:40.', true]]);
  assert.equal(repliesToPost(drafts, [{ thread: 5, resolve: true }])[0].resolve, false); // answered: never marked fixed
  assert.equal(repliesToPost([{ ...drafts[0], posted: 1 }], [{ thread: 1 }]).length, 0); // never twice
});

test('the client sends the token only as Basic auth and explains refusals', async () => {
  const calls = [];
  const fake = (status, body) => async (url, opts) => { calls.push({ url, opts }); return { status, ok: status < 300, json: async () => body, text: async () => JSON.stringify(body) }; };
  const where = parseAzdoRemote('https://dev.azure.com/org/proj/_git/repo');
  const az = createAzdo({ token: 'secret', fetch: fake(200, { value: threads }) });
  assert.equal((await az.threads(where, 7)).length, 5);
  assert.equal(calls[0].url, 'https://dev.azure.com/org/proj/_apis/git/repositories/repo/pullRequests/7/threads?api-version=7.1');
  assert.equal(calls[0].opts.headers.authorization, 'Basic ' + Buffer.from(':secret').toString('base64'));
  await az.reply(where, 7, 1, 'Thanks, fixed.', 1);
  assert.deepEqual(JSON.parse(calls[1].opts.body), { content: 'Thanks, fixed.', parentCommentId: 1, commentType: 1 });
  await assert.rejects(createAzdo({ token: 'x', fetch: fake(203, {}) }).threads(where, 7), /refused the token/);
  await assert.rejects(createAzdo({ token: 'x', fetch: fake(404, {}) }).pullRequest(where, 7), /could not find that pull request/);
  assert.throws(() => createAzdo({ token: '' }), /Settings → Integrations → Azure DevOps/);
});

test('the token is kept masked and can be removed', () => {
  const { settings } = settingsFromForm({ azdo: { token: 'abcd1234wxyz' } }, {});
  assert.equal(settings.azdo.token, 'abcd1234wxyz');
  assert.deepEqual(maskSettings(settings).azdo, { token: '', tokenSet: true, tokenHint: '…wxyz' });
  assert.equal(settingsFromForm({ azdo: { token: '' } }, settings).settings.azdo.token, 'abcd1234wxyz'); // blank keeps it
  assert.equal(settingsFromForm({ azdo: { clearToken: true } }, settings).settings.azdo.token, '');
  assert.ok(settingsFromForm({ azdo: { token: 'has space' } }, {}).errors.length);
});

test('the fixer is told to reply to every thread, commit fixes and give lessons; no handoffs', () => {
  const p = { name: 'DataEz', repos: [{ name: 'DataEzapi', path: '/r' }], roles: {}, activeRoles: ['backend', 'qa', 'prfixer'] };
  const pc = { prNumber: '7', title: 'Add paging', source: 'feature/paging', target: 'main', threads: openThreads(threads) };
  const sp = taskSystemPrompt(p, 'prfixer', 'change', { cwd: '/w', branch: 'agent/prfixer/x', base: 'origin/feature/paging', prComments: pc, roleIds: ['backend', 'qa'], handoffs: 'off' });
  assert.match(sp, /pull request #7 \("Add paging"\)/);
  assert.match(sp, /\[PRF\] /);
  assert.match(sp, /## Replies/);
  assert.match(sp, /the role that should learn it \(backend, qa\)/);
  assert.doesNotMatch(sp, /## Handoff/);
  assert.doesNotMatch(sp, /## Lessons \(optional\)/);
  assert.match(prCommentRules({ prComments: pc, cwd: '/w', branch: 'b', roleIds: [] }), /Never push/);
});
