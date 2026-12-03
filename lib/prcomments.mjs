// The PR Comment Fixer's own parts: how the open comments are put to the agent, the rules it
// works by, reading its "## Replies" block, and turning each comment into a lesson for the role
// that should not make that mistake again. Pure: no I/O.

export const REPLY_ACTIONS = ['fixed', 'answered', 'declined'];
const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);

/** The open threads, numbered by thread id, for the task details. */
export function threadsText(threads) {
  return threads.map(t => {
    const where = t.file ? ` on ${t.file}${t.line ? `:${t.line}` : ''}` : ' (general comment)';
    const said = t.comments.map(c => `  ${c.author}: ${c.text.replace(/\n+/g, '\n    ')}`).join('\n');
    return `### Thread ${t.id}${where}\n${said}`;
  }).join('\n\n');
}

/** How the fixer works (added to its instructions). */
export function prCommentRules(info) {
  const pc = info.prComments;
  return `How you work on this task:
- You address the review comments on pull request #${pc.prNumber} ("${pc.title}"), branch "${pc.source}" into "${pc.target}". You are in a dedicated git worktree at ${info.cwd} on branch "${info.branch}", created from the pull request's branch. Change files only inside this directory.
- Go through every thread below. For each one: read the comment, the code it points at (file and line in this worktree), its callers and its tests, then decide:
  - fixed: the comment is right and needs a code change. Make the change, the smallest one that does what the reviewer asked, plus a test when it changes behaviour.
  - answered: the comment is a question, or needs no change. Answer it with the facts (file, line, why).
  - declined: you disagree. Say why, politely and with evidence. Never decline to avoid work.
- Commit the fixes in small commits with messages starting "[PRF] " that name the thread ("[PRF] Validate the id (thread 42)"). Leave nothing uncommitted.
- Build and run the tests after your fixes and report the real results.
- Replies are posted under the owner's name after they read them: write them as the owner would, short, specific and friendly, in the first person. Say what you changed and where (file and line); do not mention Dev Crew or that you are an AI.
- For each thread, also give the lesson: one sentence the crew should follow so that this comment never has to be made again ("Validate route ids before querying the database"), and the role that should learn it (${(info.roleIds || []).join(', ')}). Leave the lesson empty for a question that taught nothing.
- Never push, merge, rebase, reset, switch branches or change git config; the owner pushes your branch to the pull request.
- Shell commands: you are already in the working directory, so never prefix a command with cd. Run one command per call, with no ";", "&&" or "|" chaining.
- Never deploy, connect to real databases or cloud accounts, or print secrets.`;
}

export const REPLIES_TAIL = `
## Replies
A fenced json block with one entry for every thread, in the order given:
\`\`\`json
[{"thread": 42, "action": "fixed|answered|declined", "reply": "the reply to post", "commit": "short sha or empty", "lesson": "one sentence for the crew, or empty", "role": "the role that should learn it"}]
\`\`\``;

/** The "## Replies" block of the fixer's report, checked against the threads it was given. */
export function parseReplies(text, threadIds, roleIds = []) {
  const sec = /##\s*Replies\b[^\n]*\n([\s\S]*)$/i.exec(String(text || ''));
  if (!sec) return [];
  const block = /```(?:json)?\s*([\s\S]*?)```/i.exec(sec[1]);
  let list;
  try { list = JSON.parse(block ? block[1] : sec[1]); } catch { return []; }
  if (!Array.isArray(list)) return [];
  const ids = new Set((threadIds || []).map(Number));
  const seen = new Set();
  const out = [];
  for (const r of list) {
    const thread = Number(r && r.thread);
    if (!ids.has(thread) || seen.has(thread)) continue;
    const reply = str(r.reply, 4000);
    if (!reply) continue;
    seen.add(thread);
    out.push({
      thread,
      action: REPLY_ACTIONS.includes(r.action) ? r.action : 'answered',
      reply,
      commit: /^[0-9a-f]{4,40}$/i.test(str(r.commit, 40)) ? str(r.commit, 40) : '',
      lesson: str(r.lesson, 240),
      role: roleIds.includes(r.role) ? r.role : '',
    });
  }
  return out;
}

/** The lessons the comments taught, each naming the role that should follow it. */
export function lessonsFromReplies(replies, roleName = id => id) {
  return (replies || [])
    .filter(r => r.lesson && r.lesson.length >= 12 && r.action !== 'declined')
    .map(r => ({ text: `${r.role ? `${roleName(r.role)}: ` : ''}${r.lesson} (from a PR review comment)`, source: 'pr-comment' }));
}

/** Validate the owner's edited replies before posting: only known threads, non-empty text. */
export function repliesToPost(drafts, edits) {
  const byThread = new Map((drafts || []).map(r => [r.thread, r]));
  const out = [];
  for (const e of edits || []) {
    const d = byThread.get(Number(e && e.thread));
    if (!d || e.post === false || d.posted) continue;
    const text = str(e.reply == null ? d.reply : e.reply, 4000);
    if (text) out.push({ ...d, reply: text, resolve: !!e.resolve && d.action === 'fixed' });
  }
  return out;
}
