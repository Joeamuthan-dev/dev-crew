// Dev Crew server: a queue of agent runs, a daily stand-up scheduler, a small JSON API and
// a live event stream for the dashboard. Listens on 127.0.0.1 only: these agents edit code.
import http from 'node:http';
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, loadConfig, refreshRepos } from './lib/config.mjs';
import { ROLES, roleById, roleKind, BUILT_IN_ROLES } from './lib/roles.mjs';
import { parseReview, reviewMarkdown, postReview } from './lib/review.mjs';
import * as G from './lib/git.mjs';
import { runClaude, claudeFeatures, describeEvent, toolPolicy, resetClaude } from './lib/claude.mjs';
import { settingsFromForm, maskSettings, PERMISSION_MODES } from './lib/settings.mjs';
import { collectRuns, summarize, runsCsv, filterRows, dayKey, trialJobs } from './lib/analytics.mjs';
import { taskSystemPrompt, taskPrompt, reportSystemPrompt, reportPrompt, parseReport, summaryOf } from './lib/prompts.mjs';
import { createStore, newId } from './lib/store.mjs';
import { createMonday } from './lib/monday.mjs';
import { search as searchPeople, directory, contactsFor } from './lib/people.mjs';
import { checkRequest } from './lib/guard.mjs';
import { resolveLimits, cleanLimits, estimate, queueEta, spendToday, limitState } from './lib/limits.mjs';
import { parseHandoffs, parsePlan, depsState, startPoint, handoffPolicy, MAX_CHAIN_DEPTH, integratePlan, planWaves } from './lib/handoffs.mjs';
import { runChecks, qualityAllowRules, suggestQuality, failedChecks } from './lib/quality.mjs';
import { fixupPrompt, needsFixup, shouldAutoReview, pickBase, parseOutcome, needsYouFor, needsYouText } from './lib/workflow.mjs';
import { parseLessons, lessonsFromTask, addLessons, lessonsPromptBlock, lessonKey, rank } from './lib/lessons.mjs';
import { planHousekeeping, planSummary, planIsEmpty } from './lib/housekeeping.mjs';
import { gatherFacts, runPlan, clearTmp, canonical } from './lib/cleanup.mjs';
import { detectProject, findRepos, detectRepo } from './lib/detect.mjs';
import { refusedCommands, mergeRefused, ruleProblem } from './lib/permissions.mjs';
import { findGraph, graphDigest, graphPromptBlock, graphifyMcpCommand, graphToolRules, graphStats, graphUpdateDue, graphifyCommand, GRAPH_UPDATE_MODES } from './lib/graph.mjs';
import { INTEGRATION_PRESETS, cleanIntegration, maskIntegrations, toolsFor, mcpFor, integrationsPromptBlock, webhooksFor, webhookBody, sendWebhook, testStdio, testHttp, writeMcpServers } from './lib/integrations.mjs';
import { showToast, toastSupported, createActionLinks } from './lib/toast.mjs';
import { detectAlerts } from './public/alerts.js';
import { leadState, leadTree, startOf, leadPromptBlock } from './lib/lead.mjs';
import { parseAzdoRemote, openThreads, createAzdo, prWebUrl } from './lib/azdo.mjs';
import { threadsText, parseReplies, lessonsFromReplies, repliesToPost } from './lib/prcomments.mjs';
import { readRaw, writeRaw, projectFromForm, upsertProject, removeProject, peopleFromForm } from './lib/configfile.mjs';

const DATA = path.join(ROOT, 'data');
const WT_DIR = path.join(DATA, 'worktrees');
const TMP = path.join(DATA, 'tmp');
const PUBLIC = path.join(ROOT, 'public');

let cfg = loadConfig();
const LISTEN_PORT = cfg.settings.port; // fixed for the life of the process
const store = createStore(DATA);
clearTmp(TMP); // system-prompt files left by runs that were interrupted
const monday = createMonday(() => cfg);
async function refreshMonday(projectId) {
  await monday.refresh(projectId);
  emit('monday', monday.snapshot());
}
setInterval(() => refreshMonday().catch(e => console.warn(e.message)), 120000);
const S = store.state;

for (const t of S.tasks) {
  // tasks from before "No changes" existed: a finished change task with no commits made nothing
  if (t.status === 'done' && t.mode === 'change' && t.git && !t.git.commits.length && !t.git.uncommitted && !t.mergeTarget) t.noChanges = true;
  if (t.status === 'running') { t.status = 'failed'; t.error = 'Interrupted: the server stopped during this run. Send a follow-up to continue it.'; }
}
// Tasks from before refused commands were kept on the task: read them back from the log once.
for (const t of S.tasks.slice(0, 60)) {
  if (t.refused) continue;
  try {
    const fresh = [];
    for (const l of store.readLog(t.id)) {
      const m = l.kind === 'warn' && /^Blocked by the crew's permissions: (.*)$/s.exec(l.text || '');
      if (!m) continue;
      for (const part of m[1].split(' · ')) {
        const i = part.indexOf(': ');
        if (i > 0) fresh.push({ tool: part.slice(0, i), command: part.slice(i + 2).trim() });
      }
    }
    if (fresh.length) t.refused = mergeRefused([], refusedCommands(fresh.map(f => ({ tool_name: f.tool, tool_input: { command: f.command } }))));
  } catch { /* no log */ }
}
for (const r of S.reports) {
  if (r.status === 'running' || r.status === 'queued') { r.status = 'failed'; r.error = 'Interrupted: the server stopped before this report finished.'; }
}
const project = id => cfg.projects.find(p => p.id === id);
// A role can leave the config (a custom one removed) while old tasks still name it.
const roleName = id => (roleById(id) || {}).name || id;
const todayStr = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// The very first start counts as today's run, so installing doesn't fire five reports at once.
if (!S.meta.lastDaily) S.meta.lastDaily = todayStr();
store.save();

/* ---------------- live events ---------------- */

const clients = new Set();
function emit(type, data) {
  const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(msg);
}
setInterval(() => { for (const res of clients) res.write(': ping\n\n'); }, 25000);

function touchTask(t) { store.save(); emit('task', t); queueChanged(); }
function touchReport(r) { store.save(); emit('report', r); queueChanged(); }

// ETAs and spend depend on every job, so send them once after a burst of changes.
let queueTimer = null;
function queueChanged() {
  if (queueTimer) return;
  queueTimer = setTimeout(() => { queueTimer = null; emitQueue(); }, 200);
}
function emitQueue() {
  if (!clients.size) return;
  emit('queue', { etas: etas(), spend: spendView() });
}
setInterval(emitQueue, 30000);
function log(id, kind, text) {
  const entry = { at: Date.now(), kind, text };
  store.appendLog(id, entry);
  emit('log', { id, ...entry });
}

/* ---------------- the queue ---------------- */

const running = new Map(); // job id -> { kill, cancelled }

const taskById = id => S.tasks.find(x => x.id === id);

function nextJob() {
  let best = null;
  for (const t of S.tasks) {
    if (t.status !== 'queued' || (best && t.queuedAt >= best.job.queuedAt)) continue;
    if (depsState(t, taskById).state !== 'ready') continue; // waits for the tasks it depends on
    best = { kind: 'task', job: t };
  }
  for (const r of S.reports) if (r.status === 'queued' && (!best || r.queuedAt < best.job.queuedAt)) best = { kind: 'report', job: r };
  return best;
}

/* ---------------- limits, estimates and ETA ---------------- */

const jobModel = j => j.kind === 'report'
  ? cfg.settings.reportModel || cfg.settings.model
  : j.model || ((project(j.projectId) || { roles: {} }).roles[j.role] || {}).model || cfg.settings.model;

const taskText = t => `${t.title || ''}\n${t.details || ''}`;

/** Every finished run, with the task's project, role, mode and wording, to learn estimates from. */
function runHistory() {
  const out = [];
  // Only a task's first run describes the task as typed; follow-ups are a different amount of work.
  for (const t of S.tasks) for (const r of t.runs || []) out.push({ projectId: t.projectId, role: t.role, mode: t.mode, model: r.model, ok: r.ok, wallMs: r.wallMs, costUsd: r.costUsd, turns: r.turns, text: r.kind === 'task' ? taskText(t) : '' });
  for (const rp of S.reports) for (const r of rp.runs || []) out.push({ projectId: rp.projectId, role: 'report', mode: 'report', model: r.model, ok: r.ok, wallMs: r.wallMs, costUsd: r.costUsd, turns: r.turns });
  return out;
}

function estimateFor({ projectId, role, mode, model, text = '' }) {
  return estimate(runHistory(), { projectId, role, mode, model, text });
}

function limitsFor(job) {
  const p = project(job.projectId);
  if (job.kind === 'report' || !job.role) return resolveLimits(cfg.settings.limits, p && p.limits);
  return resolveLimits(cfg.settings.limits, p && p.limits, p && (p.roles[job.role] || {}).limits, job.limits);
}

const todaysSpend = () => spendToday([...S.tasks, ...S.reports]);

/** True when today's spend has reached the daily limit: queued runs wait. */
function dailyLimitReached() {
  const daily = cfg.settings.limits.dailyBudgetUsd;
  return daily > 0 && todaysSpend() >= daily;
}

function spendView() {
  const today = todaysSpend();
  const daily = cfg.settings.limits.dailyBudgetUsd;
  return { today, daily, state: limitState(today, daily, cfg.settings.limits.warnAt), paused: dailyLimitReached() };
}

function etas() {
  // A task keeps the estimate made from its wording when it was assigned; reports use history.
  const est = j => (j.kind === 'task' && j.estimate ? j.estimate : estimateFor({ projectId: j.projectId, role: j.role, mode: j.mode || 'report', model: jobModel(j), text: j.kind === 'task' ? taskText(j) : '' })).wallMs.p50;
  const jobs = [...S.tasks.map(t => ({ ...t, kind: 'task' })), ...S.reports.map(r => ({ ...r, kind: 'report', mode: 'report' }))];
  return queueEta({
    now: Date.now(),
    slots: cfg.settings.maxConcurrent,
    paused: dailyLimitReached(),
    running: jobs.filter(j => j.status === 'running').map(j => ({ id: j.id, startedAt: j.startedAt, estMs: est(j) })),
    queued: jobs.filter(j => j.status === 'queued').sort((a, b) => a.queuedAt - b.queuedAt).map(j => ({ id: j.id, estMs: est(j) })),
  });
}

/** Stops a run at its time limit, with a warning in the log first. Returns a cancel function. */
function watchTimeout(job, limits, handle) {
  const ms = limits.taskTimeoutMin * 60000;
  if (!ms) return () => {};
  const warn = setTimeout(() => log(job.id, 'warn', `${Math.round(limits.warnAt * 100)}% of the ${limits.taskTimeoutMin}-minute time limit used.`), ms * limits.warnAt);
  const stop = setTimeout(() => {
    handle.limitHit = 'timeout';
    log(job.id, 'warn', `Time limit reached (${limits.taskTimeoutMin} min). Stopping the run.`);
    if (handle.kill) handle.kill();
  }, ms);
  return () => { clearTimeout(warn); clearTimeout(stop); };
}

/**
 * Queued tasks whose dependency failed, was cancelled or stopped become 'blocked'; blocked tasks
 * go back to the queue once that dependency is done (for example after Continue).
 */
function refreshBlocked() {
  for (const t of S.tasks) {
    if (!(t.dependsOn || []).length || (t.status !== 'queued' && t.status !== 'blocked') || t.needsYou) continue;
    const d = depsState(t, taskById);
    if (d.state === 'blocked' && t.status === 'queued') {
      t.status = 'blocked';
      t.error = d.reason;
      touchTask(t);
    } else if (d.state !== 'blocked' && t.status === 'blocked') {
      t.status = 'queued';
      t.error = '';
      t.queuedAt = Date.now();
      touchTask(t);
    }
  }
}

let budgetNoticeDay = '';
function pump() {
  refreshBlocked();
  while (running.size < Math.max(1, cfg.settings.maxConcurrent)) {
    const next = nextJob();
    if (!next) return;
    if (dailyLimitReached()) {
      if (budgetNoticeDay !== todayStr()) {
        budgetNoticeDay = todayStr();
        console.log(`Daily spend limit ($${cfg.settings.limits.dailyBudgetUsd}) reached: queued runs wait until tomorrow or until the limit is raised.`);
        emitQueue();
      }
      return;
    }
    const handle = { kill: null, cancelled: false };
    running.set(next.job.id, handle);
    next.job.status = 'running';
    next.job.startedAt = Date.now();
    (next.kind === 'task' ? execTask(next.job, handle) : execReport(next.job, handle))
      .catch(e => console.error('job crashed', e))
      .finally(() => { running.delete(next.job.id); pump(); });
  }
}

/**
 * Keep one entry per Claude run on a task or report (a follow-up is a new run), plus running
 * totals. This is what run-time estimates and the cost analytics page are built from.
 */
function recordRun(job, res, model, kind) {
  const s = res.stats || {};
  const tokens = s.tokens || { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  (job.runs = job.runs || []).push({
    at: Date.now(), kind, model: (s.models && s.models[0]) || model || '', ok: !!res.ok,
    costUsd: res.costUsd, turns: res.turns, wallMs: s.wallMs || 0, apiMs: s.apiMs || 0, tokens,
  });
  const tot = job.tokens || { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const k of Object.keys(tot)) tot[k] += tokens[k] || 0;
  job.tokens = tot;
  job.wallMs = (job.wallMs || 0) + (s.wallMs || 0);
}

/**
 * The project's knowledge graph for one run (project option "knowledgeGraph"): a digest in the
 * system prompt ("summary"), or graphify's read-only graph tools over MCP ("tools").
 */
function graphContext(p, repo, t, tmpDir) {
  const out = { block: '', mcp: '', tools: [] };
  const mode = p.knowledgeGraph || 'off';
  if (mode === 'off') return out;
  const where = repo || (p.repos.length === 1 ? p.repos[0] : null);
  const g = where && findGraph(where.path);
  if (!g) {
    log(t.id, 'warn', `The knowledge graph is on for ${p.name}, but ${where ? where.name : 'this task'} has no graphify-out folder. Run graphify there first; this run goes without it.`);
    return out;
  }
  if (mode === 'summary' && g.report) {
    out.block = graphPromptBlock('summary', { digest: graphDigest(fs.readFileSync(g.report, 'utf8')), builtAt: g.builtAt });
  } else if (mode === 'tools' && g.graph) {
    out.servers = { graphify: { type: 'stdio', command: graphifyMcpCommand(), args: [g.graph] } };
    out.tools = graphToolRules();
    out.block = graphPromptBlock('tools', { builtAt: g.builtAt });
  }
  if (out.block) log(t.id, 'sys', `Using the knowledge graph of ${where.name} (${mode === 'tools' ? 'graph tools' : 'digest in the prompt'})`);
  return out;
}

/* ---------------- the knowledge graph: view, status and updates ---------------- */

// One graphify update at a time (it is CPU-heavy); state per project repo for the Graph tab.
const graphJobs = new Map(); // "projectId:repo" -> { running, startedAt, endedAt, ok, error, why, output }
let graphChain = Promise.resolve();

/** Re-extract a repo's graph with `graphify update` (code only, no LLM, so no cost). */
function runGraphUpdate(p, repo, why = 'manual') {
  const key = `${p.id}:${repo.name}`;
  const cur = graphJobs.get(key);
  if (cur && (cur.running || cur.queued)) return cur;
  const job = { queued: true, running: false, why, output: '' };
  graphJobs.set(key, job);
  emit('graph', { projectId: p.id, repo: repo.name, ...job });
  graphChain = graphChain.then(() => new Promise(resolve => {
    Object.assign(job, { queued: false, running: true, startedAt: Date.now() });
    emit('graph', { projectId: p.id, repo: repo.name, ...job });
    let child;
    try {
      child = spawn(graphifyCommand(), ['update', repo.path], { cwd: repo.path, windowsHide: true, env: process.env });
    } catch (e) {
      Object.assign(job, { running: false, ok: false, error: e.message, endedAt: Date.now() });
      emit('graph', { projectId: p.id, repo: repo.name, ...job });
      return resolve();
    }
    const keep = d => { job.output = (job.output + d).slice(-4000); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const done = (code, err) => {
      const ok = !err && code === 0;
      // graphify skips the rebuild when no tracked code file changed: say so, and remember the check
      job.unchanged = ok && /none of the .* files differ|skipping rebuild/i.test(job.output);
      Object.assign(job, { running: false, ok, endedAt: Date.now(), error: ok ? '' : (err ? err.message : (job.output.trim().split('\n').slice(-3).join(' ') || `graphify exited with code ${code}`)).slice(0, 400) });
      console.log(`graph ${ok ? 'updated' : 'update failed'}: ${p.name}/${repo.name} (${why}, ${Math.round((job.endedAt - job.startedAt) / 1000)}s)`);
      emit('graph', { projectId: p.id, repo: repo.name, ...job });
      resolve();
    };
    child.on('error', e => done(-1, /ENOENT/.test(e.message) ? new Error('graphify was not found. Install it with: uv tool install graphifyy') : e));
    child.on('close', code => done(code));
  }));
  return job;
}

/** What the Graph tab shows for each repo of a project. */
async function graphInfo(p) {
  refreshRepos(p);
  const out = [];
  for (const repo of p.repos) {
    const g = findGraph(repo.path);
    const job = graphJobs.get(`${p.id}:${repo.name}`) || null;
    const row = { repo: repo.name, exists: !!(g && g.graph), builtAt: g ? g.builtAt : 0, hasView: !!(g && fs.existsSync(path.join(g.dir, 'graph.html'))), job };
    if (g && g.report) Object.assign(row, graphStats(fs.readFileSync(g.report, 'utf8')));
    if (g && g.builtAt) {
      const since = new Date(g.builtAt).toISOString();
      row.commitsSince = Number(await G.git(repo.path, ['rev-list', '--count', `--since=${since}`, 'HEAD'], { allowFail: true })) || 0;
      row.branch = await G.currentBranch(repo.path);
    }
    out.push(row);
  }
  return { mode: p.graphUpdate || 'off', modes: GRAPH_UPDATE_MODES, repos: out };
}

// Automatic updates: every half hour, for projects that asked for them.
async function checkGraphUpdates() {
  for (const p of cfg.projects) {
    if (!p.graphUpdate || p.graphUpdate === 'off') continue;
    refreshRepos(p);
    for (const repo of p.repos) {
      const g = findGraph(repo.path);
      if (!g || !g.graph) continue;
      const last = Number(await G.git(repo.path, ['log', '-1', '--format=%ct'], { allowFail: true })) * 1000 || 0;
      const prev = graphJobs.get(`${p.id}:${repo.name}`);
      const checkedAt = prev && prev.ok ? prev.endedAt || 0 : 0;
      if (graphUpdateDue(p.graphUpdate, { builtAt: g.builtAt, lastCommitAt: last, checkedAt })) runGraphUpdate(p, repo, p.graphUpdate === 'weekly' ? 'weekly' : 'new commits');
    }
  }
}
setInterval(() => checkGraphUpdates().catch(e => console.warn('graph check:', e.message)), 30 * 60000);
setTimeout(() => checkGraphUpdates().catch(() => {}), 20000);

function slug(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32) || 'task';
}

async function execTask(t, handle) {
  const refusedBefore = (t.refused || []).length; // for "commands were refused in this run" alerts
  t.error = '';
  delete t.needsYou;
  touchTask(t);
  let repo = null;
  try {
    const p = project(t.projectId);
    if (!p) throw new Error(`Project "${t.projectId}" is no longer in the config.`);
    refreshRepos(p);
    repo = p.repos.find(r => r.name === t.repo) || null;
    // A follow-on task builds on the task before it: a change starts from its branch, a read-only
    // task reads its worktree. Resolved now, because a plan's earlier steps only get branches
    // when they run.
    const prev = t.prevId ? taskById(t.prevId) : null;
    const role = roleById(t.role);
    if (!role) throw new Error(`The role "${t.role}" is no longer in the config.`);
    const kind = role.kind || '';
    // A review handed on from another task reviews that task's branch.
    if (kind === 'review' && !(t.review && t.review.branch) && prev && prev.branch) {
      t.review = { branch: prev.branch, base: prev.base || '', prNumber: '' };
    }
    // A plan's merge step brings in the branches its parallel steps made (known only now).
    if (kind === 'conflicts' && (t.mergeFrom || []).length && !t.sessionId) {
      const from = t.mergeFrom.map(taskById);
      if (from.some(x => !x || !x.branch)) throw new Error('One of the parallel steps to merge made no branch, so there is nothing to merge from it.');
      t.mergeTargets = from.map(x => x.branch);
      t.mergeTarget = t.mergeTargets[0];
    }
    // the task whose branch a review looks at (its checks go into the review)
    const reviewed = kind === 'review' && t.review && t.review.branch
      ? (prev && prev.branch === t.review.branch ? prev : S.tasks.find(x => x.branch === t.review.branch && x.id !== t.id)) || null
      : null;
    // Remote branches move: fetch before a review or a merge that names one.
    if (repo && !t.sessionId && ((kind === 'review' && t.review) || (kind === 'conflicts' && t.mergeTarget))) {
      const refs = kind === 'review' ? [t.review.branch, t.review.base] : [t.mergeTarget, t.base];
      if (refs.some(r => String(r).startsWith('origin/')) && await G.fetchOrigin(repo.path)) log(t.id, 'sys', 'Fetched the latest branches from origin');
    }
    if (kind === 'conflicts' && t.mergeTarget && repo) {
      for (const b of (t.mergeTargets || []).length ? t.mergeTargets : [t.mergeTarget]) {
        if (!(await G.refExists(repo.path, b))) throw new Error(`The branch to merge in, ${b}, no longer exists.`);
      }
    }
    const sp = startPoint(prev, t.mode, t.repo);
    if (t.mode === 'change' && !t.worktree && !t.base && sp.base) t.base = sp.base;
    const readFrom = t.mode === 'analyze' && sp.readFrom && fs.existsSync(sp.readFrom) ? sp.readFrom : '';
    let cwd;
    let addDirs = [];
    if (t.mode === 'change') {
      if (!repo) throw new Error(`Repo "${t.repo}" was not found in ${p.path}.`);
      if (t.cleaned) throw new Error('This task\'s worktree was cleaned up. Assign a new task to continue on that branch.');
      if (!t.worktree) {
        let base = t.base;
        if (!base) {
          const pick = await baseFor(p, repo);
          base = pick.base;
          log(t.id, 'sys', `No branch was picked: starting from ${base} (${pick.why}).`);
        }
        const d = new Date();
        const branch = `agent/${t.role}/${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${slug(t.title)}-${t.id.slice(-4)}`;
        const dir = path.join(WT_DIR, t.projectId, t.id);
        log(t.id, 'sys', `Creating branch ${branch} from ${base} in its own worktree`);
        t.baseSha = await G.addWorktree(repo.path, dir, branch, base);
        Object.assign(t, { base, branch, worktree: dir });
        touchTask(t);
      } else if (!fs.existsSync(t.worktree)) {
        throw new Error('The worktree folder for this task is missing.');
      }
      cwd = t.worktree;
    } else if (readFrom) {
      cwd = readFrom;
      log(t.id, 'sys', `Reading the work of "${prev.title}" in its worktree (branch ${prev.branch})`);
    } else if (repo) {
      cwd = repo.path;
    } else {
      cwd = p.path;
      addDirs = p.repos.map(r => r.path).filter(rp => path.relative(cwd, rp).startsWith('..'));
    }
    if (!fs.existsSync(cwd)) throw new Error(`Folder not found: ${cwd}`);

    const followup = t.pendingFollowup || '';
    t.pendingFollowup = '';
    const resume = followup && t.sessionId ? t.sessionId : undefined;
    const threads = kind === 'prcomments' && t.prComments ? `\n\nOpen review threads on pull request #${t.prComments.prNumber} "${t.prComments.title}" (${t.prComments.threads.length}):\n\n${threadsText(t.prComments.threads)}` : '';
    const prompt = resume ? followup : taskPrompt(t) + threads + (followup ? `\n\nAlso from the owner: ${followup}` : '');
    if (followup) log(t.id, 'you', followup);

    const model = t.model || (p.roles[t.role] || {}).model || cfg.settings.model;
    const limits = limitsFor(t);
    t.appliedLimits = limits;
    if (limits.taskBudgetUsd > 0 && !(await claudeFeatures(cfg.settings.claudeCommand)).maxBudget) {
      log(t.id, 'warn', 'This Claude Code version has no --max-budget-usd, so the per-task cost limit cannot be enforced. Update with: claude update');
    }
    const graphCtx = graphContext(p, repo, t, TMP);
    // tools from Settings → Integrations that this project, role and kind of task may use
    const intTools = toolsFor(cfg.settings.integrations, { projectId: p.id, role: t.role, mode: t.mode });
    const intMcp = mcpFor(intTools);
    const servers = { ...(graphCtx.servers || {}), ...intMcp.servers };
    const mcpFile = Object.keys(servers).length ? writeMcpServers(servers, TMP) : '';
    if (intTools.length) log(t.id, 'sys', `Connected tools: ${intTools.map(i => i.name).join(', ')}`);
    const run = runClaude({
      command: cfg.settings.claudeCommand,
      cwd,
      prompt,
      mcpConfig: mcpFile,
      extraTools: [...graphCtx.tools, ...intMcp.rules],
      systemPrompt: taskSystemPrompt(p, t.role, t.mode, {
        graph: [graphCtx.block, integrationsPromptBlock(intTools)].filter(Boolean).join('\n\n'),
        cwd, branch: t.branch, base: t.base, readFrom,
        prev: prev ? { role: prev.role, title: prev.title, branch: prev.branch, summary: prev.summary } : null,
        // a plan step's next steps are the plan's own, so it proposes no handoffs of its own
        handoffs: (t.chainDepth || 0) >= MAX_CHAIN_DEPTH || (kind === 'review' && t.review) || kind === 'prcomments' || t.origin === 'plan' ? 'off' : policyFor(p),
        plan: !!t.planTask,
        lead: t.lead ? leadPromptBlock({ practice: !!t.lead.practice, roleName: roleName(t.role) }) : '',
        practice: !!(t.leadId && (taskById(t.leadId) || {}).lead && taskById(t.leadId).lead.practice),
        review: t.review, mergeTarget: t.mergeTarget, mergeTargets: t.mergeTargets,
        // the project's quality bar, what the checks said about a reviewed branch, and lessons
        quality: p.quality, stack: p.stack,
        checks: reviewed && (reviewed.checks || []).length ? reviewed.checks : null,
        lessons: lessonsPromptBlock(lessonsFor(p, t.planTask || t.lead ? '*' : t.repo)),
        graphTools: graphCtx.tools.length > 0,
        canMerge: !!mergeRoleOf(p),
        prComments: t.prComments,
        roleIds: (p.activeRoles || []).filter(id => !roleKind(id)),
      }),
      mode: t.mode,
      kind,
      extraCommands: [...(cfg.settings.allowCommands || []), ...(p.allowCommands || []), ...qualityAllowRules(p.quality)],
      model,
      resume,
      addDirs,
      permissionMode: cfg.settings.permissionMode,
      strictMcp: cfg.settings.strictMcp,
      inheritEnv: cfg.settings.inheritClaudeEnv,
      maxBudgetUsd: limits.taskBudgetUsd,
      tmpDir: TMP,
      onEvent: ev => {
        if (ev.type === 'system' && ev.session_id && ev.session_id !== t.sessionId) { t.sessionId = ev.session_id; store.save(); }
        for (const l of describeEvent(ev, cwd)) log(t.id, l.kind, l.text);
      },
    });
    handle.kill = run.kill;
    if (handle.cancelled) run.kill();
    const unwatch = watchTimeout(t, limits, handle);
    const res = await run.done.finally(() => {
      unwatch();
      if (mcpFile) fs.rmSync(mcpFile, { force: true });
    });
    if (res.budgetHit) handle.limitHit = 'budget';

    if (res.sessionId) t.sessionId = res.sessionId;
    t.costUsd = (t.costUsd || 0) + res.costUsd;
    t.turns = (t.turns || 0) + res.turns;
    recordRun(t, res, model, followup ? 'followup' : 'task');
    if (res.denials.length) {
      const what = res.denials.map(d => d.tool_name + (d.tool_input && d.tool_input.command ? `: ${d.tool_input.command}` : '')).join(' · ');
      log(t.id, 'warn', `Blocked by the crew's permissions: ${what}`.slice(0, 800));
      // kept on the task, so the panel can show them and offer to allow them for the project
      const fresh = refusedCommands(res.denials);
      if (fresh.length) t.refused = mergeRefused(t.refused, fresh);
    }
    if (res.result) {
      t.result = res.result;
      t.summary = summaryOf(res.result);
      (t.history = t.history || []).push({ at: Date.now(), prompt: followup || t.title, result: res.result });
    }
    if (t.mode === 'change' && t.baseSha) t.git = await G.branchSummary(repo.path, t.baseSha, t.branch, t.worktree);
    // A change task with no commits and nothing uncommitted made nothing: say so, never 'done' alone.
    if (t.mode === 'change' && t.git && res.ok && !handle.cancelled && !handle.limitHit) {
      if (!t.git.commits.length && !t.git.uncommitted && !t.mergeTarget && !t.prComments) t.noChanges = true; else delete t.noChanges;
    }
    if (kind === 'review' && t.review && res.result) {
      const found = parseReview(res.result);
      // a branch whose own checks failed is never approved
      if (found && found.verdict === 'approve' && reviewed && failedChecks(reviewed.checks).length) found.verdict = 'request_changes';
      if (found) t.review = { ...t.review, result: found, posted: null };
      else log(t.id, 'warn', 'The review had no "## Review" block, so there is nothing to post. The report is still below.');
    }
    if (kind === 'prcomments' && t.prComments && res.result) {
      const pc = t.prComments;
      const fresh = parseReplies(res.result, pc.threads.map(x => x.id), p.activeRoles || []);
      // keep what was already posted; a follow-up run may redraft the rest
      const posted = (pc.replies || []).filter(r => r.posted);
      pc.replies = [...posted, ...fresh.filter(r => !posted.some(x => x.thread === r.thread))];
      const missing = pc.threads.filter(x => !pc.replies.some(r => r.thread === x.id)).length;
      if (!fresh.length) log(t.id, 'warn', 'The report had no "## Replies" block, so there are no replies to post. The report is still below.');
      else log(t.id, 'sys', `Drafted ${fresh.length} repl${fresh.length === 1 ? 'y' : 'ies'} for pull request #${pc.prNumber}${missing ? ` (${missing} thread(s) without a reply)` : ''}. Read them and post them from the task panel.`);
    }
    if (kind === 'conflicts' && t.mergeTarget && t.worktree) {
      // Did the merge land? A half-finished merge is reported, never left looking done.
      const unfinished = await G.mergeInProgress(t.worktree);
      const merged = !unfinished && await G.isAncestor(t.worktree, t.mergeTarget, 'HEAD');
      t.merge = { state: unfinished ? 'unfinished' : merged ? 'merged' : 'not-merged', at: Date.now() };
      if (unfinished) log(t.id, 'warn', 'The merge is not finished: conflicts are still open in the worktree. Send a follow-up to finish it, or assign it again.');
      else if (merged) log(t.id, 'sys', `${t.branch} now contains ${t.mergeTarget}.`);
      if (!unfinished && (t.mergeTargets || []).length > 1) {
        const all = [];
        for (const b of t.mergeTargets) all.push(await G.isAncestor(t.worktree, b, 'HEAD'));
        t.merge.state = all.every(Boolean) ? 'merged' : 'not-merged';
        if (t.merge.state === 'merged') log(t.id, 'sys', `${t.branch} now holds all ${t.mergeTargets.length} parallel branches.`);
      }
    }
    // The project's own checks, run by Dev Crew on the branch: the agent's word is not the proof.
    if (t.mode === 'change' && t.worktree && res.ok && !handle.cancelled && !handle.limitHit && !t.noChanges
      && !(t.merge && t.merge.state === 'unfinished') && p.quality && p.quality.verify && Object.keys(p.quality.commands).length) {
      t.checking = true;
      touchTask(t);
      t.checks = await runChecks(p.quality, t.worktree, { onStart: (l, c) => log(t.id, 'sys', `Checking: ${l} (${c})`), isCancelled: () => handle.cancelled });
      // A check that also fails where the branch started is not this change's fault.
      if (t.checks.some(c => !c.ok && !c.skipped) && t.baseSha && repo && !handle.cancelled) await compareWithBase(t, repo, p.quality);
      delete t.checking;
      t.checksAt = Date.now();
      const bad = failedChecks(t.checks);
      const old = t.checks.filter(c => c.preexisting);
      if (old.length) log(t.id, 'sys', `Already failing before this change (not counted): ${old.map(c => c.label).join(', ')}`);
      if (bad.length) log(t.id, 'warn', `Checks failed: ${bad.map(c => c.label).join(', ')}. Their output is on the task.`);
      else if (t.checks.length) log(t.id, 'sys', `Checks passed: ${t.checks.map(c => c.label).join(', ')}`);
    }
    t.stopReason = '';
    if (handle.cancelled) { t.status = 'cancelled'; t.error = 'Cancelled.'; }
    else if (handle.limitHit) {
      t.status = 'stopped';
      t.stopReason = handle.limitHit;
      t.error = handle.limitHit === 'budget'
        ? `Stopped at the $${limits.taskBudgetUsd} cost limit for this run. Press Continue to resume with a new allowance.`
        : `Stopped at the ${limits.taskTimeoutMin}-minute time limit for this run. Press Continue to resume.`;
      log(t.id, 'warn', t.error);
    }
    else if (res.ok && t.merge && t.merge.state === 'unfinished') {
      t.status = 'failed';
      t.error = 'The merge was left half-finished. Send a follow-up to finish it, or abort it with a new task.';
    }
    else if (res.ok) {
      // A run that ended normally is only Done when it did the work. Blocked, partly done, no
      // changes without a reason, or checks still failing after the fix-up rounds: the owner
      // decides (Continue with a follow-up, or Accept as done), and later steps wait.
      const ny = needsYouFor(t, parseOutcome(res.result), cfg.settings.workflow);
      if (ny) {
        t.status = 'blocked';
        t.needsYou = { ...ny, at: Date.now() };
        t.error = needsYouText(ny);
        log(t.id, 'warn', `Needs you. ${t.error}`);
      } else { t.status = 'done'; takeNextSteps(t, p, res.result); }
    }
    else { t.status = 'failed'; t.error = res.error; log(t.id, 'err', res.error); }
    if (t.status === 'done' || t.status === 'failed' || t.needsYou) learnFrom({ ...t, refused: (t.refused || []).slice(refusedBefore) }, p, res.result);
    if (t.status === 'done') afterDone(t, p);
  } catch (e) {
    t.status = handle.cancelled ? 'cancelled' : 'failed';
    t.error = e.message;
    log(t.id, 'err', e.message);
  }
  t.endedAt = Date.now();
  touchTask(t);
  notifyWebhooks(t);
  notifyDesktop(t, refusedBefore);
  checkLead(t);
}

/* ---------------- Windows notifications from the server (no browser needed) ---------------- */

const actionLinks = createActionLinks();
// When you are looking at the dashboard, it shows its own alerts; the server keeps quiet then.
const presence = { visible: false, at: 0 };
const dashboardWatched = () => presence.visible && Date.now() - presence.at < 45000;

function notifyDesktop(t, refusedBefore = 0) {
  const d = cfg.settings.desktopAlerts;
  if (!toastSupported() || !d || !d.enabled || dashboardWatched()) return;
  const p = project(t.projectId);
  const alerts = detectAlerts({ status: 'running', refused: new Array(refusedBefore) }, t, {
    roleName,
    projectName: id => (project(id) || {}).name || id,
    hasReviewer: () => !!p && ROLES.some(r => r.kind === 'review' && p.activeRoles.includes(r.id)),
  });
  const base = `http://localhost:${LISTEN_PORT}`;
  for (const a of alerts) {
    if (!d.events[a.event]) continue;
    const buttons = a.actions.map(x => ({
      label: x.label,
      url: x.kind === 'api' ? `${base}/act/${actionLinks.make({ taskId: t.id, id: x.id, path: x.path, doneText: x.doneText, doneBody: x.doneBody })}` : `${base}/${x.url}`,
    }));
    showToast({ title: a.title, body: a.body, launch: `${base}/${a.url}`, buttons, tag: a.key })
      .then(r => { if (!r.ok) console.warn('Windows notification failed:', r.error); });
  }
}

/** /act/<token>: the one-time link behind a notification's Start plan / Start handoff button. */
function runActionLink(token, res) {
  const page = (title, body, taskId) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(`<!doctype html><meta charset="utf-8"><title>Dev Crew</title><meta name="viewport" content="width=device-width,initial-scale=1">${taskId ? `<meta http-equiv="refresh" content="2;url=/#/t/${taskId}">` : ''}<body style="font:15px system-ui,-apple-system,Segoe UI,sans-serif;display:grid;place-items:center;height:100vh;margin:0;background:#f2f3f7;color:#1d1d1f"><div style="background:#fff;padding:28px 32px;border-radius:18px;box-shadow:0 10px 40px rgba(0,0,0,.08);max-width:420px"><h2 style="margin:0 0 8px">${esc(title)}</h2><p style="margin:0 0 16px;color:#55595f">${esc(body)}</p><a href="/#/${taskId ? `t/${taskId}` : 'today'}" style="color:#0066cc">Open Dev Crew</a></div></body>`);
  };
  const esc = s => String(s || '').replace(/[<>&"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
  const a = actionLinks.take(token);
  if (!a) return page('This link has been used', 'Each notification button works once, for a day. Open Dev Crew to see where things stand.');
  const t = taskById(a.taskId);
  if (!t) return page('That task is gone', 'It may have been deleted or archived.');
  try {
    if (a.id === 'plan') {
      if (!t.plan || t.plan.status !== 'proposed') return page('Already handled', `This plan was already ${t.plan ? t.plan.status : 'removed'}.`, t.id);
      startPlan(t);
    } else if (a.id === 'handoff') {
      const hid = (/handoffs\/([^/]+)\/start/.exec(a.path) || [])[1];
      const h = (t.handoffs || []).find(x => x.id === hid);
      if (!h || (h.status !== 'proposed' && h.status !== 'failed')) return page('Already handled', `This handoff was already ${h ? h.status : 'removed'}.`, t.id);
      startHandoff(t, h);
    } else return page('Unknown action', 'Open Dev Crew to do this by hand.', t.id);
    touchTask(t);
    return page(a.doneText || 'Done', a.doneBody || '', t.id);
  } catch (e) {
    return page('Could not do that', e.message, t.id);
  }
}

/** Tell the webhooks in Settings → Integrations that a task finished, failed or needs you. */
function notifyWebhooks(t) {
  const list = cfg.settings.integrations || [];
  if (!list.some(i => i.type === 'webhook' && i.enabled !== false)) return;
  let events;
  if (t.status === 'done') {
    events = ['done'];
    if (t.mode === 'change' && t.git && t.git.commits.length) events.unshift('review');
    if (t.plan && t.plan.status === 'proposed') events.unshift('plan');
  } else if (t.status === 'failed' || t.status === 'stopped') events = ['failed'];
  else return;
  const p = project(t.projectId);
  const sent = new Set();
  for (const ev of events) {
    for (const w of webhooksFor(list, ev, t.projectId)) {
      if (sent.has(w.id)) continue; // one message per webhook, worded for the most specific event
      sent.add(w.id);
      const body = webhookBody(w.format, { event: ev, task: t, projectName: p ? p.name : t.projectId, roleName: roleName(t.role), link: `http://localhost:${LISTEN_PORT}/#/p/${t.projectId}/tasks` });
      sendWebhook(w, body).then(r => log(t.id, r.ok ? 'sys' : 'warn', r.ok ? `Told ${w.name}` : `Could not tell ${w.name}: ${r.error}`));
    }
  }
}

async function execReport(r, handle) {
  touchReport(r);
  try {
    const p = project(r.projectId);
    if (!p) throw new Error(`Project "${r.projectId}" is no longer in the config.`);
    refreshRepos(p);
    if (!p.exists) throw new Error(`Project folder not found: ${p.path}. Clone the repos there or fix "folder" in the config.`);
    const since = Date.now() - 3 * 864e5;
    const tasks = S.tasks
      .filter(t => t.projectId === p.id && (t.createdAt > since || t.status === 'queued' || t.status === 'running'))
      .map(t => ({
        role: roleName(t.role), title: t.title, status: t.status, branch: t.branch,
        commits: t.git ? t.git.commits.length : 0, summary: t.summary, error: t.status === 'failed' ? t.error : '',
      }));
    const repos = [];
    for (const rp of p.repos) repos.push({ name: rp.name, ...(await G.recentActivity(rp.path)) });
    const board = monday.snapshot().boards[p.id];
    const tickets = board ? board.items.filter(i => !/^done$/i.test(i.status)).slice(0, 40).map(i => ({
      roles: i.roles.map(x => roleName(x)), name: i.name, status: i.status, due: i.due, people: i.people,
    })) : [];
    log(r.id, 'sys', `Gathered ${tasks.length} task(s), ${tickets.length} open ticket(s) and activity from ${repos.length} repo(s)`);

    const limits = limitsFor({ ...r, kind: 'report' });
    const run = runClaude({
      command: cfg.settings.claudeCommand,
      cwd: p.path,
      prompt: reportPrompt(p, { date: r.date, tasks, repos, tickets }),
      systemPrompt: reportSystemPrompt(p),
      mode: 'analyze',
      model: cfg.settings.reportModel || cfg.settings.model,
      addDirs: p.repos.map(x => x.path).filter(rp => path.relative(p.path, rp).startsWith('..')),
      permissionMode: cfg.settings.permissionMode,
      strictMcp: cfg.settings.strictMcp,
      inheritEnv: cfg.settings.inheritClaudeEnv,
      maxBudgetUsd: limits.taskBudgetUsd,
      tmpDir: TMP,
      onEvent: ev => { for (const l of describeEvent(ev, p.path)) if (l.kind !== 'say') log(r.id, l.kind, l.text); },
    });
    handle.kill = run.kill;
    if (handle.cancelled) run.kill();
    const unwatch = watchTimeout(r, limits, handle);
    const res = await run.done.finally(unwatch);
    if (res.budgetHit) handle.limitHit = 'budget';
    r.costUsd = res.costUsd;
    recordRun(r, res, cfg.settings.reportModel || cfg.settings.model, 'report');
    if (res.ok && !handle.limitHit) {
      Object.assign(r, parseReport(res.result), { status: 'done' });
    } else if (handle.limitHit && !handle.cancelled) {
      r.status = 'stopped';
      r.error = handle.limitHit === 'budget'
        ? `Stopped at the $${limits.taskBudgetUsd} cost limit. Run the stand-up again, or raise the limit.`
        : `Stopped at the ${limits.taskTimeoutMin}-minute time limit. Run the stand-up again, or raise the limit.`;
    } else {
      r.status = handle.cancelled ? 'cancelled' : 'failed';
      r.error = res.error;
    }
  } catch (e) {
    r.status = 'failed';
    r.error = e.message;
    log(r.id, 'err', e.message);
  }
  r.endedAt = Date.now();
  touchReport(r);
}

/* ---------------- daily stand-ups ---------------- */

function queueReports(projectId, trigger) {
  const made = [];
  for (const p of cfg.projects) {
    if (projectId && p.id !== projectId) continue;
    if (S.reports.some(r => r.projectId === p.id && (r.status === 'queued' || r.status === 'running'))) continue;
    const r = { id: newId('r'), projectId: p.id, date: todayStr(), trigger, status: 'queued', createdAt: Date.now(), queuedAt: Date.now() };
    S.reports.unshift(r);
    made.push(r);
    emit('report', r);
  }
  S.reports = S.reports.slice(0, 300);
  store.save();
  pump();
  return made;
}

function nextDaily() {
  const dr = cfg.settings.dailyReport;
  if (!dr.enabled) return null;
  const [h, m] = String(dr.at).split(':').map(Number);
  const d = new Date();
  d.setHours(h || 0, m || 0, 0, 0);
  if (S.meta.lastDaily === todayStr()) d.setDate(d.getDate() + 1);
  while (dr.weekdaysOnly && (d.getDay() === 0 || d.getDay() === 6)) d.setDate(d.getDate() + 1);
  return d.getTime();
}

function checkDaily() {
  const dr = cfg.settings.dailyReport;
  if (!dr.enabled) return;
  const now = new Date();
  if (dr.weekdaysOnly && (now.getDay() === 0 || now.getDay() === 6)) return;
  const [h, m] = String(dr.at).split(':').map(Number);
  if (now.getHours() * 60 + now.getMinutes() < (h || 0) * 60 + (m || 0)) return;
  if (S.meta.lastDaily === todayStr(now)) return;
  S.meta.lastDaily = todayStr(now);
  console.log(`Daily stand-up: queuing reports for ${cfg.projects.length} project(s)`);
  queueReports(null, 'scheduled');
}
setInterval(checkDaily, 30000);
// Picks up runs held back by the daily limit once the day rolls over or the limit is raised.
setInterval(() => pump(), 60000);

/* ---------------- housekeeping ---------------- */

const ARCHIVE = path.join(DATA, 'archive');
const LOGS = path.join(DATA, 'logs');
let pruning = false;

/** Tasks and stand-ups housekeeping moved to data/archive/YYYY-MM.json, for the Costs page. */
function readArchive() {
  const out = { tasks: [], reports: [] };
  let files = [];
  try { files = fs.readdirSync(ARCHIVE).filter(f => /^\d{4}-\d{2}\.json$/.test(f)); } catch { return out; }
  for (const f of files) {
    try {
      const d = JSON.parse(fs.readFileSync(path.join(ARCHIVE, f), 'utf8'));
      out.tasks.push(...(d.tasks || []));
      out.reports.push(...(d.reports || []));
    } catch { /* a damaged archive file is skipped */ }
  }
  return out;
}

async function housekeepingPreview() {
  for (const p of cfg.projects) refreshRepos(p);
  const facts = await gatherFacts({ projects: cfg.projects, tasks: S.tasks, worktreeRoot: WT_DIR });
  const plan = planHousekeeping({ tasks: S.tasks, reports: S.reports, facts, settings: cfg.settings.housekeeping });
  return { plan, summary: planSummary(plan), empty: planIsEmpty(plan) };
}

async function runHousekeeping(trigger) {
  if (pruning) throw new Error('A cleanup is already running.');
  pruning = true;
  try {
    const { plan, summary } = await housekeepingPreview();
    const repoPath = t => {
      const p = project(t.projectId);
      const r = p && p.repos.find(x => x.name === t.repo);
      return r ? r.path : '';
    };
    const { done, skipped } = await runPlan(plan, {
      tasks: S.tasks,
      reports: S.reports,
      repoPathFor: repoPath,
      allRepoPaths: () => cfg.projects.flatMap(p => p.repos.filter(r => r.exists).map(r => r.path)),
      log,
      archiveDir: ARCHIVE,
      logDir: LOGS,
      removeJob: (kind, id) => {
        if (kind === 'task') { S.tasks = S.tasks.filter(t => t.id !== id); emit('task-removed', { id }); }
        else S.reports = S.reports.filter(r => r.id !== id);
      },
    });
    S.meta.lastPrune = { at: Date.now(), trigger, planned: summary, done, skipped };
    store.save();
    for (const t of S.tasks) if (t.cleaned) emit('task', t);
    console.log(`Housekeeping (${trigger}): ${summary}${skipped.length ? `; skipped ${skipped.length}` : ''}`);
    emit('reload', {});
    return S.meta.lastPrune;
  } finally {
    pruning = false;
  }
}

// Weekly cleanup, only when switched on in settings.housekeeping.auto.
setInterval(() => {
  const hk = cfg.settings.housekeeping;
  const last = (S.meta.lastPrune || {}).at || 0;
  if (!hk.auto || pruning || Date.now() - last < 7 * 864e5) return;
  runHousekeeping('weekly').catch(e => console.warn(`Housekeeping failed: ${e.message}`));
}, 3600e3);

/* ---------------- HTTP ---------------- */

const publicProject = p => ({
  id: p.id, name: p.name, path: p.path, stack: p.stack, context: p.context, exists: p.exists,
  repos: p.repos.map(r => ({ name: r.name, path: r.path, exists: r.exists })), roles: p.roles,
  handoffs: policyFor(p),
  activeRoles: p.activeRoles,
  allowCommands: p.allowCommands,
  mondayBoardId: p.monday ? String(p.monday.boardId || '') : '',
  knowledgeGraph: p.knowledgeGraph,
  graphUpdate: p.graphUpdate,
  quality: p.quality,
  baseBranch: p.baseBranch,
  lessonCount: Object.entries(S.lessons || {}).filter(([k]) => k.startsWith(`${p.id}/`)).reduce((n, [, l]) => n + l.length, 0),
  graphs: Object.fromEntries(p.repos.map(r => [r.name, !!findGraph(r.path)])),
});

async function stateView() {
  return {
    settings: {
      model: cfg.settings.model, reportModel: cfg.settings.reportModel, maxConcurrent: cfg.settings.maxConcurrent,
      dailyReport: cfg.settings.dailyReport, workspacePath: cfg.settings.workspacePath, configFile: path.basename(cfg.file),
      limits: cfg.settings.limits,
      handoffs: cfg.settings.handoffs,
      workflow: cfg.settings.workflow,
      ui: cfg.settings.ui,
      desktopAlerts: { ...cfg.settings.desktopAlerts, supported: toastSupported() },
    },
    spend: spendView(),
    etas: etas(),
    problems: cfg.problems,
    claude: await claudeFeatures(cfg.settings.claudeCommand),
    roles: ROLES.map(({ prompt, ...r }) => r),
    projects: cfg.projects.map(publicProject),
    tasks: S.tasks,
    reports: S.reports,
    nextDaily: nextDaily(),
    monday: monday.snapshot(),
    people: directory(cfg, monday.snapshot()).map(({ tickets, ...p }) => ({ ...p, ticketCount: tickets.length })),
    contacts: Object.fromEntries(cfg.projects.map(p => [p.id, Object.fromEntries(ROLES.map(r => [r.id, contactsFor(p.id, r.id, cfg, monday.snapshot()).map(x => x.name)]))])),
  };
}

function send(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 1e6) { reject(new Error('Body too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('Invalid JSON')); } });
  });
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json' };

/* ---------------- handoffs and plans ---------------- */

const policyFor = p => handoffPolicy(cfg.settings.handoffs, p && p.handoffs);

/**
 * The repo a follow-on task works in: the one it names, else the previous task's, else the
 * role's usual repo, else the project's only repo. A read-only task may use the whole project.
 */
function followRepo(p, spec, prev) {
  const names = p.repos.map(r => r.name);
  // A repo that is named but not in the project is an error, never a silent switch to another
  // repo: a frontend change "in" the API repo only wastes a run.
  if (spec.repo && spec.repo !== '*' && !names.includes(spec.repo)) {
    throw new Error(`"${spec.title}" is for the ${spec.repo} repo, which is not in ${p.name} (${names.join(', ') || 'no repos'}). Clone it into the project folder, or assign the work yourself.`);
  }
  const pick = [spec.repo, prev && prev.repo !== '*' ? prev.repo : '', (p.roles[spec.role] || {}).repo, names.length === 1 ? names[0] : '']
    .find(n => n && names.includes(n));
  if (pick) return pick;
  if (spec.mode === 'analyze') return '*';
  throw new Error(`No repo for "${spec.title}": name one of ${names.join(', ') || '(none found)'}.`);
}

/** Where new work starts when no branch was picked (never just whatever is checked out). */
async function baseFor(p, repo) {
  const [head, local, current] = await Promise.all([G.originHead(repo.path), G.localBranches(repo.path), G.currentBranch(repo.path)]);
  return pickBase({ projectBase: p.baseBranch, originHead: head, local, current });
}

/**
 * After a change task is done: failed checks send it back to the same agent with the errors
 * (up to the fix-up rounds in Settings); a good branch goes to the Code Reviewer on its own.
 */
function afterDone(t, p) {
  const wf = cfg.settings.workflow;
  if (needsFixup(t, wf)) {
    t.fixups = (t.fixups || 0) + 1;
    const bad = failedChecks(t.checks);
    t.pendingFollowup = fixupPrompt(bad, t.fixups, wf.fixRounds);
    t.status = 'queued';
    t.queuedAt = Date.now();
    log(t.id, 'warn', `${bad.map(c => c.label).join(', ')} failed: sent back to the ${roleName(t.role)} with the errors (fix-up ${t.fixups} of ${wf.fixRounds}).`);
    return;
  }
  const reviewer = ROLES.find(r => r.kind === 'review' && (!p.activeRoles || p.activeRoles.includes(r.id)));
  const verdict = shouldAutoReview(t, wf, {
    reviewerRole: reviewer ? reviewer.id : '',
    kindOf: id => (roleById(id) || {}).kind || '',
    builtOn: S.tasks.some(x => x.prevId === t.id && x.mode === 'change' && x.repo === t.repo && x.status !== 'cancelled'),
    reviewing: S.tasks.some(x => x.review && x.review.branch === t.branch && (x.status === 'queued' || x.status === 'running')),
  });
  if (!verdict.ok) {
    if (failedChecks(t.checks).length && (t.fixups || 0) >= wf.fixRounds && wf.fixRounds > 0) log(t.id, 'warn', `Checks still fail after ${t.fixups} fix-up round(s): over to you.`);
    return;
  }
  const child = createTaskFromSpec({
    projectId: t.projectId, role: reviewer.id, mode: 'analyze', repo: t.repo,
    title: `Review: ${t.title}`.slice(0, 200),
    details: `Automatic review of the ${roleName(t.role)}'s branch, which passed the project's checks.\n\nTheir task was:\n${t.title}${t.details ? `\n${t.details}` : ''}`.slice(0, 8000),
    review: { branch: t.branch, base: t.base, prNumber: '' },
    parentId: t.id, prevId: t.id, dependsOn: [t.id], chainDepth: (t.chainDepth || 0) + 1, origin: 'auto-review', leadId: t.leadId || '',
  }, { deferPump: true });
  t.autoReviewId = child.id;
  t.reviewedCommits = t.git.commits.length;
  // an agent's own "the reviewer should look at this" handoff is covered by this review
  for (const h of t.handoffs || []) if (h.role === reviewer.id && h.status === 'proposed') Object.assign(h, { status: 'started', taskId: child.id });
  log(t.id, 'sys', `Sent to the ${reviewer.name} for review.`);
}

/** Run the failed checks again on the commit the branch started from; mark those that fail there too. */
async function compareWithBase(t, repo, quality) {
  const failed = t.checks.filter(c => !c.ok && !c.skipped);
  const dir = path.join(WT_DIR, '_base', `${t.id}-${Date.now().toString(36)}`);
  try {
    log(t.id, 'sys', `Checking whether ${failed.map(c => c.label).join(', ')} already failed before this change…`);
    await G.addDetachedWorktree(repo.path, dir, t.baseSha);
    const only = { ...quality, commands: Object.fromEntries(failed.map(c => [c.kind, c.cmd])) };
    const base = await runChecks(only, dir);
    for (const c of failed) {
      const b = base.find(x => x.kind === c.kind);
      if (b && !b.ok && !b.skipped) c.preexisting = true;
    }
  } catch (e) {
    log(t.id, 'warn', `Could not compare with the starting point: ${e.message}`);
  } finally {
    await G.removeWorktree(repo.path, dir).catch(() => {});
  }
}

/** The project's Conflict Fixer (it merges the branches of parallel plan steps), or ''. */
function mergeRoleOf(p) {
  const r = ROLES.find(x => x.kind === 'conflicts' && (!p || !p.activeRoles || p.activeRoles.includes(x.id)));
  return r ? r.id : '';
}

/** Keep what a finished run taught us about its repo, for the next runs there. */
/** A repo's lessons plus the project-wide ones; for '*' (planners, leads) every repo's. */
function lessonsFor(p, repo) {
  const all = S.lessons || {};
  if (repo && repo !== '*') return [...(all[lessonKey(p.id, repo)] || []), ...(all[lessonKey(p.id, '*')] || [])];
  return Object.entries(all).filter(([k]) => k.startsWith(`${p.id}/`)).flatMap(([, v]) => v || []);
}

function learnFrom(t, p, result) {
  const items = [...parseLessons(result).map(text => ({ text, source: 'agent' })), ...lessonsFromTask(t),
    ...(t.prComments ? lessonsFromReplies(t.prComments.replies, roleName) : [])];
  if (!items.length) return;
  S.lessons = S.lessons || {};
  const key = lessonKey(p.id, t.repo);
  const { list, added } = addLessons(S.lessons[key], items, { taskId: t.id, newId: () => newId('') });
  S.lessons[key] = list;
  if (added) log(t.id, 'sys', `Learned ${added} new lesson(s) about ${t.repo && t.repo !== '*' ? t.repo : p.name}.`);
  store.save();
}

/** The Azure DevOps Personal Access Token: from the environment, else Settings. */
const azdoToken = () => process.env.AZDO_TOKEN || process.env.AZURE_DEVOPS_EXT_PAT || (cfg.settings.azdo || {}).token || '';

/** After any run of a lead ticket's tasks: update where the ticket stands, and finish it once. */
function checkLead(t) {
  const root = t.lead ? t : t.leadId ? taskById(t.leadId) : null;
  if (!root || !root.lead || root.lead.result || root.lead.finishing) return;
  const st = leadState(root, S.tasks);
  if (!st) return;
  const was = root.lead.state;
  Object.assign(root.lead, { state: st.state, why: st.why || '' });
  if (st.state === 'stuck' && was !== 'stuck') log(root.id, 'warn', `The ticket is waiting for you: ${st.why}`);
  if (st.state === 'done') {
    root.lead.finishing = true;
    finishLead(root, st.finals).catch(e => log(root.id, 'err', `Could not finish the ticket: ${e.message}`))
      .finally(() => { delete root.lead.finishing; touchTask(root); });
    return;
  }
  if (was !== st.state) touchTask(root);
}

/**
 * The ticket is done: record each repo's final branch (what it changed, its checks and review).
 * A practice run then removes every worktree and branch it made; only the lessons stay.
 */
async function finishLead(root, finalIds) {
  const p = project(root.projectId);
  const tree = leadTree(root.id, S.tasks);
  const practice = !!root.lead.practice;
  const finals = [];
  for (const f of finalIds.map(taskById).filter(Boolean)) {
    const repo = p.repos.find(r => r.name === f.repo);
    const start = startOf(tree, f.repo);
    // newest first: the latest review of the final branch
    const review = tree.find(x => x.review && x.review.branch === f.branch && x.review.result);
    const row = {
      taskId: f.id, repo: f.repo, branch: f.branch, base: start ? start.base : f.base, shortstat: '', files: '', diff: '',
      checksOk: !failedChecks(f.checks).length, checked: (f.checks || []).length > 0,
      verdict: review ? review.review.result.verdict : '', reviewId: review ? review.id : '',
    };
    if (repo && start) {
      row.shortstat = (await G.git(repo.path, ['diff', '--shortstat', start.sha, f.branch], { allowFail: true })).trim();
      row.files = (await G.git(repo.path, ['diff', '--stat=120', start.sha, f.branch], { allowFail: true })).split('\n').slice(0, 60).join('\n');
      // a practice run's branches are deleted, so keep the change itself to read afterwards
      if (practice) row.diff = (await G.git(repo.path, ['diff', start.sha, f.branch], { allowFail: true })).slice(0, 120000);
    }
    finals.push(row);
  }
  const ids = new Set([root.id, ...tree.map(x => x.id)]);
  const lessons = Object.values(S.lessons || {}).flat().filter(l => l && ids.has(l.taskId)).length;
  root.lead.result = { at: Date.now(), finals, lessons, cost: tree.reduce((n, x) => n + (x.costUsd || 0), root.costUsd || 0) };
  if (practice) {
    let removed = 0;
    for (const x of tree.filter(x => x.mode === 'change' && x.branch)) {
      const repo = p.repos.find(r => r.name === x.repo);
      if (!repo) continue;
      if (x.worktree && !x.cleaned) { await G.removeWorktree(repo.path, x.worktree).catch(() => {}); x.cleaned = true; }
      await G.git(repo.path, ['branch', '-D', x.branch], { allowFail: true });
      x.branchDeleted = true;
      removed++;
      touchTask(x);
    }
    log(root.id, 'sys', `Practice run finished: ${removed} branch(es) and their worktrees removed. The crew kept ${lessons} lesson(s) about the project.`);
  } else {
    log(root.id, 'sys', finals.length
      ? `Ticket done: ${finals.map(r => `${r.branch} in ${r.repo}`).join(', ')} hold${finals.length === 1 ? 's' : ''} the whole change, ready for you to review and push.`
      : 'Ticket done, but no step changed any code.');
  }
}

/** Start one proposed handoff: a new task that builds on its parent. */
function startHandoff(parent, h) {
  const p = project(parent.projectId);
  if ((parent.chainDepth || 0) + 1 > MAX_CHAIN_DEPTH) throw new Error(`This chain is already ${MAX_CHAIN_DEPTH} tasks deep. Assign the next step yourself.`);
  const child = createTaskFromSpec({
    projectId: parent.projectId, role: h.role, mode: h.mode, repo: followRepo(p, h, parent),
    title: h.title, details: [h.details, h.reason ? `Why now: ${h.reason}` : ''].filter(Boolean).join('\n\n'),
    parentId: parent.id, prevId: parent.id, dependsOn: [parent.id], chainDepth: (parent.chainDepth || 0) + 1, origin: 'handoff', leadId: parent.leadId || '',
  });
  Object.assign(h, { status: 'started', taskId: child.id });
  log(parent.id, 'sys', `Handed off to the ${roleName(h.role)}: "${h.title}"`);
  return child;
}

/** Start every step of an Architect plan as linked tasks; returns the new tasks. */
function startPlan(planTask) {
  const p = project(planTask.projectId);
  const plan = planTask.plan;
  const idByKey = {};
  const made = [];
  const ids = [];
  const names = p.repos.map(r => r.name);
  const skipped = [];
  for (const s of plan.steps) {
    // Steps for a repo the project does not have are shown in the plan but never started.
    if (s.missingRepo || (s.repo && s.repo !== '*' && !names.includes(s.repo))) {
      s.missingRepo = true;
      skipped.push(s.title);
      ids.push(null);
      continue;
    }
    const deps = s.dependsOn.map(k => idByKey[k]).filter(Boolean);
    const depTasks = deps.map(taskById);
    // Build on the latest dependency that changes the same repo; else read the latest one.
    const repo = followRepo(p, s, depTasks[depTasks.length - 1] || null);
    const prev = (s.buildOn && idByKey[s.buildOn] && taskById(idByKey[s.buildOn]))
      || [...depTasks].reverse().find(d => d.mode === 'change' && d.repo === repo) || depTasks[depTasks.length - 1] || planTask;
    const child = createTaskFromSpec({
      projectId: planTask.projectId, role: s.role, mode: s.mode, repo, title: s.title, details: s.details,
      parentId: planTask.id, prevId: prev.id, dependsOn: deps.length ? deps : [planTask.id],
      chainDepth: (planTask.chainDepth || 0) + 1, origin: 'plan', planKey: s.key, leadId: planTask.lead ? planTask.id : planTask.leadId || '',
      mergeFrom: s.integrate ? (s.mergeIn || []).map(k => idByKey[k]).filter(Boolean) : [],
    }, { deferPump: true });
    idByKey[s.key] = child.id;
    made.push(child);
    ids.push(child.id);
  }
  if (!made.length) throw new Error('Every step of this plan is for a repo that is not in the project, so nothing was started.');
  Object.assign(plan, { status: 'started', taskIds: ids });
  log(planTask.id, 'sys', `Plan started: ${made.length} linked task(s).`);
  const widest = Math.max(0, ...planWaves(plan.steps).map(w => w.length));
  if (widest > cfg.settings.maxConcurrent) log(planTask.id, 'sys', `Up to ${widest} steps can run at the same time; Settings allows ${cfg.settings.maxConcurrent} agent(s) at a time, so the rest wait their turn.`);
  if (skipped.length) log(planTask.id, 'warn', `Not started, because their repo is not in ${p.name}: ${skipped.map(x => `"${x}"`).join(', ')}.`);
  pump();
  return made;
}

/** After a task is done: read its handoffs or plan, and start them if the policy says so. */
function takeNextSteps(t, p, result) {
  const policy = policyFor(p);
  const roleIds = ((p && p.activeRoles && p.activeRoles.length) ? p.activeRoles : ROLES.map(r => r.id)).filter(id => roleKind(id) !== 'prcomments');
  if (t.planTask) {
    const steps = integratePlan(parsePlan(result, { roleIds, repoNames: p ? p.repos.map(r => r.name) : null }), { mergeRole: mergeRoleOf(p) });
    if (!steps.length) { log(t.id, 'warn', 'The plan had no usable steps.'); return; }
    t.plan = { steps, status: 'proposed' };
    // a lead ticket's plan starts on its own: that is what the owner asked for
    if (policy === 'auto' || t.lead) {
      try { startPlan(t); } catch (e) { t.plan.status = 'proposed'; log(t.id, 'warn', `Could not start the plan: ${e.message}`); }
    }
    return;
  }
  if (policy === 'off' || t.origin === 'plan') return;
  const found = parseHandoffs(result, { fromRole: t.role, roleIds });
  const have = new Set((t.handoffs || []).map(h => `${h.role}:${h.title.toLowerCase()}`));
  for (const h of found) {
    if (have.has(`${h.role}:${h.title.toLowerCase()}`)) continue;
    (t.handoffs = t.handoffs || []).push({ id: newId('h'), ...h, status: 'proposed' });
  }
  if (policy === 'auto') {
    for (const h of t.handoffs || []) {
      if (h.status !== 'proposed') continue;
      try { startHandoff(t, h); } catch (e) { h.status = 'failed'; h.error = e.message; log(t.id, 'warn', e.message); }
    }
  }
}

async function createTask(b) {
  const p = project(b.projectId);
  if (!p) throw new Error('Unknown project.');
  if (!roleById(b.role)) throw new Error('Unknown role.');
  const on = v => v === true || v === 'on' || v === 'true';
  // "Lead it": the agent you pick plans the ticket, splits it by role and starts the plan itself
  const lead = on(b.lead);
  const plan = on(b.plan) || lead;
  if (lead && ['review', 'conflicts', 'prcomments'].includes(roleKind(b.role))) throw new Error(`The ${roleName(b.role)} cannot lead a ticket: pick the role that owns most of the work.`);
  if ((!plan || lead) && !p.activeRoles.includes(b.role)) throw new Error(`${p.name} has no ${roleName(b.role)}. Turn the role on in the project's settings first.`);
  const kind = plan ? '' : roleKind(b.role);
  // The Code Reviewer only reads; the Conflict Fixer always changes (it commits a merge).
  const mode = plan || kind === 'review' ? 'analyze' : kind === 'conflicts' || kind === 'prcomments' ? 'change' : b.mode === 'analyze' ? 'analyze' : 'change';
  let title = String(b.title || '').trim();
  refreshRepos(p);
  const special = {};
  if (kind === 'review' || kind === 'conflicts') {
    const repo = p.repos.find(r => r.name === String(b.repo || '').trim()) || (p.repos.length === 1 ? p.repos[0] : null);
    if (!repo) throw new Error('Pick the repo that holds the branch.');
    if (b.fetch !== false) await G.fetchOrigin(repo.path);
    const need = async (v, what) => {
      const ref = G.cleanRef(v);
      if (!ref) throw new Error(`Give the ${what}.`);
      const found = await G.resolveRef(repo.path, ref);
      if (!found) throw new Error(`There is no branch "${ref}" in ${repo.name}.`);
      return found;
    };
    if (kind === 'review') {
      const branch = await need(b.reviewBranch, 'branch to review');
      const base = b.reviewBase ? await need(b.reviewBase, 'base branch') : (await G.resolveRef(repo.path, 'main')) || (await G.resolveRef(repo.path, 'master'));
      if (!base) throw new Error('Give the base branch to compare with.');
      const pr = String(b.prNumber || '').trim().replace(/^#/, '');
      const prNumber = /^\d{1,7}$/.test(pr) ? pr : '';
      special.review = { branch, base, prNumber };
      if (!title) title = `Review ${prNumber ? `PR #${prNumber} (${branch})` : branch}`;
    } else {
      special.base = await need(b.fixBranch || b.base, 'branch to fix');
      special.mergeTarget = await need(b.mergeTarget, 'branch to merge in');
      if (special.base === special.mergeTarget) throw new Error('The branch to fix and the branch to merge in are the same.');
      if (!title) title = `Merge ${special.mergeTarget} into ${special.base} and fix the conflicts`;
    }
    b.repo = repo.name;
  }
  // The PR Comment Fixer: read the pull request's open threads now, and start from its branch.
  if (kind === 'prcomments') {
    const repo = p.repos.find(r => r.name === String(b.repo || '').trim()) || (p.repos.length === 1 ? p.repos[0] : null);
    if (!repo) throw new Error('Pick the repo the pull request is in.');
    const pr = String(b.prcPr || b.prNumber || '').trim().replace(/^#/, '');
    if (!/^\d{1,7}$/.test(pr)) throw new Error('Give the pull request number.');
    const where = parseAzdoRemote(await G.git(repo.path, ['remote', 'get-url', 'origin'], { allowFail: true }));
    if (!where) throw new Error(`${repo.name}'s origin is not an Azure DevOps repo, so Dev Crew cannot read its pull request comments.`);
    const az = createAzdo({ token: azdoToken() });
    const info = await az.pullRequest(where, pr);
    const threads = openThreads(await az.threads(where, pr));
    if (!threads.length) throw new Error(`Pull request #${pr} has no open comments to address.`);
    const source = String(info.sourceRefName || '').replace(/^refs\/heads\//, '');
    const target = String(info.targetRefName || '').replace(/^refs\/heads\//, '');
    await G.fetchOrigin(repo.path);
    const base = (await G.resolveRef(repo.path, `origin/${source}`)) || (await G.resolveRef(repo.path, source));
    if (!base) throw new Error(`The pull request's branch ${source} was not found in ${repo.name}, even after fetching.`);
    special.base = base;
    special.prComments = { prNumber: pr, title: String(info.title || '').slice(0, 200), url: prWebUrl(where, pr), source, target, azdo: where, threads, replies: [] };
    b.repo = repo.name;
    if (!title) title = `Address the review comments on PR #${pr}`;
  }
  if (!title) throw new Error('Give the task a title.');
  let repoName = String(b.repo || '').trim();
  if (plan && !repoName) repoName = '*';
  if (repoName === '*' && mode === 'change') throw new Error('Pick one repo for a task that changes code.');
  if (repoName !== '*' && !p.repos.some(r => r.name === repoName)) {
    if (p.repos.length === 1) repoName = p.repos[0].name;
    else throw new Error(p.repos.length ? `Unknown repo "${repoName}".` : `No git repos found in ${p.path}.`);
  }
  let details = String(b.details || '').slice(0, 8000);
  let ticket = null;
  if (b.ticketId) {
    // Sample tickets (monday.com not connected) describe work that is not in your repos: an agent
    // would only report that there is nothing to do, and the run would still cost money.
    if (monday.isDemo(p.id)) throw new Error('That is a sample ticket: monday.com is not connected, so the board shows made-up work that is not in your repo. Assign your own task instead, or connect monday.com in Settings → Integrations.');
    const d = await monday.details(p.id, b.ticketId);
    ticket = { itemId: d.id, name: d.name, url: d.url, status: d.status };
    const cols = Object.entries(d.columns || {}).map(([k, v]) => `- ${k}: ${v}`).join('\n');
    const ups = (d.updates || []).map(u => `- ${u.by || 'someone'}: ${u.text.replace(/\s+/g, ' ')}`).join('\n');
    details = `monday.com ticket "${d.name}"${d.url ? ` (${d.url})` : ''}\n${cols}${ups ? `\n\nLatest updates on the ticket:\n${ups}` : ''}${details ? `\n\nFrom the owner:\n${details}` : ''}`;
  }
  return createTaskFromSpec({
    projectId: p.id, role: plan && !lead ? 'architect' : b.role, mode, repo: repoName, base: special.base || G.cleanRef(b.base),
    title, details, model: String(b.model || ''), ticket,
    review: special.review || null, mergeTarget: special.mergeTarget || '', prComments: special.prComments || null,
    // Per-task overrides from the Assign dialog; blank fields fall back to role/project/app limits.
    limits: cleanLimits({ taskBudgetUsd: b.budgetUsd, taskTimeoutMin: b.timeoutMin }),
    planTask: plan, origin: 'owner',
    lead: lead ? { practice: on(b.practice), state: 'planning' } : null,
  });
}

/** Queue a task from a validated spec: from the owner, a handoff, or a plan step. */
function createTaskFromSpec(spec, { deferPump = false } = {}) {
  const t = {
    id: newId('t'), projectId: spec.projectId, role: spec.role, mode: spec.mode, repo: spec.repo, base: spec.base || '',
    title: String(spec.title).slice(0, 200), details: String(spec.details || '').slice(0, 8000), model: spec.model || '',
    ticket: spec.ticket || null, limits: spec.limits || {},
    planTask: !!spec.planTask, lead: spec.lead || null, leadId: spec.leadId || '', parentId: spec.parentId || '', prevId: spec.prevId || '', dependsOn: spec.dependsOn || [],
    chainDepth: spec.chainDepth || 0, origin: spec.origin || 'owner', planKey: spec.planKey || '',
    review: spec.review || null, mergeTarget: spec.mergeTarget || '', mergeFrom: spec.mergeFrom || [], prComments: spec.prComments || null,
    status: 'queued', createdAt: Date.now(), queuedAt: Date.now(), costUsd: 0, turns: 0, history: [],
  };
  // Kept so the cost page can later compare what we expected with what happened.
  t.estimate = estimateFor({ projectId: t.projectId, role: t.role, mode: t.mode, model: jobModel(t), text: taskText(t) });
  S.tasks.unshift(t);
  touchTask(t);
  if (!deferPump) pump();
  return t;
}

async function route(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]
  const m = req.method;

  if (m === 'GET' && url.pathname === '/api/state') return send(res, 200, await stateView());

  if (m === 'GET' && url.pathname === '/api/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write('retry: 3000\n\n');
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }

  if (m === 'GET' && parts[1] === 'log' && parts[2]) return send(res, 200, store.readLog(parts[2]));

  // GET ?project&role&mode&model gives the default limits and a role-level estimate; POST with the
  // typed title and details (the dialog's Estimate ETA button) estimates that particular task.
  if ((m === 'GET' || m === 'POST') && url.pathname === '/api/estimate') {
    const q = url.searchParams;
    const b = m === 'POST' ? await readBody(req) : {};
    const p = project(b.projectId || q.get('project'));
    if (!p) return send(res, 404, { error: 'Unknown project.' });
    const role = b.role || q.get('role');
    const mode = (b.mode || q.get('mode')) === 'analyze' ? 'analyze' : 'change';
    const model = b.model || q.get('model') || (p.roles[role] || {}).model || cfg.settings.model;
    const text = `${String(b.title || '').slice(0, 200)}\n${String(b.details || '').slice(0, 8000)}`.trim();
    const est = estimateFor({ projectId: p.id, role, mode, model, text });
    const limits = resolveLimits(cfg.settings.limits, p.limits, (p.roles[role] || {}).limits);
    // When would a task assigned now start and finish? Simulate it at the back of the queue.
    const probe = { id: '__probe', projectId: p.id, role, mode, model, status: 'queued', queuedAt: Date.now(), estimate: est };
    S.tasks.push(probe);
    let eta;
    try { eta = etas().__probe || null; } finally { S.tasks.pop(); }
    return send(res, 200, { estimate: est, limits, model, eta, spend: { today: todaysSpend(), paused: dailyLimitReached() } });
  }

  if (m === 'GET' && url.pathname === '/api/branches') {
    const p = project(url.searchParams.get('project'));
    const repo = p && p.repos.find(r => r.name === url.searchParams.get('repo'));
    if (!repo) return send(res, 404, { error: 'Unknown repo.' });
    const pick = await baseFor(p, repo);
    return send(res, 200, { current: await G.currentBranch(repo.path), default: pick.base, defaultWhy: pick.why, branches: await G.localBranches(repo.path), remote: await G.remoteBranches(repo.path) });
  }

  if (m === 'POST' && url.pathname === '/api/tasks') return send(res, 200, await createTask(await readBody(req)));

  if (m === 'GET' && url.pathname === '/api/people/search') return send(res, 200, searchPeople(url.searchParams.get('q') || '', cfg, monday.snapshot()));

  if (m === 'GET' && url.pathname === '/api/monday') {
    if (url.searchParams.get('refresh')) await refreshMonday(url.searchParams.get('project') || undefined);
    return send(res, 200, monday.snapshot());
  }

  if (m === 'POST' && (url.pathname === '/api/monday/assign' || url.pathname === '/api/monday/create')) {
    const b = await readBody(req);
    if (!project(b.projectId)) return send(res, 400, { error: 'Unknown project.' });
    const person = b.person ? directory(cfg, monday.snapshot()).find(x => x.name === b.person) : null;
    if (b.person && !person) return send(res, 400, { error: `${b.person} is not in the people list.` });
    let out;
    if (url.pathname.endsWith('/assign')) {
      if (!person) return send(res, 400, { error: 'Pick who to assign it to.' });
      out = await monday.assign(b.projectId, b.itemId, person);
    } else {
      const name = String(b.name || '').trim();
      if (!name) return send(res, 400, { error: 'Give the ticket a name.' });
      out = await monday.createItem(b.projectId, { name: name.slice(0, 250), description: String(b.description || '').slice(0, 4000), role: roleById(b.role) ? b.role : '', person });
    }
    emit('monday', monday.snapshot());
    return send(res, 200, out);
  }

  if (parts[1] === 'tasks' && parts[2]) {
    const t = S.tasks.find(x => x.id === parts[2]);
    if (!t) return send(res, 404, { error: 'No such task.' });
    const action = parts[3];
    if (m === 'POST' && action === 'followup') {
      const { text, budgetUsd, timeoutMin } = await readBody(req);
      if (!String(text || '').trim()) return send(res, 400, { error: 'Write the follow-up first.' });
      if (t.status === 'running' || t.status === 'queued') return send(res, 409, { error: 'The agent is still on this task. Wait for it to finish.' });
      if (t.cleaned) return send(res, 409, { error: 'This task\'s worktree was cleaned up. Assign a new task instead.' });
      // Continuing after a limit: new limits apply to this and later runs of the task. The run
      // resumes the same Claude session on the same branch, so no work is lost or redone.
      const raised = cleanLimits({ taskBudgetUsd: budgetUsd, taskTimeoutMin: timeoutMin });
      if (Object.keys(raised).length) {
        t.limits = { ...(t.limits || {}), ...raised };
        log(t.id, 'sys', `Limits for this task are now ${[raised.taskBudgetUsd !== undefined ? `$${raised.taskBudgetUsd} per run` : '', raised.taskTimeoutMin !== undefined ? `${raised.taskTimeoutMin} min per run` : ''].filter(Boolean).join(' and ')}.`);
      }
      t.pendingFollowup = String(text).trim().slice(0, 8000);
      t.status = 'queued';
      t.queuedAt = Date.now();
      touchTask(t);
      pump();
      return send(res, 200, t);
    }
    // /api/tasks/:id/handoffs/:handoffId/start|dismiss
    if (m === 'POST' && action === 'handoffs' && parts[4] && (parts[5] === 'start' || parts[5] === 'dismiss')) {
      const h = (t.handoffs || []).find(x => x.id === parts[4]);
      if (!h) return send(res, 404, { error: 'No such handoff.' });
      if (h.status !== 'proposed' && h.status !== 'failed') return send(res, 409, { error: `This handoff was already ${h.status}.` });
      if (parts[5] === 'dismiss') { h.status = 'dismissed'; touchTask(t); return send(res, 200, t); }
      const child = startHandoff(t, h);
      touchTask(t);
      return send(res, 200, { task: t, child });
    }
    // /api/tasks/:id/pr-replies {replies: [{thread, reply, post, resolve}]}: post the PR Comment
    // Fixer's replies (as the owner edited them) on the Azure DevOps pull request. Only ever on the
    // owner's click; a thread is marked fixed only when the owner ticks it.
    if (m === 'POST' && action === 'pr-replies') {
      const b = await readBody(req);
      const pc = t.prComments;
      if (!pc || !(pc.replies || []).length) return send(res, 400, { error: 'This task has no replies to post.' });
      const list = repliesToPost(pc.replies, b.replies);
      if (!list.length) return send(res, 400, { error: 'Nothing to post: every reply is posted already, or none is ticked.' });
      let az;
      try { az = createAzdo({ token: azdoToken() }); } catch (e) { return send(res, 400, { error: e.message }); }
      const failed = [];
      for (const r of list) {
        const d = pc.replies.find(x => x.thread === r.thread);
        const th = pc.threads.find(x => x.id === r.thread);
        try {
          await az.reply(pc.azdo, pc.prNumber, r.thread, r.reply, th && th.comments[0] ? th.comments[0].id : 1);
          Object.assign(d, { reply: r.reply, posted: Date.now() });
          if (r.resolve) { await az.setStatus(pc.azdo, pc.prNumber, r.thread, 'fixed'); d.resolved = true; }
        } catch (e) { failed.push(`thread ${r.thread}: ${e.message}`); }
      }
      const ok = list.length - failed.length;
      if (ok) log(t.id, 'sys', `Posted ${ok} repl${ok === 1 ? 'y' : 'ies'} on pull request #${pc.prNumber}.`);
      if (failed.length) log(t.id, 'warn', `Could not post: ${failed.join('; ')}`.slice(0, 800));
      touchTask(t);
      return send(res, failed.length && !ok ? 502 : 200, { task: t, posted: ok, failed });
    }
    // /api/tasks/:id/review/post {prNumber, event}: post the Code Reviewer's findings on the
    // pull request with the GitHub CLI. Only ever on the owner's click.
    if (m === 'POST' && action === 'review' && parts[4] === 'post') {
      const b = await readBody(req);
      if (!t.review || !t.review.result) return send(res, 400, { error: 'This task has no review to post.' });
      const p = project(t.projectId);
      const repo = p && p.repos.find(r => r.name === t.repo);
      if (!repo) return send(res, 400, { error: `Repo "${t.repo}" was not found.` });
      const pr = String(b.prNumber || t.review.prNumber || '').trim().replace(/^#/, '');
      const event = ['comment', 'approve', 'request_changes'].includes(b.event) ? b.event : 'comment';
      try {
        const out = await postReview({
          repoPath: repo.path, prNumber: pr, event,
          body: reviewMarkdown(t.review.result, { branch: t.review.branch, base: t.review.base }),
        });
        t.review.prNumber = pr;
        t.review.posted = { at: Date.now(), event, url: out.url || '' };
        log(t.id, 'sys', `Review posted on pull request #${pr}${out.url ? ` (${out.url})` : ''}.`);
        touchTask(t);
        return send(res, 200, t);
      } catch (e) {
        const msg = /not found|ENOENT/i.test(e.message) && !/pull request/i.test(e.message)
          ? 'The GitHub CLI (gh) was not found. Install it and run gh auth login.'
          : e.message;
        return send(res, 400, { error: `Could not post the review: ${msg}` });
      }
    }
    // /api/tasks/:id/plan/start|dismiss
    if (m === 'POST' && action === 'plan' && (parts[4] === 'start' || parts[4] === 'dismiss')) {
      if (!t.plan) return send(res, 404, { error: 'This task has no plan.' });
      if (t.plan.status !== 'proposed') return send(res, 409, { error: `This plan was already ${t.plan.status}.` });
      if (parts[4] === 'dismiss') { t.plan.status = 'dismissed'; touchTask(t); return send(res, 200, t); }
      const made = startPlan(t);
      touchTask(t);
      return send(res, 200, { task: t, tasks: made });
    }
    // /api/tasks/:id/accept: the owner read a run that needs them and takes it as done; the
    // steps after it start.
    if (m === 'POST' && action === 'accept') {
      if (t.status !== 'blocked' || !t.needsYou) return send(res, 409, { error: 'Only a task that needs you can be accepted.' });
      log(t.id, 'sys', `Accepted as done by the owner (${needsYouText(t.needsYou)}).`.slice(0, 600));
      t.accepted = { ...t.needsYou, at: Date.now() };
      delete t.needsYou;
      t.status = 'done';
      t.error = '';
      const p = project(t.projectId);
      if (p) { try { takeNextSteps(t, p, t.result || ''); } catch (e) { log(t.id, 'warn', e.message); } }
      touchTask(t);
      checkLead(t);
      pump();
      return send(res, 200, t);
    }
    if (m === 'POST' && action === 'cancel') {
      if (t.status === 'queued' || t.status === 'blocked') { t.status = 'cancelled'; t.pendingFollowup = ''; touchTask(t); }
      const h = running.get(t.id);
      if (h) { h.cancelled = true; if (h.kill) h.kill(); }
      pump(); // tasks that depend on this one become blocked
      return send(res, 200, t);
    }
    if (m === 'POST' && action === 'monday-update') {
      if (!t.ticket) return send(res, 400, { error: 'This task is not linked to a monday.com ticket.' });
      if (!t.result) return send(res, 400, { error: 'There is no report to post yet.' });
      const lines = [`<b>${roleName(t.role)} (Dev Crew)</b>: ${t.status === 'done' ? 'finished' : t.status}`, '', (t.summary || '').replace(/\n/g, '<br>')];
      if (t.branch) lines.push('', `Branch: ${t.branch}${t.git ? ` (${t.git.commits.length} commit(s), ${t.git.shortstat || 'no changes'})` : ''}. Not pushed yet; waiting for review.`);
      const r = await monday.postUpdate(t.projectId, t.ticket.itemId, lines.join('<br>'));
      t.ticket.postedAt = Date.now();
      log(t.id, 'sys', r.demo ? 'Report posted to the demo ticket.' : 'Report posted to the monday.com ticket.');
      touchTask(t);
      return send(res, 200, t);
    }
    if (m === 'POST' && action === 'cleanup') {
      if (running.has(t.id) || t.status === 'queued') return send(res, 409, { error: 'Cancel the task first.' });
      if (t.worktree && !t.cleaned) {
        const p = project(t.projectId);
        const repo = p && p.repos.find(r => r.name === t.repo);
        if (repo) await G.removeWorktree(repo.path, t.worktree);
        t.cleaned = true;
        log(t.id, 'sys', `Worktree removed. Branch ${t.branch} is kept in the repo.`);
        touchTask(t);
      }
      return send(res, 200, t);
    }
    if (m === 'DELETE' && !action) {
      if (running.has(t.id) || t.status === 'queued') return send(res, 409, { error: 'Cancel the task first.' });
      if (t.worktree && !t.cleaned) {
        const p = project(t.projectId);
        const repo = p && p.repos.find(r => r.name === t.repo);
        if (repo) await G.removeWorktree(repo.path, t.worktree);
      }
      S.tasks = S.tasks.filter(x => x !== t);
      store.save();
      emit('task-removed', { id: t.id });
      pump(); // tasks that depend on this one become blocked
      return send(res, 200, { ok: true });
    }
  }

  if (m === 'POST' && url.pathname === '/api/reports/run') {
    const { projectId } = await readBody(req);
    return send(res, 200, queueReports(projectId || null, 'manual'));
  }

  if (m === 'POST' && parts[1] === 'reports' && parts[3] === 'cancel') {
    const r = S.reports.find(x => x.id === parts[2]);
    if (!r) return send(res, 404, { error: 'No such report.' });
    if (r.status === 'queued') { r.status = 'cancelled'; touchReport(r); }
    const h = running.get(r.id);
    if (h) { h.cancelled = true; if (h.kill) h.kill(); }
    return send(res, 200, r);
  }

  if (m === 'GET' && url.pathname === '/api/housekeeping') {
    const preview = await housekeepingPreview();
    return send(res, 200, { ...preview, settings: cfg.settings.housekeeping, last: S.meta.lastPrune || null, running: pruning });
  }

  if (m === 'POST' && url.pathname === '/api/housekeeping/run') {
    return send(res, 200, await runHousekeeping('manual'));
  }

  if (m === 'POST' && url.pathname === '/api/reload') {
    cfg = loadConfig();
    emit('reload', {});
    return send(res, 200, { ok: true, problems: cfg.problems });
  }

  /* ---- editing the config from the dashboard ---- */

  // Folders to pick a project from: the workspace by default, with which ones hold git repos.
  if (m === 'GET' && url.pathname === '/api/browse') {
    const dir = path.resolve(cfg.settings.workspacePath, url.searchParams.get('dir') || '.');
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return send(res, 404, { error: `Folder not found: ${dir}` });
    const used = new Map(cfg.projects.map(p => [canonical(p.path), p.name]));
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .filter(d => d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules')
      .slice(0, 300)
      .map(d => {
        const full = path.join(dir, d.name);
        return { name: d.name, path: full, repos: findRepos(full).length, usedBy: used.get(canonical(full)) || '' };
      });
    const parent = path.dirname(dir);
    return send(res, 200, { dir, parent: parent !== dir ? parent : '', workspace: cfg.settings.workspacePath, entries });
  }

  if (m === 'POST' && url.pathname === '/api/detect') {
    const { folder } = await readBody(req);
    const dir = path.resolve(cfg.settings.workspacePath, String(folder || ''));
    if (!folder || !fs.existsSync(dir)) return send(res, 404, { error: `Folder not found: ${dir}` });
    const found = detectProject(dir);
    const taken = new Set(cfg.projects.map(p => p.id));
    let id = found.id;
    for (let n = 2; taken.has(id); n++) id = `${found.id}-${n}`;
    return send(res, 200, { ...found, id, repos: found.repos.map(r => ({ name: r.name, stack: r.stack })) });
  }

  /* ----- lessons from past runs ----- */
  if (parts[1] === 'projects' && parts[2] && parts[3] === 'lessons') {
    const p = project(parts[2]);
    if (!p) return send(res, 404, { error: 'No such project.' });
    S.lessons = S.lessons || {};
    const keys = [...new Set([...p.repos.map(r => lessonKey(p.id, r.name)), ...Object.keys(S.lessons).filter(k => k.startsWith(`${p.id}/`))])];
    const find = id => { for (const k of keys) { const l = (S.lessons[k] || []).find(x => x.id === id); if (l) return { k, l }; } return null; };
    const view = () => ({ repos: keys.map(k => ({ repo: k.slice(p.id.length + 1), lessons: rank(S.lessons[k] || []) })) });
    if (m === 'GET' && !parts[4]) return send(res, 200, view());
    if (m === 'POST' && !parts[4]) {
      const b = await readBody(req);
      const repo = String(b.repo || '').trim();
      if (!p.repos.some(r => r.name === repo) && repo !== '*') return send(res, 400, { error: 'Pick one of the project\'s repos.' });
      const text = String(b.text || '').trim();
      if (text.length < 12) return send(res, 400, { error: 'Write the lesson as a sentence (at least 12 characters).' });
      const key = lessonKey(p.id, repo);
      const { list } = addLessons(S.lessons[key], [{ text, source: 'owner' }], { newId: () => newId('') });
      const mine = list.find(l => l.text === text.replace(/\s+/g, ' ').slice(0, 240));
      if (mine) mine.pinned = true;
      S.lessons[key] = rank(list);
      store.save();
      return send(res, 200, view());
    }
    const hit = parts[4] ? find(parts[4]) : null;
    if (!hit) return send(res, 404, { error: 'That lesson is gone.' });
    if (m === 'PATCH') {
      const b = await readBody(req);
      if (b.pinned !== undefined) hit.l.pinned = !!b.pinned;
      if (b.muted !== undefined) hit.l.muted = !!b.muted;
      if (typeof b.text === 'string' && b.text.trim().length >= 12) hit.l.text = b.text.trim().replace(/\s+/g, ' ').slice(0, 240);
      store.save();
      return send(res, 200, view());
    }
    if (m === 'DELETE') {
      S.lessons[hit.k] = S.lessons[hit.k].filter(x => x !== hit.l);
      store.save();
      return send(res, 200, view());
    }
  }

  // GET /api/projects/:id/quality/suggest: check commands that fit what the repos are built with
  if (m === 'GET' && parts[1] === 'projects' && parts[2] && parts[3] === 'quality' && parts[4] === 'suggest') {
    const p = project(parts[2]);
    if (!p) return send(res, 404, { error: 'No such project.' });
    const stack = p.repos.filter(r => r.exists).flatMap(r => { try { return detectRepo(r.path).stack; } catch { return []; } });
    return send(res, 200, { commands: suggestQuality([...stack, p.stack || '']), stack: [...new Set(stack)] });
  }

  // The raw project as written in the config, for the editor.
  if (m === 'GET' && parts[1] === 'projects' && parts[2] && parts[3] === 'config') {
    const rawP = (readRaw().projects || []).find(p => p.id === parts[2]);
    if (!rawP) return send(res, 404, { error: 'This project is not in crew.config.local.json.' });
    const p = project(parts[2]);
    return send(res, 200, { project: rawP, folderPath: p ? p.path : '', repos: p ? p.repos.map(r => r.name) : [] });
  }

  if (m === 'PUT' && parts[1] === 'projects' && parts[2] && !parts[3]) {
    const form = await readBody(req);
    const raw = readRaw();
    const oldId = parts[2] === '_new' ? null : parts[2];
    const existing = oldId ? (raw.projects || []).find(p => p.id === oldId) || {} : {};
    if (oldId && oldId !== form.id && S.tasks.some(t => t.projectId === oldId && ['queued', 'running', 'blocked'].includes(t.status))) {
      return send(res, 409, { error: 'Finish or cancel this project\'s active tasks before changing its id.' });
    }
    const proj = projectFromForm(form, existing, cfg.settings.workspacePath);
    writeRaw(upsertProject(raw, proj, oldId || proj.id));
    cfg = loadConfig();
    emit('reload', {});
    return send(res, 200, { ok: true, id: proj.id });
  }

  // The Graph tab: GET /api/projects/:id/graph (status), GET …/graph/:repo/view (graphify's
  // interactive page), POST …/graph/:repo/update (refresh it now), POST …/graph-update {mode}.
  if (parts[1] === 'projects' && parts[2] && (parts[3] === 'graph' || parts[3] === 'graph-update')) {
    const p = project(parts[2]);
    if (!p) return send(res, 404, { error: 'Unknown project.' });
    if (m === 'GET' && parts[3] === 'graph' && !parts[4]) return send(res, 200, await graphInfo(p));
    if (m === 'POST' && parts[3] === 'graph-update') {
      const { mode } = await readBody(req);
      if (!GRAPH_UPDATE_MODES.includes(mode)) return send(res, 400, { error: 'Unknown update setting.' });
      const raw = readRaw();
      const rawP = (raw.projects || []).find(x => x.id === p.id);
      if (!rawP) return send(res, 404, { error: 'This project is not in crew.config.local.json.' });
      if (mode === 'off') delete rawP.graphUpdate; else rawP.graphUpdate = mode;
      writeRaw(raw);
      cfg = loadConfig();
      emit('reload', {});
      if (mode !== 'off') checkGraphUpdates().catch(() => {});
      return send(res, 200, { ok: true, mode });
    }
    const repo = parts[4] && p.repos.find(r => r.name === decodeURIComponent(parts[4]));
    if (!repo) return send(res, 404, { error: 'Unknown repo.' });
    const g = findGraph(repo.path);
    if (m === 'GET' && parts[5] === 'view') {
      const file = g && path.join(g.dir, 'graph.html');
      if (!file || !fs.existsSync(file)) return send(res, 404, { error: 'This repo has no graph view yet.' });
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return fs.createReadStream(file).pipe(res);
    }
    if (m === 'POST' && parts[5] === 'update') {
      if (!g || !g.graph) return send(res, 400, { error: 'This repo has no graph yet. Build the first one with /graphify in Claude Code; after that Dev Crew can keep it up to date.' });
      return send(res, 200, runGraphUpdate(p, repo, 'manual'));
    }
  }

  // POST /api/projects/:id/allow {rule}: add a command an agent was refused to the project's
  // allowed commands (change tasks only; the always-refused list still wins).
  if (m === 'POST' && parts[1] === 'projects' && parts[2] && parts[3] === 'allow') {
    const { rule } = await readBody(req);
    const r = String(rule || '').trim().replace(/\s+/g, ' ');
    const problem = ruleProblem(r);
    if (problem) return send(res, 400, { error: problem });
    const raw = readRaw();
    const rawP = (raw.projects || []).find(p => p.id === parts[2]);
    if (!rawP) return send(res, 404, { error: 'This project is not in crew.config.local.json.' });
    const list = Array.isArray(rawP.allowCommands) ? rawP.allowCommands : [];
    if (!list.includes(r)) rawP.allowCommands = [...list, r];
    writeRaw(raw);
    for (const [k, l] of Object.entries(S.lessons || {})) {
      if (k.startsWith(`${parts[2]}/`)) S.lessons[k] = l.filter(x => !(x.source === 'refused' && x.text.includes(`\`${r}`)));
    }
    store.save();
    cfg = loadConfig();
    emit('reload', {});
    return send(res, 200, { ok: true, allowCommands: rawP.allowCommands });
  }

  if (m === 'DELETE' && parts[1] === 'projects' && parts[2] && !parts[3]) {
    if (S.tasks.some(t => t.projectId === parts[2] && ['queued', 'running', 'blocked'].includes(t.status))) {
      return send(res, 409, { error: 'Finish or cancel this project\'s active tasks first.' });
    }
    writeRaw(removeProject(readRaw(), parts[2]));
    cfg = loadConfig();
    emit('reload', {});
    return send(res, 200, { ok: true });
  }

  // The Costs page: run data from live and archived tasks and stand-ups.
  if (m === 'GET' && (url.pathname === '/api/analytics' || url.pathname === '/api/analytics.csv')) {
    const q = url.searchParams;
    const day = s => (/^\d{4}-\d{2}-\d{2}$/.test(s || '') ? s : undefined);
    const filters = { from: day(q.get('from')), to: day(q.get('to')), projectId: q.get('project') || undefined, role: q.get('role') || undefined, model: q.get('model') || undefined };
    const archived = readArchive();
    // knowledge-graph trial runs are real spend too
    const trials = [];
    try {
      const dir = path.join(DATA, 'graph-trial');
      for (const f of fs.existsSync(dir) ? fs.readdirSync(dir).filter(n => n.endsWith('.json')) : []) {
        try { trials.push(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))); } catch { /* a half-written file */ }
      }
    } catch { /* no trials */ }
    const idOf = name => (cfg.projects.find(p => p.name === name || p.id === name) || {}).id || name;
    const tasks = [...S.tasks, ...archived.tasks, ...trialJobs(trials, idOf)];
    const rows = collectRuns({ tasks, reports: [...S.reports, ...archived.reports] });
    const projectName = id => (project(id) || {}).name || id;
    if (url.pathname.endsWith('.csv')) {
      res.writeHead(200, {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="dev-crew-runs-${filters.from || 'all'}-to-${filters.to || dayKey(Date.now())}.csv"`,
        'cache-control': 'no-store',
      });
      return res.end(runsCsv(filterRows(rows, filters), projectName));
    }
    const summary = summarize(rows, { ...filters, tasks, projectName, dailyLimit: cfg.settings.limits.dailyBudgetUsd });
    const all = collectRuns({ tasks, reports: [] });
    return send(res, 200, {
      ...summary,
      options: {
        projects: cfg.projects.map(p => ({ id: p.id, name: p.name })),
        roles: [...new Set([...ROLES.map(r => r.id), 'stand-up', ...(trials.length ? ['graph-trial'] : [])])],
        models: [...new Set(rows.map(r => r.model))].sort(),
        firstDay: rows.length ? rows[0].day : dayKey(Date.now()),
        hasArchive: archived.tasks.length + archived.reports.length > 0,
        totalRuns: all.length,
      },
    });
  }

  // The Settings page. Secrets are never sent to the browser (maskSettings).
  if (m === 'GET' && url.pathname === '/api/settings') {
    const show = rules => [...new Set(rules.map(r => r.replace(/^(Bash|PowerShell)\((.*):\*\)$/, '$2')))];
    const change = toolPolicy('change');
    const analyze = toolPolicy('analyze');
    return send(res, 200, {
      settings: maskSettings(readRaw().settings || {}),
      effective: {
        model: cfg.settings.model, reportModel: cfg.settings.reportModel, maxConcurrent: cfg.settings.maxConcurrent,
        limits: cfg.settings.limits, handoffs: cfg.settings.handoffs, dailyReport: cfg.settings.dailyReport, workflow: cfg.settings.workflow,
        housekeeping: cfg.settings.housekeeping, ui: cfg.settings.ui, claudeCommand: cfg.settings.claudeCommand,
        inheritClaudeEnv: cfg.settings.inheritClaudeEnv, workspacePath: cfg.settings.workspacePath, port: cfg.settings.port,
        workspace: cfg.settings.workspace, permissionMode: cfg.settings.permissionMode || '', permissionModes: PERMISSION_MODES,
        strictMcp: !!cfg.settings.strictMcp, allowCommands: cfg.settings.allowCommands || [],
        configFile: path.basename(cfg.file),
      },
      mondayTokenFromEnv: !!process.env.MONDAY_API_TOKEN,
      azdoTokenFromEnv: !!(process.env.AZDO_TOKEN || process.env.AZURE_DEVOPS_EXT_PAT),
      claude: await claudeFeatures(cfg.settings.claudeCommand),
      permissions: {
        change: show(change.allowed), analyze: show(analyze.allowed), denied: show(change.disallowed),
        projects: cfg.projects.map(p => ({ name: p.name, extra: p.allowCommands })),
      },
    });
  }

  if (m === 'PUT' && url.pathname === '/api/settings') {
    const form = await readBody(req);
    const raw = readRaw();
    const { settings, errors } = settingsFromForm(form, raw.settings || {});
    if (errors.length) return send(res, 400, { error: errors.join(' ') });
    const before = cfg.settings.claudeCommand;
    writeRaw({ ...raw, settings });
    cfg = loadConfig();
    if (cfg.settings.claudeCommand !== before) resetClaude();
    pump(); // a higher "agents at a time" or daily limit can start waiting work now
    emit('reload', {});
    // a new port takes effect after a restart; everything else applies straight away
    return send(res, 200, { ok: true, restartNeeded: cfg.settings.port !== LISTEN_PORT, port: cfg.settings.port });
  }

  /* ----- alerts ----- */
  // POST /api/presence {visible}: the dashboard says whether you are looking at it
  if (m === 'POST' && url.pathname === '/api/presence') {
    const { visible } = await readBody(req);
    presence.visible = !!visible;
    presence.at = Date.now();
    return send(res, 200, { ok: true });
  }
  // POST /api/alerts/test: a sample Windows notification from the server
  if (m === 'POST' && url.pathname === '/api/alerts/test') {
    const base = `http://localhost:${LISTEN_PORT}`;
    const r = await showToast({ title: 'Ready for review: Add paging to GET /invoices', body: 'Backend Engineer on DataEz · 2 commits (a test notification from Dev Crew)', launch: `${base}/#/today`, buttons: [{ label: 'Review', url: `${base}/#/today` }], tag: 'test' });
    return send(res, r.ok ? 200 : 400, r.ok ? { ok: true } : { error: r.error });
  }

  /* ----- Settings: roles editor ----- */
  // GET /api/roles: every role with its instructions, and the built-in defaults for "Reset".
  if (m === 'GET' && url.pathname === '/api/roles') {
    return send(res, 200, { roles: ROLES, defaults: Object.fromEntries(BUILT_IN_ROLES.map(r => [r.id, r])), overrides: readRaw().roles || [] });
  }
  // PUT /api/roles/:id: save a role (only what differs from the built-in one is stored).
  // DELETE /api/roles/:id: reset a built-in role to its default, or remove a custom role.
  if (parts[1] === 'roles' && parts[2] && (m === 'PUT' || m === 'DELETE')) {
    const id = parts[2];
    const raw = readRaw();
    const list = Array.isArray(raw.roles) ? raw.roles.filter(r => r && r.id !== id) : [];
    const def = BUILT_IN_ROLES.find(r => r.id === id);
    if (m === 'DELETE') {
      if (!def && S.tasks.some(t => t.role === id && ['queued', 'running'].includes(t.status))) return send(res, 409, { error: 'This role has work queued or running. Wait for it to finish first.' });
      writeRaw({ ...raw, roles: list });
    } else {
      const b = await readBody(req);
      const fields = {};
      for (const k of ['name', 'short', 'color', 'defaultMode', 'focus', 'prompt']) if (b[k] !== undefined) fields[k] = typeof b[k] === 'string' ? b[k].trim() : b[k];
      if (!def && (!/^[a-z][a-z0-9-]{0,30}$/.test(id) || id === 'stand-up')) return send(res, 400, { error: 'A role id is lower-case letters, digits and dashes, starting with a letter.' });
      const entry = { id };
      for (const [k, v] of Object.entries(fields)) if (!def || v !== def[k]) entry[k] = v;
      if (Object.keys(entry).length > 1 || !def) list.push(entry);
      writeRaw({ ...raw, roles: list });
    }
    cfg = loadConfig();
    emit('reload', {});
    return send(res, 200, { ok: true, roles: ROLES });
  }

  /* ----- Settings: integrations you add (tools for agents, notifications) ----- */
  if (m === 'GET' && url.pathname === '/api/integrations') {
    return send(res, 200, { integrations: maskIntegrations(cfg.settings.integrations), presets: INTEGRATION_PRESETS, projects: cfg.projects.map(p => ({ id: p.id, name: p.name })), roles: ROLES.map(r => ({ id: r.id, name: r.name })) });
  }
  // POST /api/integrations/test {form, id}: try it before (or after) saving
  if (m === 'POST' && url.pathname === '/api/integrations/test') {
    const { form, id } = await readBody(req);
    const existing = id ? (cfg.settings.integrations || []).find(i => i.id === id) : null;
    const { integration: i, errors } = cleanIntegration(form, existing, []);
    if (errors.length) return send(res, 400, { error: errors.join(' ') });
    if (i.type === 'webhook') {
      const r = await sendWebhook(i, webhookBody(i.format, { event: 'done', task: { id: 'test', title: 'Test message from Dev Crew', status: 'done', summary: 'If you can read this, the integration works.' }, projectName: 'Dev Crew', roleName: 'Dev Crew' }));
      return send(res, 200, { ok: r.ok, detail: r.ok ? 'Test message sent.' : r.error });
    }
    const r = i.transport === 'http' ? await testHttp(i) : await testStdio(i);
    return send(res, 200, { ok: r.ok, tools: r.tools, detail: r.ok ? `Connected: ${r.tools.length} tool${r.tools.length === 1 ? '' : 's'}` : r.error });
  }
  // PUT /api/integrations/:id (or _new) saves one; DELETE removes it
  if (parts[1] === 'integrations' && parts[2] && parts[2] !== 'test' && (m === 'PUT' || m === 'DELETE')) {
    const raw = readRaw();
    const list = Array.isArray((raw.settings || {}).integrations) ? raw.settings.integrations : [];
    const existing = parts[2] === '_new' ? null : list.find(i => i.id === parts[2]);
    if (parts[2] !== '_new' && !existing) return send(res, 404, { error: 'No such integration.' });
    let next;
    if (m === 'DELETE') next = list.filter(i => i.id !== parts[2]);
    else {
      const { integration, errors } = cleanIntegration(await readBody(req), existing, list.map(i => i.id));
      if (errors.length) return send(res, 400, { error: errors.join(' ') });
      next = existing ? list.map(i => (i.id === existing.id ? integration : i)) : [...list, integration];
    }
    writeRaw({ ...raw, settings: { ...(raw.settings || {}), integrations: next } });
    cfg = loadConfig();
    emit('reload', {});
    return send(res, 200, { ok: true, integrations: maskIntegrations(cfg.settings.integrations) });
  }

  /* ----- Settings: integrations ----- */
  // GET /api/checks: is each tool Dev Crew uses installed, signed in and working?
  if (m === 'GET' && url.pathname === '/api/checks') {
    const run = (cmd, args) => new Promise(resolve => execFile(cmd, args, { timeout: 20000, windowsHide: true }, (err, out, errOut) => resolve({ ok: !err, out: String(out || errOut || (err && err.message) || '').trim() })));
    const gh = fs.existsSync(path.join(process.env.LOCALAPPDATA || '', 'Programs', 'gh', 'bin', 'gh.exe')) ? path.join(process.env.LOCALAPPDATA, 'Programs', 'gh', 'bin', 'gh.exe') : 'gh';
    resetClaude();
    const [claude, git, ghVer, ghAuth, graph, graphMcp] = await Promise.all([
      claudeFeatures(cfg.settings.claudeCommand),
      run('git', ['--version']),
      run(gh, ['--version']),
      run(gh, ['auth', 'status']),
      run(graphifyCommand(), ['--help']),
      new Promise(resolve => { const p = path.join(process.env.USERPROFILE || process.env.HOME || '', '.local', 'bin', process.platform === 'win32' ? 'graphify-mcp.exe' : 'graphify-mcp'); resolve({ ok: fs.existsSync(p) }); }),
    ]);
    let mondayCheck;
    try { mondayCheck = await monday.check(); } catch (e) { mondayCheck = { ok: false, error: e.message }; }
    const line = s => s.split('\n')[0].slice(0, 160);
    const ghUser = /accounts+(S+)/i.exec(ghAuth.out) || /ass+(S+)/i.exec(ghAuth.out);
    return send(res, 200, { checks: [
      { id: 'claude', name: 'Claude Code', ok: claude.found, detail: claude.found ? `${claude.version}${claude.maxBudget ? '' : ' · no --max-budget-usd: update with claude update'}` : 'Not found. Install Claude Code and run claude once to sign in.', needed: 'Runs every agent.' },
      { id: 'git', name: 'Git', ok: git.ok, detail: git.ok ? line(git.out) : 'Not found on PATH.', needed: 'Worktrees and branches.' },
      { id: 'gh', name: 'GitHub CLI', ok: ghVer.ok && ghAuth.ok, detail: !ghVer.ok ? 'Not installed (only needed to post reviews on pull requests).' : ghAuth.ok ? `Signed in${ghUser ? ` as ${ghUser[1]}` : ''}` : 'Installed but not signed in: run gh auth login.', needed: 'Posting Code Reviewer findings on pull requests.' },
      { id: 'monday', name: 'monday.com', ok: mondayCheck.ok, detail: mondayCheck.ok ? `Connected as ${mondayCheck.detail}` : (mondayCheck.error === 'No token set.' ? 'No token: demo tickets are shown. Add a token below.' : mondayCheck.error), needed: 'Tickets on agent cards, assigning and updating tickets.' },
      { id: 'graphify', name: 'graphify', ok: graph.ok, detail: graph.ok ? `Installed${graphMcp.ok ? ', with graph tools (graphify-mcp)' : ''}` : 'Not installed where Dev Crew runs: uv tool install "graphifyy[mcp]" --python 3.12', needed: 'The Graph tab and the knowledge-graph option.' },
    ] });
  }
  // GET /api/monday/boards: the boards the token can see (the board picker in Edit project).
  if (m === 'GET' && url.pathname === '/api/monday/boards') {
    try { return send(res, 200, { connected: monday.connected(), boards: await monday.listBoards() }); }
    catch (e) { return send(res, 200, { connected: monday.connected(), boards: [], error: e.message }); }
  }

  /* ----- Settings: backups, export and import ----- */
  const BACKUP_DIR = path.join(DATA, 'config-backups');
  if (m === 'GET' && url.pathname === '/api/config/backups') {
    const list = fs.existsSync(BACKUP_DIR) ? fs.readdirSync(BACKUP_DIR).filter(f => /^crew\.config\.local\..*\.json$/.test(f)).sort().reverse() : [];
    return send(res, 200, { backups: list.slice(0, 20).map(f => {
      const full = path.join(BACKUP_DIR, f);
      let projects = 0;
      try { projects = (JSON.parse(fs.readFileSync(full, 'utf8')).projects || []).length; } catch { /* unreadable */ }
      return { name: f, at: fs.statSync(full).mtimeMs, size: fs.statSync(full).size, projects };
    }) });
  }
  if (m === 'POST' && url.pathname === '/api/config/restore') {
    const { name } = await readBody(req);
    if (!/^crew\.config\.local\.[\w.-]+\.json$/.test(String(name || ''))) return send(res, 400, { error: 'Unknown backup.' });
    const file = path.join(BACKUP_DIR, name);
    if (!fs.existsSync(file)) return send(res, 404, { error: 'That backup is gone.' });
    writeRaw(JSON.parse(fs.readFileSync(file, 'utf8'))); // validates, and backs up the current file first
    cfg = loadConfig();
    emit('reload', {});
    return send(res, 200, { ok: true });
  }
  // GET /api/config/export: the whole setup as a file, without the monday.com token.
  if (m === 'GET' && url.pathname === '/api/config/export') {
    const raw = readRaw();
    if (raw.settings && raw.settings.monday) raw.settings.monday = { ...raw.settings.monday, token: '' };
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-disposition': `attachment; filename="dev-crew-config-${dayKey(Date.now())}.json"`, 'cache-control': 'no-store' });
    return res.end(JSON.stringify(raw, null, 2) + '\n');
  }
  // POST /api/config/import {config}: replace the setup with an exported one (the current file is
  // backed up first; this machine's monday.com token is kept when the file has none).
  if (m === 'POST' && url.pathname === '/api/config/import') {
    const { config } = await readBody(req);
    if (!config || typeof config !== 'object' || !Array.isArray(config.projects)) return send(res, 400, { error: 'This is not a Dev Crew config file (it has no "projects" list).' });
    const cur = readRaw();
    const next = JSON.parse(JSON.stringify(config));
    const tok = cur.settings && cur.settings.monday && cur.settings.monday.token;
    if (tok && !(next.settings && next.settings.monday && next.settings.monday.token)) next.settings = { ...(next.settings || {}), monday: { ...((next.settings || {}).monday || {}), token: tok } };
    writeRaw(next);
    cfg = loadConfig();
    emit('reload', {});
    return send(res, 200, { ok: true, projects: cfg.projects.length });
  }

  if (m === 'GET' && url.pathname === '/api/people') return send(res, 200, { people: readRaw().people || [] });

  if (m === 'PUT' && url.pathname === '/api/people') {
    const { people } = await readBody(req);
    writeRaw({ ...readRaw(), people: peopleFromForm(people) });
    cfg = loadConfig();
    emit('reload', {});
    return send(res, 200, { ok: true });
  }

  return send(res, 404, { error: 'Not found.' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  // the port this process listens on: a new port saved in Settings only applies after a restart
  const refused = checkRequest({ method: req.method, pathname: url.pathname, headers: req.headers, port: LISTEN_PORT });
  if (refused) return send(res, refused.code, { error: refused.error });
  try {
    if (req.method === 'GET' && url.pathname.startsWith('/act/')) return runActionLink(url.pathname.slice(5), res);
    if (url.pathname.startsWith('/api/')) return await route(req, res, url);
    const file = path.join(PUBLIC, url.pathname === '/' ? 'index.html' : path.normalize(url.pathname));
    if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404);
      return res.end('Not found');
    }
    res.writeHead(200, { 'content-type': (TYPES[path.extname(file)] || 'application/octet-stream') + '; charset=utf-8', 'cache-control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    send(res, 400, { error: e.message });
  }
});

const shutdown = () => {
  for (const h of running.values()) if (h.kill) h.kill();
  store.flush();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.listen(LISTEN_PORT, '127.0.0.1', async () => {
  const f = await claudeFeatures(cfg.settings.claudeCommand);
  console.log(`\nDev Crew → http://localhost:${LISTEN_PORT}`);
  console.log(`  config:    ${cfg.file}`);
  console.log(`  workspace: ${cfg.settings.workspacePath}`);
  for (const p of cfg.projects) {
    console.log(`  · ${p.name.padEnd(22)} ${p.exists ? `${p.repos.length} repo(s): ${p.repos.map(r => r.name).join(', ') || '—'}` : `folder missing (${p.path})`}`);
  }
  for (const pr of cfg.problems) console.log(`  ! ${pr}`);
  console.log(`  claude:    ${f.found ? f.version : 'NOT FOUND — install Claude Code and log in'}`);
  const dr = cfg.settings.dailyReport;
  console.log(`  stand-up:  ${dr.enabled ? `daily at ${dr.at}${dr.weekdaysOnly ? ' on weekdays' : ''}` : 'off'} · ${cfg.settings.maxConcurrent} agent(s) at a time\n`);
  pump();
  setTimeout(checkDaily, 5000);
  refreshMonday().then(() => {
    const snap = monday.snapshot();
    console.log(`  monday:    ${snap.connected ? `connected · ${Object.values(snap.boards).filter(b => !b.demo).length} board(s)` : 'not connected (demo tickets) · set MONDAY_API_TOKEN to connect'}`);
  }).catch(e => console.warn(e.message));
});
