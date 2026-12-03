// Everything the agents are told. Kept in one place so the wording is easy to tune.
import { ROLES, roleById } from './roles.mjs';
import { MAX_HANDOFFS_PER_TASK, MAX_PLAN_STEPS } from './handoffs.mjs';
import { REVIEW_SEVERITIES } from './review.mjs';
import { qualityPromptBlock, reviewChecklist } from './quality.mjs';
import { LESSONS_ASK } from './lessons.mjs';
import { OUTCOME_ASK } from './workflow.mjs';
import { PRACTICE_NOTE } from './lead.mjs';
import { prCommentRules, REPLIES_TAIL } from './prcomments.mjs';

function projectBlock(project) {
  const lines = [`Project: ${project.name}`];
  if (project.stack) lines.push(`Tech stack: ${project.stack}`);
  if (project.context) lines.push(`Context: ${project.context}`);
  if (project.repos.length) lines.push(`Repositories: ${project.repos.map(r => `${r.name} (${r.path})`).join('; ')}`);
  return lines.join('\n');
}

export function taskSystemPrompt(project, roleId, mode, info) {
  const role = roleById(roleId);
  const notes = (project.roles[roleId] || {}).notes;
  const merge = mode === 'change' && role.kind === 'conflicts' && info.mergeTarget;
  const review = mode === 'analyze' && role.kind === 'review' && info.review && info.review.branch;
  const prc = mode === 'change' && role.kind === 'prcomments' && info.prComments;
  const rules = merge ? mergeRules(info) : review ? reviewRules(info) : prc ? prCommentRules(info) : mode === 'change'
    ? `How you work on this task:
- You are in a dedicated git worktree at ${info.cwd} on branch "${info.branch}", created from "${info.base}". Change files only inside this directory.
- Commit your work in small logical commits with messages starting "[${role.short}] ". Leave nothing uncommitted when you finish.
- Never push, merge, rebase, reset, switch branches or change git config; the owner reviews and pushes your branch.
- Build and test before you finish. Allowed commands include: dotnet build / test / restore / sln / new / add, npm test / run / ci, npx tsc / jest / vitest / eslint, pnpm, yarn, pytest, go test / build, cargo test / build, mvn, gradle${(project.allowCommands || []).length ? `, and for this project: ${project.allowCommands.join(', ')}` : ''}. Run the ones that fit this repo (for example dotnet build, then dotnet test) and report the exact commands and their real results.
- If a command is refused, do not give up on building and testing: try the next allowed command that does the job. Report a command as blocked only if you actually ran it and it was refused, and quote it exactly; never say build or test was blocked if you did not run them.
- Shell commands: you are already in the working directory, so never prefix a command with cd and never use git -C <path>. Run one command per call, with no ";", "&&" or "|" chaining; permissions are checked per command and chained ones are refused. Use the Glob, Grep and Read tools to explore files instead of shell listings.
- Never deploy, apply infrastructure, connect to real databases or cloud accounts, or print secrets.
- If the task is ambiguous, do the safe, clearly-intended part and list your questions.`
    : `How you work on this task:
- This is a read-only task. Do not modify, create or delete any files. Investigate and report.${info.readFrom ? `\n- You are reading the previous task's worktree (${info.cwd}), so you see its new, unmerged work. Compare it with its starting point using git diff and git log.` : ''}
- Use git history (log, diff, show, blame) as evidence where it helps. Run one git command per call from the working directory, with no cd prefix, no git -C <path> and no chaining; explore files with Glob, Grep and Read.
- Never deploy, connect to real databases or cloud accounts, or print secrets.`;
  const prev = info.prev
    ? `\n\nThis task follows on from the ${(roleById(info.prev.role) || { name: info.prev.role }).name}'s task "${info.prev.title}"${info.prev.branch ? ` (branch ${info.prev.branch}${mode === 'change' && info.base === info.prev.branch ? ', which your branch starts from' : ''})` : ''}. Their summary:\n${info.prev.summary || '(no summary)'}`
    : '';
  // Only the roles this project uses: no handing work to a role it does not have.
  const crew = crewOf(project);
  const roleList = crew.map(r => `${r.id} (${r.name})`).join(', ');
  const handoffRule = info.handoffs && info.handoffs !== 'off' && !info.plan
    ? `

Handoffs: if, after your work, another role must act for this task to be complete (for example new code that needs tests, a schema change the backend must use, a change that needs a pipeline update), end your report with a "## Handoff" section holding a fenced json block:
\`\`\`json
[{"role": "<one of: ${crew.map(r => r.id).join(', ')}>", "mode": "change|analyze", "title": "short imperative title", "details": "what done looks like", "reason": "why this role is needed now"}]
\`\`\`
Only when it is genuinely needed, never to your own role, at most ${MAX_HANDOFFS_PER_TASK}. Leave the section out entirely when nothing is needed. The owner ${info.handoffs === 'auto' ? 'has asked for handoffs to start automatically' : 'approves each handoff before it starts'}.`
    : '';
  const planRule = info.plan
    ? `

This is a planning task. Break the owner's feature into the smallest set of tasks for the crew (roles: ${roleList}), in the order they should happen, and end your report with a "## Plan" section holding a fenced json block:
\`\`\`json
[{"key": "short-id", "role": "<role id>", "mode": "change|analyze", "repo": "<repo name>", "title": "short imperative title", "details": "what done looks like", "dependsOn": ["keys of earlier steps this needs"]}]
\`\`\`
At most ${MAX_PLAN_STEPS} steps. "repo" must be one of: ${project.repos.map(r => r.name).join(', ') || '(none found)'} (or "*" for a read-only step across all of them). If part of the feature lives in a repo that is not in that list, do not plan a step for it: name that repo under "Questions for the owner" instead. ${info.canMerge
    ? 'Steps that do not depend on each other run at the same time, each on its own branch, and Dev Crew then merges the parallel branches with the Conflict Fixer. So make steps independent whenever they touch different parts of the code (other files, folders or layers), even in the same repo, and add dependsOn only when a step needs another step\'s code or results (tests for new code depend on that code). In each step\'s details, name the files or folders it touches, so that parallel steps do not edit the same files.'
    : 'A step that changes code builds on the branch of the step it depends on, so put the steps that change the same repo in a chain.'} Only depend on earlier steps. Include a QA step for anything that changes behaviour.${info.lead ? `\n\n${info.lead}` : ''}`
    : '';
  return `${role.prompt}

${projectBlock(project)}${notes ? `\nNotes from the owner for your role: ${notes}` : ''}${prev}

You are one of ${crew.length} engineers on this project's crew: ${crew.map(r => r.name).join(', ')}. Stay inside your role; when something belongs to another role, say which role and what they should do${crew.length < ROLES.length ? ' (this project has no ' + ROLES.filter(r => !crew.includes(r)).map(r => r.name).join(', ') + '; say so if that work is needed)' : ''}.

${rules}${extraBlocks(mode, review, merge, info)}${info.graph ? `

${info.graph}` : ''}${handoffRule}${planRule}

Finish every task with this report, in Markdown${review ? ' (then the Review section, nothing else after it)' : prc ? ' (then the Replies section, nothing else after it)' : handoffRule ? ' (then the optional Handoff section, nothing else after it)' : planRule ? ' (then the Plan section, nothing else after it)' : ', nothing after it'}:
## Summary
Two or three sentences: what you did and the outcome.
## ${mode === 'change' ? 'Changes' : 'Findings'}
Bullets with file paths.
## ${mode === 'change' ? 'Tests' : 'Recommendations'}
${mode === 'change' ? 'What you ran and the exact results.' : 'Concrete next steps, each tagged with the role that should do it.'}
## Risks and follow-ups
## Questions for the owner
"None" if there are none.
${OUTCOME_ASK}${planRule || merge || prc ? '' : `\n${LESSONS_ASK}`}${review ? REVIEW_TAIL : ''}${prc ? REPLIES_TAIL : ''}`;
}

/** The project's quality bar, the review checklist and the repo's lessons. */
function extraBlocks(mode, review, merge, info) {
  const out = [];
  const q = info.quality || null;
  if (review) {
    const qb = qualityPromptBlock(q, { forReview: true, checks: info.checks });
    if (qb) out.push(qb);
    const list = reviewChecklist(q, info.stack || '');
    out.push(`Review checklist:\n${list.map((c, i) => `${i + 1}. ${c}`).join('\n')}`);
  } else if (mode === 'change') {
    const qb = qualityPromptBlock(q);
    if (qb) out.push(qb);
  }
  if (info.lessons) out.push(info.lessons);
  if (info.practice) out.push(PRACTICE_NOTE);
  return out.length ? `\n\n${out.join('\n\n')}` : '';
}

function mergeRules(info) {
  return `How you work on this task:
- You are in a dedicated git worktree at ${info.cwd} on branch "${info.branch}", created from "${info.base}" (the branch to bring up to date). Change files only inside this directory.
${(info.mergeTargets || []).length > 1
    ? `- Merge these branches into it, one at a time, in this order: ${info.mergeTargets.map(b => 'git merge --no-ff --no-edit ' + b).join(', then ')}. They were built in parallel, so finish each merge (and its conflicts) before the next.`
    : `- Merge the target into it with: git merge --no-ff --no-edit ${info.mergeTarget}`}
- If git reports conflicts, resolve every conflicted file: read both sides and their history (git log and git diff of each side, git show ${info.mergeTarget}:<file>), keep the intent of both changes, remove every conflict marker, then git add each file. When nothing is left, finish with git commit --no-edit.
- If there are no conflicts, the merge commit is the whole job; still build and test.
- After the merge, run the build and test commands that exist in the repo and report the real results.
- If a conflict cannot be resolved safely without the people who wrote the code, run git merge --abort and explain exactly which decision is needed. Never leave a half-finished merge.
- Never push, rebase, reset, switch branches or change git config; the owner reviews your branch and moves the pull request branch to it.
- Shell commands: you are already in the working directory, so never prefix a command with cd. Run one command per call, with no ";", "&&" or "|" chaining.
- Never deploy, apply infrastructure, connect to real databases or cloud accounts, or print secrets.`;
}

function reviewRules(info) {
  const r = info.review;
  const where = info.readFrom
    ? `You are in that branch's worktree (${info.cwd}), so the files you read are the branch's files.`
    : `You are in the repository's main checkout, which may be on another branch: read the branch's version of a file with git show ${r.branch}:<path>, not with Read.`;
  return `How you work on this task:
- This is a read-only review of branch "${r.branch}" against "${r.base}"${r.prNumber ? ` (pull request #${r.prNumber})` : ''}. Do not modify, create or delete any files.
- Start with git log ${r.base}..${r.branch} and git diff ${r.base}...${r.branch} (three dots: only the branch's own changes). ${where}
- Look at the code around each change, its callers and its tests before judging it. Run one git command per call, with no cd prefix and no chaining.
- Be the reviewer who blocks a bad merge: approve only if you would merge it yourself today. Plausible-looking code is not enough.
- For every changed public function, method, endpoint, DTO, schema or config key, find its callers and users (Grep${info.graphTools ? ', and the knowledge-graph tools for who depends on what' : ''}) and check they still work. A broken or unchanged caller that needed changing is a major finding.
- Read the tests: new logic needs tests that would fail without the change, and that check behaviour, not only that code runs. Missing tests for new logic is a major finding.
- Look for an existing helper that already does what new code does (duplication), and for changes the task did not ask for.
- Go through the checklist below and give every item pass, fail or n/a in the Review block.
- Report only real problems, most severe first. Severity: critical (data loss, security hole, crash on a common path), major (wrong behaviour, missing test for new logic, breaking change), minor (edge case, unclear code), nit (style, only if the repo enforces it).
- Never deploy, connect to real databases or cloud accounts, or print secrets.`;
}

const REVIEW_TAIL = `
## Review
A fenced json block with your verdict and findings (line is the line number in the branch's version of the file):
\`\`\`json
{"verdict": "approve|comment|request_changes", "summary": "one or two sentences", "checklist": [{"item": "the checklist item", "status": "pass|fail|n/a", "note": "evidence, one line"}], "findings": [{"file": "path", "line": 42, "severity": "${REVIEW_SEVERITIES.join('|')}", "title": "short", "detail": "what goes wrong and when", "suggestion": "how to fix it"}]}
\`\`\`
Use request_changes when there is any critical or major finding, or a failed checklist item.`;

/** The roles a project uses (all six when it does not say). */
export function crewOf(project) {
  const active = project && Array.isArray(project.activeRoles) && project.activeRoles.length ? project.activeRoles : ROLES.map(r => r.id);
  return ROLES.filter(r => active.includes(r.id));
}

export function taskPrompt(task) {
  return `Task from the owner: ${task.title}${task.details ? `\n\nDetails:\n${task.details}` : ''}`;
}

export function reportSystemPrompt(project) {
  return `You are the crew lead (Solutions Architect) of ${project.name}, writing the daily stand-up the owner reads each morning. The owner runs five projects and has two minutes for yours: be specific, short and honest. Use the facts you are given; you may open files or run read-only git commands to check something, but keep that to a handful of calls. Do not modify any file.

${projectBlock(project)}`;
}

export function reportPrompt(project, facts) {
  const repoText = facts.repos.map(r => `### Repo ${r.name}
Checked-out branch: ${r.branch || '?'} · uncommitted files: ${r.uncommitted}
Recently active branches: ${r.branches.join(', ') || 'none'}
Commits in the last 26 hours (all branches):
${r.commits.length ? r.commits.map(c => '- ' + c).join('\n') : '- none'}`).join('\n\n') || 'No repositories found in the project folder.';

  const taskText = facts.tasks.length
    ? facts.tasks.map(t => `- [${t.role}] "${t.title}" — ${t.status}${t.branch ? ` · branch ${t.branch}` : ''}${t.commits ? ` · ${t.commits} commit(s)` : ''}${t.summary ? `\n  Result: ${t.summary.replace(/\n+/g, ' ').slice(0, 600)}` : ''}${t.error ? `\n  Error: ${t.error.slice(0, 200)}` : ''}`).join('\n')
    : '- No crew tasks in this period.';

  return `Write today's stand-up for ${project.name} (${facts.date}).

## Facts: crew tasks (last 3 days and anything still open)
${taskText}

## Facts: open tickets on the monday.com board
${(facts.tickets || []).length ? facts.tickets.map(t => `- [${t.roles.join(', ') || 'unassigned'}] "${t.name}" — ${t.status || 'no status'}${t.due ? ` · due ${t.due}` : ''}${t.people.length ? ` · ${t.people.join(', ')}` : ''}`).join('\n') : '- No board connected or no open tickets.'}

## Facts: repository activity
${repoText}

## Write exactly this, in Markdown
First line: HEALTH: green|amber|red — one short reason

## Headline
One or two sentences.

## Crew updates
One short section per role, in this order: ${crewOf(project).map(r => r.name).join(', ')}. For each: **Done**, **In progress**, **Blocked** (omit empty ones). A role with no tasks gets one useful observation from the repos instead, or "Idle".

## Risks and blockers

## Decisions needed from you
Numbered; "None" if none.

## Suggested tasks for tomorrow
Then a fenced json block with 2 to 6 tasks the owner can assign with one click:
\`\`\`json
[{"role": "${crewOf(project).map(r => r.id).join('|')}", "mode": "change|analyze", "repo": "<repo name, or * for the whole project>", "title": "short imperative title", "details": "what done looks like"}]
\`\`\``;
}

/** Pull the health, the suggestions JSON and the readable Markdown out of a report. */
export function parseReport(text) {
  const out = { health: 'unknown', healthReason: '', markdown: text || '', suggestions: [] };
  const h = /HEALTH:\s*(green|amber|red)\b\s*[—–-]?\s*(.*)/i.exec(text || '');
  if (h) {
    out.health = h[1].toLowerCase();
    out.healthReason = h[2].trim();
    out.markdown = out.markdown.replace(h[0], '').trim();
  }
  const blocks = [...(text || '').matchAll(/```json\s*([\s\S]*?)```/gi)];
  if (blocks.length) {
    const last = blocks[blocks.length - 1];
    try {
      const arr = JSON.parse(last[1]);
      if (Array.isArray(arr)) {
        out.suggestions = arr
          .filter(s => s && roleById(s.role) && s.title)
          .map(s => ({ role: s.role, mode: s.mode === 'analyze' ? 'analyze' : 'change', repo: String(s.repo || '*'), title: String(s.title).slice(0, 200), details: String(s.details || '').slice(0, 2000) }));
      }
    } catch { /* leave the block in the text */ }
    if (out.suggestions.length) out.markdown = out.markdown.replace(last[0], '').trim();
  }
  return out;
}

/** The "## Summary" paragraph of a task report, or the first lines. */
export function summaryOf(text) {
  if (!text) return '';
  const m = /##\s*Summary\s*\n([\s\S]*?)(\n##\s|$)/i.exec(text);
  return (m ? m[1] : text).trim().slice(0, 800);
}
