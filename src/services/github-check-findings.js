'use strict';

// What GitHub's required checks found on a change's head, once they failed.
//
// A merge GitHub refuses over its required checks used to be known to
// Homeroom only as "failing" (routes/votes.js githubChecksOf): which check
// failed, and why, stayed in GitHub's Actions logs, which most members cannot
// open. On #7420 the reason was one line a scan job had written as an
// annotation ("Node.js: tar@7.5.24: CVE-2026-140241 (fix 8.0.0)"), and
// nobody on Homeroom could see it.
//
// readFindings() reads, for each failed required check on the head, its own
// failure annotations (the security gates write each finding as one), less
// the runner's generic "Process completed with exit code N". The proposal
// machine keeps the answer with the merge's hold, so the change's page, the
// stuck line and Homeroom bot's fix turn all read the same words.
//
// Like github-checks-progress.js this is a courtesy, never a fact the merge
// depends on: anything that stops Homeroom reading (no `checks: read`, no
// branch protection, a 404, a rate limit, a slow GitHub) answers [] and the
// page says only that the checks failed, as before.

const github = require('./github');
const githubPause = require('./github-pause');
const repoRef = require('./repo-ref');
const { requiredNames } = require('./github-checks-progress');

const READ_TIMEOUT_MS = 8000;
const MAX_CHECK_RUNS = 100;
// A page lists a few checks with a few findings each: enough to say what
// went wrong, and a stored hold stays small.
const MAX_CHECKS = 8;
const MAX_FINDINGS = 3;
const MAX_TEXT = 240;
const SHA_RE = /^[0-9a-f]{40}$/i;
const FAILED = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure']);
const GENERIC = /^Process completed with exit code \d+\.?$/;
// A gate that sums up the other checks ("Lockfiles: failure; images:
// failure; regressions: success") repeats what those checks say themselves.
const SUMMARY = /^[^:;]{1,60}: (?:success|failure|skipped|cancelled|neutral)(?:; [^:;]{1,60}: (?:success|failure|skipped|cancelled|neutral))+\.?$/i;

function clip(text) {
  const line = String(text || '').split('\n')[0].trim();
  return line.length > MAX_TEXT ? `${line.slice(0, MAX_TEXT - 1)}…` : line;
}

/**
 * Pure: an annotation list's findings, in GitHub's order. Only `failure`
 * annotations count (a warning is not why a check failed), the runner's own
 * "Process completed with exit code N" says nothing about why, and a gate's
 * sum of the other checks ("Lockfiles: failure; images: failure") repeats them.
 */
function failureMessages(annotations) {
  const out = [];
  for (const a of Array.isArray(annotations) ? annotations : []) {
    if (!a || a.annotation_level !== 'failure' || !a.message) continue;
    const message = clip(a.message);
    if (!message || GENERIC.test(message) || SUMMARY.test(message)) continue;
    if (!out.includes(message)) out.push(message);
  }
  return out;
}

/**
 * Pure: one failed check as the page draws it. `messages` are its findings
 * (failureMessages); with none, its failed step names where it stopped.
 */
function finding(run, messages, step = null) {
  return {
    name: clip(run.name),
    conclusion: String(run.conclusion || 'failure'),
    url: typeof run.html_url === 'string' && /^https:\/\/github\.com\//.test(run.html_url) ? run.html_url : null,
    findings: messages.slice(0, MAX_FINDINGS),
    more: Math.max(0, messages.length - MAX_FINDINGS),
    step: messages.length ? null : (step ? clip(step) : null),
  };
}

// A failed job's failed step, read only for a check that left no finding.
async function failedStep(octokit, owner, repo, run) {
  try {
    if (!run || !run.details_url || !/\/actions\/runs\/\d+\/job\/\d+/.test(String(run.details_url))) return null;
    const { data } = await octokit.rest.actions.getJobForWorkflowRun({ owner, repo, job_id: run.id });
    const step = ((data && data.steps) || []).find((s) => s && s.conclusion === 'failure');
    return step ? step.name || null : null;
  } catch (_) {
    return null;
  }
}

async function load(owner, repo, sha) {
  const octokit = await github.getReadOctokit(owner);
  const [branch, runs] = await Promise.all([
    octokit.rest.repos.getBranch({ owner, repo, branch: 'main' }),
    octokit.rest.checks.listForRef({ owner, repo, ref: sha, filter: 'latest', per_page: MAX_CHECK_RUNS }),
  ]);
  const required = requiredNames(branch && branch.data && branch.data.protection
    && branch.data.protection.required_status_checks);
  const latest = new Map();
  for (const run of (runs && runs.data && Array.isArray(runs.data.check_runs) ? runs.data.check_runs : [])) {
    if (run && typeof run.name === 'string' && !latest.has(run.name)) latest.set(run.name, run);
  }
  // The required checks that failed, in branch protection's order.
  const failed = required.map((name) => latest.get(name))
    .filter((run) => run && run.status === 'completed' && FAILED.has(String(run.conclusion)))
    .slice(0, MAX_CHECKS);
  return Promise.all(failed.map(async (run) => {
    let messages = [];
    try {
      const { data } = await octokit.rest.checks.listAnnotations({ owner, repo, check_run_id: run.id, per_page: 100 });
      messages = failureMessages(data);
    } catch (_) {
      messages = [];
    }
    return finding(run, messages, messages.length ? null : await failedStep(octokit, owner, repo, run));
  }));
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), ms);
      if (timer && typeof timer.unref === 'function') timer.unref();
    }),
  ]);
}

/**
 * The failed required checks on `headSha`, each with what it found:
 * `[{ name, conclusion, url, findings: [text], more, step }]`, or [] when
 * none failed or Homeroom could not read them. Never throws. A repository on
 * Homeroom's own git host has no GitHub checks and answers [] without a
 * request.
 */
async function readFindings({ repoUrl, headSha } = {}) {
  if (!repoUrl || repoRef.isHosted(repoUrl)) return [];
  if (!github.isEnabled() || githubPause.isPaused()) return [];
  const parsed = repoRef.parse(repoUrl);
  if (!parsed || parsed.host !== 'github' || !parsed.owner || !parsed.repo) return [];
  const sha = typeof headSha === 'string' ? headSha.trim().toLowerCase() : '';
  if (!SHA_RE.test(sha)) return [];
  try {
    const answer = await withTimeout(load(parsed.owner, parsed.repo, sha), READ_TIMEOUT_MS);
    return Array.isArray(answer) ? answer : [];
  } catch (_) {
    return [];
  }
}

/**
 * Pure: one line naming the first failed check and its first finding, for
 * the stuck line and the bot's hand-off ("Build and scan platform: Node.js:
 * tar@7.5.24: CVE-2026-140241 (fix 8.0.0)"), or null when nothing was read.
 */
function summaryLine(findings) {
  const first = (Array.isArray(findings) ? findings : []).find((f) => f && f.name);
  if (!first) return null;
  const why = (first.findings && first.findings[0]) || (first.step ? `failed at "${first.step}"` : null);
  return why ? `${first.name}: ${why}` : first.name;
}

module.exports = {
  readFindings,
  failureMessages,
  summaryLine,
  MAX_CHECKS,
  MAX_FINDINGS,
};
