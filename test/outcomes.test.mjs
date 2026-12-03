import test from 'node:test';
import assert from 'node:assert/strict';
import { parseOutcome, needsYouFor, needsYouText, OUTCOME_ASK } from '../lib/workflow.mjs';
import { lessonsFromTask, refusedLesson, parseLessons, LESSONS_ASK } from '../lib/lessons.mjs';
import { depsState } from '../lib/handoffs.mjs';
import { leadState } from '../lib/lead.mjs';
import { toolPolicy } from '../lib/claude.mjs';
import { taskSystemPrompt } from '../lib/prompts.mjs';

test('the outcome line is read in the forms agents write it', () => {
  assert.deepEqual(parseOutcome('## Summary\nx\n## Outcome\nblocked: the Angular portal is not in this project\n## Lessons\nNone'), { state: 'blocked', reason: 'the Angular portal is not in this project' });
  assert.deepEqual(parseOutcome('## Outcome\n`done`'), { state: 'done', reason: '' });
  assert.deepEqual(parseOutcome('## Outcome\n**partial** — tests were not run'), { state: 'partial', reason: 'tests were not run' });
  assert.deepEqual(parseOutcome('## outcome\n- Blocked - dotnet build was refused'), { state: 'blocked', reason: 'dotnet build was refused' });
  assert.equal(parseOutcome('## Summary\nAll good.'), null);
});

const wf = { fixRounds: 1 };

test('a run that did not do the work needs the owner, not Done', () => {
  // the agent said so
  assert.equal(needsYouFor({ mode: 'analyze' }, { state: 'blocked', reason: 'no UI code here' }, wf).kind, 'blocked');
  assert.equal(needsYouFor({ mode: 'change' }, { state: 'partial', reason: 'tests not run' }, wf).kind, 'partial');
  // a change task that changed nothing and did not say that was right
  assert.equal(needsYouFor({ mode: 'change', noChanges: true }, null, wf).kind, 'no-changes');
  assert.equal(needsYouFor({ mode: 'change', noChanges: true }, { state: 'done', reason: '' }, wf), null);
  // the PR Comment Fixer may only answer questions; reviews and merges are judged elsewhere
  assert.equal(needsYouFor({ mode: 'change', noChanges: true, prComments: {} }, null, wf), null);
  // a normal finished run
  assert.equal(needsYouFor({ mode: 'change', git: { commits: ['a'] } }, { state: 'done' }, wf), null);
  assert.equal(needsYouFor({ mode: 'analyze' }, null, wf), null);
});

test('failing checks go to the owner once the fix-up rounds are used, not before', () => {
  const checks = [{ label: 'Tests', ok: false }];
  assert.equal(needsYouFor({ mode: 'change', checks, fixups: 0 }, { state: 'done' }, wf), null); // a fix-up round comes first
  const ny = needsYouFor({ mode: 'change', checks, fixups: 1 }, { state: 'done' }, wf);
  assert.equal(ny.kind, 'checks');
  assert.equal(ny.reason, 'Tests still fail after 1 fix-up round.');
  assert.equal(needsYouFor({ mode: 'change', checks, fixups: 0 }, { state: 'done' }, { fixRounds: 0 }).reason, 'Tests still fail.');
  assert.equal(needsYouFor({ mode: 'change', checks: [{ label: 'Tests', ok: false, preexisting: true }], fixups: 1 }, null, wf), null);
  assert.equal(needsYouText({ kind: 'blocked', reason: 'x' }), 'Blocked: x');
});

test('steps after a task that needs the owner wait for them', () => {
  const tasks = { a: { id: 'a', title: 'Audit', status: 'blocked', needsYou: { kind: 'blocked', reason: 'no UI code' } } };
  assert.equal(depsState({ dependsOn: ['a'] }, id => tasks[id]).state, 'blocked');
  tasks.a.status = 'done'; // accepted
  assert.equal(depsState({ dependsOn: ['a'] }, id => tasks[id]).state, 'ready');
});

test('a lead that stops to ask says why', () => {
  const root = { id: 'r', lead: {}, status: 'blocked', needsYou: { kind: 'blocked', reason: 'the ticket names no bugs' } };
  assert.match(leadState(root, [root]).why, /needs you before the work is split: the ticket names no bugs/);
});

test('blocked runs and refusals become lessons that say what to do', () => {
  const l = lessonsFromTask({ needsYou: { kind: 'blocked', reason: 'this repo has no front-end code; the Angular portal is a separate repo' }, refused: [] });
  assert.equal(l[0].source, 'blocked');
  assert.match(l[0].text, /blocked because: this repo has no front-end code/);
  assert.equal(lessonsFromTask({ needsYou: { kind: 'checks', reason: 'Tests still fail.' } }).length, 0); // the checks lesson covers that
  assert.equal(refusedLesson({ command: 'git -C /c/DataEz_Repos/DataEzapi branch -a' }), '`git -C <path>` is refused: you are already in the repo, so run `git branch -a` without -C.');
  assert.match(refusedLesson({ command: 'cd src && npm test' }), /one command per call/);
  assert.match(refusedLesson({ command: 'curl https://x' }), /do not retry it.*Questions for the owner/);
  assert.deepEqual(parseLessons('## Lessons\nNone'), []);
});

test('every report states its outcome and lessons; no git -C; node checks allowed', () => {
  const p = { name: 'DataEz', repos: [{ name: 'DataEzapi', path: '/r' }], roles: {}, activeRoles: ['backend', 'qa'] };
  const sp = taskSystemPrompt(p, 'backend', 'change', { cwd: '/w', branch: 'b', base: 'main' });
  assert.ok(sp.includes(OUTCOME_ASK));
  assert.ok(sp.includes(LESSONS_ASK));
  assert.match(sp, /never use git -C <path>/);
  assert.match(taskSystemPrompt(p, 'backend', 'analyze', { cwd: '/w' }), /no git -C <path>/);
  const allowed = toolPolicy('change').allowed;
  assert.ok(allowed.includes('Bash(node --check:*)'));
  assert.ok(!toolPolicy('analyze').allowed.includes('Bash(node --check:*)'));
});
