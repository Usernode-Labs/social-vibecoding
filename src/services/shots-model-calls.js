'use strict';

// What a visible change's own code adds that needs a model answer. The
// before & after copies have no model key (services/shots-demo-states.js),
// so no model produces anything on them: not Homeroom bot's reply, and not
// an app's own AI feature. A declaration was warned about that only when its
// words asked or messaged the bot, and PR #7454's change (a new project's
// name suggested by a model) mentioned no bot at all: the shots run spent
// its time and failed with shots_capture_incomplete, and the building agent
// was never told. This reads the change's diff instead, so a route or helper
// that adds a model call is named while the author can still declare again.
//
// Advisory, like every other piece of declaration advice: a declaration is
// never refused for it, and a diff that cannot be read is simply no finding.
// Only the lines the change ADDS are read, so a model call already in the
// base does not warn. Pure apart from readChangeDiff, which fetches the same
// diff the shots run uses.

const github = require('./github');

// A change's own code, as the worker sends it (JavaScript and TypeScript).
const CODE_FILE = /\.(?:[cm]?js|tsx?)$/;
const MAX_DIFF_CHARS = 60000;
const MAX_FINDINGS = 5;
const MAX_DESCRIBED = 3;

// A route definition whose body follows: router.post('/api/apps/x', …).
const ROUTE_LINE = /\b(?:router|app)\.(get|post|put|patch|delete)\(\s*['"`]([^'"`]+)['"`]/;
// A call to one of the helper model's named generators.
const LLM_GENERATE = /\b(?:llm|llmService)\.(generate[A-Z]\w*)\s*\(/;
const STREAM_CHAT = /\bstreamChat\s*\(/;
const HELPER_CALL = /\bhelper(?:Message|Answer)\s*\(/;
// The function a helper call sits in, when the hunk declares it.
const GENERATE_BLOCK = /\b(?:async\s+)?function\s+(generate[A-Z]\w*)\s*\(/;
// A route that answers differently when no model is configured.
const IS_ENABLED_OFF = /!\s*(?:llm|llmService)\.isEnabled\(\)|isEnabled\(\)\s*===?\s*false/;
// A key of llm.js's HELPER_TIME_LIMIT_MS.
const LIMIT_KEY = /^\s*['"]?(\w[\w-]*)['"]?\s*:\s*\d/;
const LIMITS_FILE = /(^|\/)src\/services\/llm\.js$/;

function fileOf(line) {
  const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
  return match ? match[2] : null;
}

function routeOf(line) {
  const match = ROUTE_LINE.exec(line);
  return match ? `${match[1].toUpperCase()} ${match[2]}` : null;
}

/** One finding in words, for the declaration's warning. */
function describeModelCall(finding) {
  if (!finding || !finding.helper) return '';
  if (finding.helper === 'llm.isEnabled() is false') {
    return finding.route
      ? `the route ${finding.route} answers differently without a model (llm.isEnabled() is false)`
      : `llm.isEnabled() is false in ${finding.file}`;
  }
  return finding.route
    ? `the route ${finding.route} calls ${finding.helper}`
    : `${finding.helper} in ${finding.file}`;
}

/**
 * The model calls a unified diff ADDS, at most five, deduplicated:
 * `{ file, helper, route }`, `route` null when the call is in no route.
 * `helper` is the generator, `streamChat`, `helperMessage`, a new
 * HELPER_TIME_LIMIT_MS key, or "llm.isEnabled() is false" for a route that
 * answers differently without a model. Files under tests/ are skipped, so a
 * test that mocks a generator does not warn. Pure.
 */
function findModelCalls(diffText) {
  if (typeof diffText !== 'string' || !diffText) return [];
  const found = [];
  const seen = new Set();
  const note = (helper) => {
    if (!helper || found.length >= MAX_FINDINGS) return;
    const key = `${file}\u0000${helper}\u0000${route || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    found.push({ file, helper, route });
  };

  let file = null;
  let route = null;
  let block = null;
  let inLimits = false;

  for (const line of diffText.split('\n')) {
    if (line.startsWith('diff --git ')) {
      file = fileOf(line);
      route = null;
      block = null;
      inLimits = false;
      continue;
    }
    if (!file || !CODE_FILE.test(file) || /(^|\/)tests\//.test(file)) continue;
    // File headers are not content; removed lines never count.
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    const added = line.startsWith('+');
    const context = line.startsWith(' ') || line.startsWith('@@');
    if (!added && !context) continue;
    const text = added ? line.slice(1) : line;

    // Context and added lines both say which route and function a later
    // added call sits in.
    const routeHere = routeOf(text);
    if (routeHere) route = routeHere;
    const blockHere = GENERATE_BLOCK.exec(text);
    if (blockHere) block = blockHere[1];
    if (LIMITS_FILE.test(file) && /HELPER_TIME_LIMIT_MS\s*=\s*/.test(text)) inLimits = true;
    if (inLimits && /^\s*\}\)/.test(text)) {
      inLimits = false;
      continue;
    }
    if (!added) continue;

    const generated = LLM_GENERATE.exec(text);
    if (generated) note(`llm.${generated[1]}`);
    if (STREAM_CHAT.test(text)) note('streamChat');
    if (HELPER_CALL.test(text)) note(block || 'helperMessage');
    if (IS_ENABLED_OFF.test(text)) note('llm.isEnabled() is false');
    if (inLimits) {
      const key = LIMIT_KEY.exec(text);
      if (key) note(`HELPER_TIME_LIMIT_MS.${key[1]}`);
    }
  }
  return found.slice(0, MAX_FINDINGS);
}

/** The findings, in words, for a warning's lead: at most three, routes first. */
function describeModelCalls(findings) {
  const all = Array.isArray(findings) ? findings : [];
  // A route that CALLS a model leads, since that is where the author looks;
  // then a route that only answers differently without one, then the helper-
  // body findings, which fill whatever space is left.
  const routed = all.filter((finding) => finding && finding.route);
  const ordered = [
    ...routed.filter((finding) => finding.helper !== 'llm.isEnabled() is false'),
    ...routed.filter((finding) => finding.helper === 'llm.isEnabled() is false'),
    ...all.filter((finding) => !finding || !finding.route),
  ];
  return ordered.slice(0, MAX_DESCRIBED).map(describeModelCall).filter(Boolean);
}

/**
 * The change's diff against the revision the shots run will use, read from
 * GitHub. Head and base are resolved as services/shots-orchestrator.js
 * resolves them for a run; the base is where the branch meets the default
 * branch when the session has no recorded handoff base. Null when there is
 * no exact head or base, and on any error: the declaration still goes ahead.
 */
async function readChangeDiff(pool, sessionId, { githubService = github } = {}) {
  try {
    // Required here so this module stays cheap to load outside the shots
    // path (the declare route and its unit tests).
    const orchestrator = require('./shots-orchestrator');
    const environment = require('./shots-environment');
    const session = await orchestrator.loadSession(pool, sessionId);
    const head = orchestrator.headForSession(session);
    if (!head) return null;
    const { owner, repo } = environment.repoParts(session.repo_url);
    let base = String(session.handoff_base_sha || '').trim().toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(base)) {
      const repository = await githubService.getRepoHead(owner, repo);
      const comparison = await githubService.compareRefs(
        owner, repo, `${repository.defaultBranch}...${head}`
      );
      base = String(comparison?.mergeBaseSha || '').trim().toLowerCase();
    }
    if (!/^[0-9a-f]{40}$/.test(base)) return null;
    return await githubService.getProposalDiff(owner, repo, `${base}...${head}`, MAX_DIFF_CHARS);
  } catch {
    return null;
  }
}

module.exports = {
  CODE_FILE,
  MAX_DIFF_CHARS,
  findModelCalls,
  describeModelCall,
  describeModelCalls,
  readChangeDiff,
};
