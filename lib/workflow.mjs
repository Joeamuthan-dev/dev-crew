// What happens after a change task finishes, without the owner having to step in:
//  - checks failed → the same agent gets the exact errors and one more go (fix-up rounds)
//  - the branch is good → the Code Reviewer reviews it straight away (auto review)
// and which branch new work starts from when nobody picked one. Pure: no I/O.
import { failedChecks } from './quality.mjs';

export const MAX_FIX_ROUNDS = 3;

/** Workflow settings with defaults: auto review on, one fix-up round. */
export function cleanWorkflow(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const n = Number(r.fixRounds);
  return {
    autoReview: r.autoReview === undefined ? true : !!r.autoReview,
    fixRounds: Number.isInteger(n) && n >= 0 ? Math.min(n, MAX_FIX_ROUNDS) : 1,
  };
}

/** The follow-up an agent gets when Dev Crew's checks failed on its branch. */
export function fixupPrompt(failed, round, rounds) {
  const parts = failed.map(c => `### ${c.label} (\`${c.cmd}\`) failed${c.code >= 0 ? ` with exit code ${c.code}` : ''}\n\`\`\`\n${String(c.tail || '(no output)').slice(-2500)}\n\`\`\``);
  return `Dev Crew ran the project's checks on your branch, and these failed:

${parts.join('\n\n')}

Fix what they report, commit the fix, and run the same commands again before you finish. This is fix-up round ${round} of ${rounds}. If a failure is not caused by your change, or cannot be fixed safely, stop and say so in your report instead of working around it (never skip, delete or weaken tests to make them pass).`;
}

/** Whether a finished change task gets another go because its checks failed. */
export function needsFixup(t, wf) {
  return t.mode === 'change' && t.status === 'done' && !!t.worktree && !t.cleaned
    && failedChecks(t.checks).length > 0 && (t.fixups || 0) < wf.fixRounds;
}

/**
 * Whether a finished change task's branch should go to the Code Reviewer on its own.
 * ctx: { reviewerRole, kindOf(role), builtOn (another change task builds on this branch),
 *        reviewing (a review of this branch is queued or running) }
 */
export function shouldAutoReview(t, wf, ctx) {
  if (!wf.autoReview || !ctx.reviewerRole) return { ok: false, why: 'off' };
  if (t.mode !== 'change' || t.status !== 'done' || !t.branch || t.noChanges) return { ok: false, why: 'nothing to review' };
  if (!t.git || !(t.git.commits || []).length) return { ok: false, why: 'no commits' };
  if (ctx.kindOf(t.role) === 'review') return { ok: false, why: 'a review' };
  if (failedChecks(t.checks).length) return { ok: false, why: 'checks failed' };
  // a plan step that a later step builds on: the later step's branch holds this work, review that
  if (ctx.builtOn) return { ok: false, why: 'a later step builds on it' };
  if (ctx.reviewing) return { ok: false, why: 'already being reviewed' };
  // reviewed before, and nothing new since
  if ((t.reviewedCommits || 0) >= t.git.commits.length) return { ok: false, why: 'no new commits since the last review' };
  return { ok: true };
}

/**
 * The branch new work starts from when the owner did not pick one: the project's own setting,
 * then the repo's default branch (origin's HEAD, else main or master), and only then whatever
 * is checked out. Never a feature branch just because it happens to be checked out.
 */
export function pickBase({ projectBase = '', originHead = '', local = [], current = '' }) {
  if (projectBase) return { base: projectBase, why: 'the project\'s default branch' };
  const head = String(originHead || '').replace(/^origin\//, '');
  if (head && local.includes(head)) return { base: head, why: 'the repo\'s default branch' };
  if (head) return { base: `origin/${head}`, why: 'the repo\'s default branch (remote)' };
  for (const b of ['main', 'master', 'develop']) if (local.includes(b)) return { base: b, why: `the repo's ${b} branch` };
  return { base: current || 'HEAD', why: 'the checked-out branch (no main or master found)' };
}

/* ---------------- honest outcomes ---------------- */

/** What every report states, so a run that could not do the work never looks done. */
export const OUTCOME_ASK = `## Outcome
One line, exactly one of: \`done\` (you did what the task asked), \`partial: <what is left and why>\` (you did only part of it), or \`blocked: <why>\` (you could not do it: for example the code is not in this repo, a command you need was refused, or the task is too unclear to act on). Never write done when you did not do the work; the owner would rather know.`;

const clip = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);

/** The "## Outcome" line of a report: { state: 'done'|'partial'|'blocked', reason }, or null. */
export function parseOutcome(text) {
  const m = /^##\s*Outcome\b[^\n]*\n+\s*[-*]?\s*`?\**(done|partial|blocked)\**`?\s*(?:[:\-\u2013\u2014]\s*)?([^\n]*)/im.exec(String(text || ''));
  if (!m) return null;
  return { state: m[1].toLowerCase(), reason: clip(m[2].replace(/^`|`$/g, ''), 400) };
}

/**
 * Whether a run that ended normally still needs the owner, and why: the agent said it was
 * blocked or only partly done, a change task changed nothing without saying that was right, or
 * the project's checks still fail after the fix-up rounds. Returns null when it is really done.
 * t: the task after the run (mode, noChanges, checks, fixups, prComments, review, mergeTarget)
 */
export function needsYouFor(t, outcome, wf = { fixRounds: 1 }) {
  if (outcome && outcome.state === 'blocked') return { kind: 'blocked', reason: outcome.reason || 'The agent could not do it and gave no reason.' };
  if (outcome && outcome.state === 'partial') return { kind: 'partial', reason: outcome.reason || 'The agent did only part of it and gave no reason.' };
  const special = t.prComments || t.review || t.mergeTarget;
  if (t.mode === 'change' && t.noChanges && !special && !(outcome && outcome.state === 'done')) {
    return { kind: 'no-changes', reason: 'The agent made no changes and did not say that none were needed.' };
  }
  const bad = t.mode === 'change' ? failedChecks(t.checks) : [];
  if (bad.length && (t.fixups || 0) >= (wf.fixRounds || 0)) {
    const rounds = t.fixups || 0;
    return { kind: 'checks', reason: `${bad.map(c => c.label).join(', ')} still fail${rounds ? ` after ${rounds} fix-up round${rounds === 1 ? '' : 's'}` : ''}.` };
  }
  return null;
}

/** The line the owner sees on a task that needs them. */
export function needsYouText(ny) {
  if (!ny) return '';
  return { blocked: 'Blocked: ', partial: 'Only partly done: ', 'no-changes': 'No changes: ', checks: 'Checks fail: ' }[ny.kind] + ny.reason;
}
