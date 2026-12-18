// Workshop themes. The Workshop view (the Dev screen's lander) groups
// everything on an app's board — open issues, proposals under vote, shared
// sessions, recently landed changes — into a handful of THEMES: what the
// work is about, rather than which lifecycle column it sits in.
//
// ── Two stages, one row ───────────────────────────────────────────────
//
// The first cut asked one model call for the themes AND the placement of
// every card, once per (throttled) page view, and hashed the whole board to
// decide when. Three things followed on the platform's own board: the hash
// changed on every vote, so the grouping always read as stale; the input
// was capped at two hundred issues while the page drew every open one; and
// the model, asked to name three hundred keys in a single answer, named
// the ones it had written about and stopped — so most cards sat under
// "Not yet grouped" for good. The grouping is now a pipeline:
//
//   1. SNAPSHOT (buildThemeInput) — every card the board draws, keyed the
//      way the client keys its card models.
//   2. DIFF — the snapshot's keys against the row's PLACEMENTS (key →
//      theme id). Keys that are gone are dropped; keys that are new are
//      what placement has to do; both count as CHURN since the last
//      discovery. Votes, comments and edits are not churn.
//   3. DISCOVERY (llm.generateWorkshopThemeDefinitions), when due — the
//      whole snapshot in, theme DEFINITIONS out: name, description, saying
//      and a few anchor cards. Due on the first run, when the definitions
//      are a day old and anything has changed since, or when churn since
//      the last discovery reaches a tenth of the board (needsDiscovery).
//   4. PLACEMENT (llm.placeWorkshopItems) — batches of cards with the
//      definitions, one theme id (or none) per card, validated per batch
//      and retried once for anything the model skipped. After a discovery
//      every card is placed; otherwise only the new ones.
//   5. PERSIST + NOTIFY — the row (app_workshop_themes) holds the
//      definitions, the placements, the cards the placer could not fit
//      (`unplaced`, which count as churn), the churn counters, the last
//      failure and when the app was last viewed; then ws.pushWorkshopUpdate
//      tells open Workshop pages to re-fetch.
//
// The reconcile runs from three triggers, all through the same function:
// a board change (ws.pushSessionUpdate / pushIssueUpdate → noteBoardChange,
// debounced per app), the hourly workshop-themes clock over apps viewed in
// the last week (sweepTargets, each app a target: sweepApp), and a GET that finds no draft, cards the row does not know,
// a stage run under another prompt version or a paragraph that is due
// (getThemes), so a first visit still starts one. GET never waits on the
// model: it serves what the row has, with `coverage` saying how much of the
// board that is.
//
// ── Prompt versions ───────────────────────────────────────────────────
//
// Each stage's prompt carries an integer version (llm.WORKSHOP_*_VERSION)
// and the row records the version each stage last ran with. A mismatch
// makes that stage due now, whatever its clocks and churn say: discovery
// re-drafts, placement re-places every card against the standing
// definitions, the digest is rewritten (needsDiscovery, reconcile,
// digestDue). The version is stamped on the ATTEMPT, so a bump against a
// failing model is one call and then the usual backoff, never a retry on
// every view. Before this a prompt change reached an app only when its own
// window ran out — a day, or never on a settled board.
// tests/workshop-prompt-versions.test.js pins each prompt's source to its
// version so a prompt edit cannot ship without deciding whether to bump.
//
// Spend lands on the platform's own account (fleet-maintenance's
// usernode-platform user), never on whoever opened the page or filed the
// issue whose arrival triggered a placement.
//
// When there is no model (staging, self-hosted without a key) the view is
// not empty: `fallbackThemes` groups by the community-voted category — the
// grouping the board already has — computed per request and never cached.
const crypto = require('crypto');
const github = require('./github');
const githubBudget = require('./github-budget');
const topicAttrs = require('./topic-attributes');
const issueProgress = require('./issue-progress');
const { countedVotePredicateSql } = require('./pr-vote-revision');
const { GOVERNANCE_KINDS } = require('./governance-kinds');
const limits = require('./limits');
const llm = require('./llm');
const log = require('./logger');
const repoRef = require('./repo-ref');
const voteTitles = require('./vote-title');
const { voteTitleText } = voteTitles;

// Caps keep the prompt bounded on a huge app. The issue cap is
// github.fetchPublicIssues' own ceiling: the snapshot is the board, not a
// sample of it — the first cut's two hundred left every older issue of a
// busy repository ungroupable by construction. Every list overflow is
// disclosed to the model via `truncated`.
const MAX_ISSUES = 1000;
const MAX_REVIEW = 100;
const MAX_GOV = 40;
const MAX_SESSIONS = 60;
const MAX_MERGED = 100;
const MERGED_WINDOW_DAYS = 30;
const TITLE_MAX = 140;
const EXCERPT_MAX = 240;

function envInt(name, dflt, floor) {
  const v = parseInt(process.env[name] || String(dflt), 10);
  return Math.max(Number.isFinite(v) ? v : dflt, floor);
}

// Discovery cadence. A discovery is due when the definitions are this old
// AND anything has changed since (a quiet board is not re-drafted), or
// sooner when churn — cards added, cards removed, cards the placer could
// not fit — reaches this share of the board the definitions were drafted
// from. Floored so a mis-set value cannot spin the model.
const DISCOVERY_MAX_AGE_MS = envInt('WORKSHOP_THEMES_MAX_AGE_MS', 24 * 60 * 60 * 1000, 60 * 60 * 1000);
const DRIFT_RATIO = (() => {
  const v = parseFloat(process.env.WORKSHOP_THEMES_DRIFT_RATIO || '0.1');
  return Math.min(1, Math.max(Number.isFinite(v) ? v : 0.1, 0.01));
})();
// A board change starts a reconcile after this quiet period, so a burst —
// a merge that closes three issues and lands a row — is one placement call.
const CHANGE_DEBOUNCE_MS = envInt('WORKSHOP_THEMES_DEBOUNCE_MS', 30 * 1000, 1000);
// After a failed stage, no retry for this long. Without it a persistent
// failure (a model outage, output the sanitiser rejects) could cost one
// model call per board change. The failure is also what the GET reports.
const FAILURE_BACKOFF_MS = envInt('WORKSHOP_THEMES_FAILURE_BACKOFF_MS', 5 * 60 * 1000, 30 * 1000);
// The row-level lease one reconcile holds; a crashed holder's lease lapses.
const LEASE_INTERVAL = '10 minutes';
// Cards per placement call.
const PLACEMENT_BATCH = 40;
// The sweep re-checks apps somebody opened this recently.
const SWEEP_VIEWED_INTERVAL = '7 days';
const SWEEP_MAX_APPS = 200;

const IS_STAGING = process.env.USERNODE_ENV === 'staging';

const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
const day = (v) => {
  const t = Date.parse(v || '');
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : null;
};

// The first sentences of a body, flattened: enough for the model to tell a
// "dark mode resets" issue from a "dark mode toggle placement" one, not the
// whole markdown.
function excerpt(text) {
  const flat = String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[#*_>`\[\]()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return flat ? flat.slice(0, EXCERPT_MAX) : null;
}

function parseOwnerRepo(repoUrl) {
  return repoRef.ownerRepo(repoUrl);
}

const linkedOf = (r) => (Array.isArray(r.linked_issues) ? r.linked_issues : [])
  .map((n) => parseInt(n, 10)).filter(Number.isFinite);

// ── 1. The snapshot ───────────────────────────────────────────────────
//
// One item per board card, keyed the way the client's card models are:
// `issue:<number>` for a GitHub issue (open, or closed by an applied
// close-issue proposal — the board's "Shipped this week" draws those),
// `session:<id>` for anything that is a chat_sessions row (a proposal, a
// shared session, a merged change) and `gov:<id>` for a governance
// proposal. The client joins on these keys. A key is listed once; the open
// issue wins over a close row for the same number.
async function buildThemeInput(pool, app) {
  const appId = app.id;

  let ghIssues = [];
  let issuesTruncated = false;
  const or = parseOwnerRepo(app.repo_url);
  if (or) {
    try {
      const res = await github.fetchPublicIssues(or.owner, or.repo);
      // 18 Dec 2026: less what a visitor with no account sent that no member
      // has started (services/visitor-suggestions.js): a model reads a
      // stranger's words only after a member has. Not readable: none.
      ghIssues = await require('./visitor-suggestions').withoutWaiting(
        pool, appId, Array.isArray(res && res.issues) ? res.issues : []);
      issuesTruncated = !!(res && res.truncatedList);
    } catch (err) {
      log.warn('workshop-themes', 'issue fetch failed', { app: app.slug, message: err.message });
    }
  }
  let attrs = new Map();
  if (ghIssues.length) {
    try {
      attrs = await topicAttrs.summarizeForTargets(
        pool, appId, 'issue', ghIssues.map((i) => i.number), null
      );
    } catch (err) {
      log.warn('workshop-themes', 'attribute summary failed', { app: app.slug, message: err.message });
    }
  }
  const top = (s) => (s && s.top) || null;
  const categoryOf = new Map();
  const items = [];
  const seen = new Set();
  const push = (item) => {
    if (!item.key || seen.has(item.key)) return;
    seen.add(item.key);
    items.push(item);
  };
  // #1903: an issue somebody is on belongs in the underway lane, not in
  // open. Both halves of the in-progress status count — a hand-set claim and
  // a live dev session that names the issue — because the alternative is the
  // card the Board already shows as in progress sitting in `open` here.
  //
  // One-directional on purpose: a group-voted ASSIGNEE does not move
  // anything. "Who should do this" and "who is doing it" are different
  // facts, and only the second one is a lane. Claiming casts the assignee
  // vote too (routes/issues.js's claim route has done that since it was
  // written), so pressing Claim is the one gesture that does both.
  let inProgress = new Set();
  try {
    inProgress = await issueProgress.inProgressIssueNumbers(pool, appId);
  } catch (err) {
    // A failed read must not empty the board. Every issue then reads `open`,
    // which is exactly the behaviour this change replaces — degraded, not broken.
    log.warn('workshop-themes', 'in-progress read failed', { app: app.slug, message: err.message });
  }
  // A request the platform filed about itself is in its signal's topic
  // unless the group voted it elsewhere (services/platform-signals.js).
  const signalTopics = await require('./platform-signals').topicsByIssue(pool, appId);
  for (const i of ghIssues.slice(0, MAX_ISSUES)) {
    const a = attrs.get(i.number) || {};
    const category = top(a.category) || signalTopics.get(Number(i.number)) || null;
    categoryOf.set(i.number, category);
    push({
      key: `issue:${i.number}`,
      kind: 'issue',
      state: inProgress.has(i.number) ? 'underway' : 'open',
      title: clip(i.title, TITLE_MAX),
      excerpt: excerpt(i.body),
      by: i.user || null,
      category,
      priority: top(a.priority),
      updated: day(i.updatedAt),
    });
  }

  // Proposals under vote. `linked_issues` lets a proposal inherit its
  // issue's category in the fallback grouping, and tells the model the two
  // belong together.
  const { rows: reviewRows } = await pool.query(
    `SELECT cs.id, cs.pr_number, cs.pr_title, cs.pr_summary_md, cs.linked_issues, cs.status,
            cs.created_at, u.username,
            (SELECT COUNT(*) FROM pr_votes pv
              WHERE pv.session_id = cs.id AND pv.vote = 'yes'
                AND ${countedVotePredicateSql('pv', 'cs')}) AS yes_count,
            (SELECT COUNT(*) FROM pr_votes pv
              WHERE pv.session_id = cs.id AND pv.vote = 'no'
                AND ${countedVotePredicateSql('pv', 'cs')}) AS no_count
       FROM chat_sessions cs
       LEFT JOIN users u ON u.id = cs.user_id
      WHERE cs.app_id = $1 AND cs.status IN ('promoted', 'merging')
      ORDER BY cs.created_at DESC
      LIMIT $2`,
    [appId, MAX_REVIEW + 1]
  );
  for (const r of reviewRows.slice(0, MAX_REVIEW)) {
    const linked = linkedOf(r);
    push({
      key: `session:${r.id}`,
      kind: 'proposal',
      state: 'review',
      pr: r.pr_number,
      title: clip(r.pr_title, TITLE_MAX),
      excerpt: excerpt(r.pr_summary_md),
      by: r.username || null,
      linked,
      category: linked.map((n) => categoryOf.get(n)).find(Boolean) || null,
      yes: Number(r.yes_count) || 0,
      no: Number(r.no_count) || 0,
      since: day(r.created_at),
    });
  }

  // Governance proposals only. `issues` also holds a `general` twin of
  // every request filed through the platform (services/governance-kinds.js):
  // the request is already here as its `issue:<n>` card, and the twin stays
  // open long after the request closes. Read without the kind filter, each
  // open twin came in again as a `gov:` card "in review", and enough of them
  // pushed the real proposals past MAX_GOV.
  const { rows: govRows } = await pool.query(
    `SELECT i.id, i.kind, i.title, i.payload, u.username AS created_by_username, i.created_at
       FROM issues i
       LEFT JOIN users u ON u.id = i.created_by
      WHERE i.app_id = $1 AND i.status = 'open'
        AND i.kind = ANY($3::text[])
      ORDER BY i.created_at DESC
      LIMIT $2`,
    [appId, MAX_GOV + 1, [...GOVERNANCE_KINDS]]
  );
  for (const r of govRows.slice(0, MAX_GOV)) {
    push({
      key: `gov:${r.id}`,
      kind: 'governance',
      state: 'review',
      title: clip(
        r.kind === 'rename' && r.payload && r.payload.newName
          ? `Rename to ${r.payload.newName}` : voteTitleText(r.kind, r.payload, r.title),
        TITLE_MAX
      ),
      by: r.created_by_username || null,
      category: null,
      since: day(r.created_at),
    });
  }

  // Shared in-progress sessions ONLY (shared_at IS NOT NULL): the row is
  // app-wide, so a private session must never enter the input. The client
  // places the viewer's own private sessions by their linked issue.
  const { rows: sessionRows } = await pool.query(
    `SELECT cs.id, cs.session_title, cs.pr_title, cs.branch_name, cs.linked_issues, u.username, cs.created_at
       FROM chat_sessions cs
       LEFT JOIN users u ON u.id = cs.user_id
      WHERE cs.app_id = $1 AND cs.shared_at IS NOT NULL
        AND cs.status IN ('active', 'paused') AND cs.is_headless = FALSE
      ORDER BY cs.shared_at ASC
      LIMIT $2`,
    [appId, MAX_SESSIONS + 1]
  );
  for (const r of sessionRows.slice(0, MAX_SESSIONS)) {
    const linked = linkedOf(r);
    push({
      key: `session:${r.id}`,
      kind: 'session',
      state: 'underway',
      title: clip(r.session_title || r.pr_title || r.branch_name || 'Untitled session', TITLE_MAX),
      by: r.username || null,
      linked,
      category: linked.map((n) => categoryOf.get(n)).find(Boolean) || null,
      since: day(r.created_at),
    });
  }

  // Recently landed changes: the last month BY MERGE DATE, so a theme can
  // say what shipped in it — a branch cut two months ago that landed this
  // week is this week's news. Older history is the board's Done column's.
  const window = `${MERGED_WINDOW_DAYS} days`;
  const { rows: mergedRows } = await pool.query(
    `SELECT cs.id, cs.pr_number, cs.pr_title, cs.pr_summary_md, cs.linked_issues, u.username, cs.created_at, cs.merged_at
       FROM chat_sessions cs
       LEFT JOIN users u ON u.id = cs.user_id
      WHERE cs.app_id = $1 AND cs.status = 'merged'
        AND COALESCE(cs.merged_at, cs.created_at) >= NOW() - $2::interval
      ORDER BY COALESCE(cs.merged_at, cs.created_at) DESC
      LIMIT $3`,
    [appId, window, MAX_MERGED + 1]
  );
  for (const r of mergedRows.slice(0, MAX_MERGED)) {
    const linked = linkedOf(r);
    push({
      key: `session:${r.id}`,
      kind: 'merged',
      state: 'merged',
      pr: r.pr_number,
      title: clip(r.pr_title, TITLE_MAX),
      // The plain-language summary voters read, as the review rows already
      // carry. A merged row had only its title, and a title on this board
      // reads like "the row is the card compressed" — evocative, and useless
      // for saying what a person using the app will notice. The summary is
      // written for exactly that reader.
      excerpt: excerpt(r.pr_summary_md),
      by: r.username || null,
      linked,
      category: linked.map((n) => categoryOf.get(n)).find(Boolean) || null,
      at: day(r.merged_at || r.created_at),
    });
  }

  // Issues closed by an applied close-issue proposal in the same window:
  // routes/votes.js's /merged folds them into the Completed stream, and the
  // client keys such a row on the issue it closed.
  const { rows: closedRows } = await pool.query(
    `SELECT i.id, i.title, i.payload, i.github_issue_number, u.username AS created_by_username, i.created_at
       FROM issues i
       LEFT JOIN users u ON u.id = i.created_by
      WHERE i.app_id = $1 AND i.kind = 'close_issue' AND i.status = 'closed'
        AND i.payload ? 'appliedAt'
        AND i.created_at >= NOW() - $2::interval
      ORDER BY i.created_at DESC
      LIMIT $3`,
    [appId, window, MAX_MERGED + 1]
  );
  for (const r of closedRows.slice(0, MAX_MERGED)) {
    const p = r.payload || {};
    const n = parseInt(p.issueNumber != null ? p.issueNumber : r.github_issue_number, 10);
    if (!Number.isFinite(n)) continue;
    push({
      key: `issue:${n}`,
      kind: 'closed-issue',
      state: 'merged',
      title: clip(p.issueTitle || r.title, TITLE_MAX),
      by: r.created_by_username || null,
      category: categoryOf.get(n) || null,
      at: day(p.appliedAt || r.created_at),
    });
  }

  const input = {
    appName: clip(app.name || app.slug, 120),
    items,
    truncated: {
      issues: issuesTruncated || ghIssues.length > MAX_ISSUES,
      review: reviewRows.length > MAX_REVIEW,
      gov: govRows.length > MAX_GOV,
      sessions: sessionRows.length > MAX_SESSIONS,
      merged: mergedRows.length > MAX_MERGED || closedRows.length > MAX_MERGED,
    },
  };
  return { input };
}

// Canonical (key-sorted) JSON → sha256 hex. Pure.
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v === undefined ? null : v);
}
function fingerprint(input) {
  return crypto.createHash('sha256').update(canonical(input)).digest('hex');
}
// The row's input_hash is the KEY SET's digest: which cards the placements
// cover, not what they say. Votes and edits do not move it.
function fingerprintKeys(keys) {
  return fingerprint({ keys: [...keys].sort() });
}

// ── Stable ids ────────────────────────────────────────────────────────
//
// The model names themes; the service names their ids. A theme the model
// tagged with a previous id keeps it; anything else gets a slug of its
// name, made unique against the ids already in use. Ids are what the
// client keys a filter and an expanded state on, and what every placement
// points at, so they must not be the model's to invent freely.
// ONE slug function, shared with services/topic-attributes.js, because a
// theme id the model drafts and a theme name a member types must land on
// the same key — that identity is what lets a vote override a placement.
const slugify = topicAttrs.slugifyCategory;

// The model is ASKED to keep a pinned theme (see llm.js's discovery prompt),
// and this is where that stops being a request. Any previous theme carrying
// `pinned` that the draft did not return is appended, definition intact, so
// a theme the group voted for cannot be lost to a model that simply stopped
// mentioning it. Retirement of everything else happens in syncCategories.
function keepPinned(themes, previous) {
  const drafted = new Set(themes.map((t) => t.id));
  const kept = themes.slice();
  for (const p of (previous || [])) {
    if (!p || !p.pinned || drafted.has(p.id)) continue;
    kept.push({
      id: p.id, name: p.name, description: p.description || '',
      saying: null, icon: p.icon || '', anchors: [],
    });
  }
  return kept;
}

function assignIds(themes, previous) {
  const prevIds = new Set((previous || []).map((p) => p.id));
  const used = new Set();
  return themes.map((t) => {
    let id = t.id && prevIds.has(t.id) && !used.has(t.id) ? t.id : null;
    if (!id) {
      const base = slugify(t.name);
      id = base;
      let n = 2;
      while (used.has(id)) id = `${base}-${n++}`;
    }
    used.add(id);
    return {
      id, name: t.name, description: t.description, saying: t.saying,
      icon: t.icon || '',
      anchors: Array.isArray(t.anchors) ? t.anchors : [],
    };
  });
}

// ── Topics: the categories the group set (#4417) ──────────────────────
//
// A project's topics are categories dapp.json owns, each with a channel of
// its own. To the grouping they are FIXED DEFINITIONS: discovery is handed
// them and asked to return them as given and draft around them, and this is
// where that stops being a request, exactly as keepPinned is for a pinned
// category. Whatever the model answered, the standing list leads with every
// live topic, in dapp.json's order, under dapp.json's name, about and icon
// (the model's saying and anchors are kept, so a topic reads like the rest);
// and a RETIRED topic's key (archived, or merged into another) is in no
// list, because its cards are placed again or moved with the merge.

/** The live topics among `registry` (registryCategories), in their order. */
function liveTopicsOf(registry) {
  return (registry || [])
    .filter((r) => r && r.id && r.topic)
    .slice()
    .sort((a, b) => (Number(a.topic.order) || 0) - (Number(b.topic.order) || 0));
}

/** Pure. `themes` with the topics first and fixed, and no retired key. */
function fixTopics(themes, registry, retired = []) {
  const topics = liveTopicsOf(registry);
  const gone = new Set(retired || []);
  const topicIds = new Set(topics.map((t) => t.id));
  const drafted = new Map((themes || []).filter(Boolean).map((t) => [t.id, t]));
  const lead = topics.map((tp) => {
    const d = drafted.get(tp.id) || null;
    return {
      id: tp.id,
      name: tp.name,
      description: tp.description || (d && d.description) || '',
      saying: d ? d.saying || null : null,
      icon: tp.icon || (d && d.icon) || '',
      anchors: d && Array.isArray(d.anchors) ? d.anchors : [],
    };
  });
  const rest = (themes || []).filter((t) => t && t.id && !topicIds.has(t.id) && !gone.has(t.id));
  return [...lead, ...rest];
}

/** The order of ids, for "did fixing the topics change the standing list". */
function sameIds(a, b) {
  return a.length === b.length && a.every((t, i) => t.id === b[i].id);
}

// ── The no-model grouping ─────────────────────────────────────────────
//
// By the community-voted category, which is the grouping the board already
// carries. Order: biggest group first; the uncategorised remainder last.
// One glyph per category, fixed rather than hashed: on this grouping the
// category IS the theme, so the icon can mean the category and nothing else.
const CATEGORY_ICONS = {
  feature: '\u2728', bug: '\uD83D\uDC1B', improvement: '\uD83D\uDCC8',
  design: '\uD83C\uDFA8', docs: '\uD83D\uDCC4', chore: '\uD83E\uDDF9',
};
const CATEGORY_LABELS = {
  feature: 'Features', bug: 'Bugs', improvement: 'Improvements',
  design: 'Design', docs: 'Docs', chore: 'Chores',
};

function fallbackThemes(input, registry = []) {
  const groups = new Map();
  const rest = [];
  for (const it of (input && input.items) || []) {
    if (!it.category) { rest.push(it.key); continue; }
    if (!groups.has(it.category)) groups.set(it.category, []);
    groups.get(it.category).push(it.key);
  }
  // #4417: the project's topics lead, in their order and under their own
  // names, each drawn even before anything is filed under it: a topic is a
  // place to talk as well as a grouping.
  const topics = liveTopicsOf(registry);
  const topicOf = new Map(topics.map((t) => [t.id, t]));
  for (const t of topics) if (!groups.has(t.id)) groups.set(t.id, []);
  const themes = [...groups.entries()]
    .sort((a, b) => {
      const ta = topicOf.get(a[0]);
      const tb = topicOf.get(b[0]);
      if (ta || tb) {
        if (!ta) return 1;
        if (!tb) return -1;
        return (Number(ta.topic.order) || 0) - (Number(tb.topic.order) || 0);
      }
      return b[1].length - a[1].length || a[0].localeCompare(b[0]);
    })
    .map(([cat, keys]) => {
      const topic = topicOf.get(cat);
      const label = topic ? topic.name : (CATEGORY_LABELS[cat]
        || (cat.charAt(0).toUpperCase() + cat.slice(1)));
      return {
        id: `category-${slugify(cat)}`,
        name: label,
        description: topic && topic.description
          ? topic.description
          : `Everything the group has tagged as ${label.toLowerCase()}.`,
        saying: null,
        icon: topic ? topic.icon || '' : (CATEGORY_ICONS[cat] || ''),
        items: keys,
        ...(topic ? { topic: { key: topic.id, handle: topic.topic.handle } } : {}),
      };
    });
  if (rest.length) {
    themes.push({
      id: 'everything-else',
      name: 'Everything else',
      description: 'Items nobody has categorised yet.',
      saying: null,
      icon: '',
      items: rest,
    });
  }
  return themes;
}

// ── Staging's grouping ────────────────────────────────────────────────
//
// A staging preview has a copy of production's board and, usually, no
// model — so the category fallback would show a reviewer one flat group,
// which is exactly the Workshop's failure mode and nothing of its shape.
// Staging gets an OBVIOUSLY FAKE grouping instead: the real items dealt
// round-robin into a few "Staging demo" themes with placeholder sayings, so
// every part of the view (several themes, every lane, the roster, the
// counts) is exercised against real cards. Computed per request, never
// cached, and never in production: this is a demo of the surface, not a
// grouping anyone should read as meaning something.
const STAGING_THEME_NAMES = [
  'Staging demo: getting in',
  'Staging demo: the app on a phone',
  'Staging demo: voting and review',
  'Staging demo: look and feel',
];
// So a preview shows the icon slot filled, which is half of what the slot
// changes about the row of theme heads.
const STAGING_THEME_ICONS = ['\uD83D\uDD11', '\uD83D\uDCF1', '\uD83D\uDDF3\uFE0F', '\uD83C\uDFA8'];

function stagingDemoGrouping(input, registry = []) {
  const items = (input && input.items) || [];
  // #4417: the project's topics are real, so a preview leads with them (a
  // board with topics and nothing else to deal still shows them), and the
  // demo themes after them hold the rest of the deal.
  const topics = liveTopicsOf(registry).map((t) => ({
    id: t.id,
    name: t.name,
    description: t.description || '',
    saying: 'Staging demo: what people are asking for in this topic would be summarised here by the model.',
    icon: t.icon || '',
    items: [],
    topic: { key: t.id, handle: t.topic.handle },
  }));
  if (!items.length) return topics;
  const n = Math.min(STAGING_THEME_NAMES.length, Math.max(1, Math.ceil(items.length / 4)));
  const themes = [...topics, ...STAGING_THEME_NAMES.slice(0, n).map((name, i) => ({
    id: `staging-demo-${i + 1}`,
    name,
    description: 'A staging-only grouping of real board items, dealt out to show the Workshop\'s shape.',
    saying: 'Staging demo: what people are asking for in this category would be summarised here by the model.',
    icon: STAGING_THEME_ICONS[i] || '',
    items: [],
  }))];
  items.forEach((it, i) => { themes[i % themes.length].items.push(it.key); });
  return themes;
}

// ── The row ───────────────────────────────────────────────────────────

const ROW_COLUMNS = `app_id, input_hash, themes_json, placements_json, unplaced_json, source, model,
          generated_at, discovered_at, discovery_key_count, churn_added, churn_removed,
          last_error, last_failed_at, last_viewed_at, reconcile_started_at, reconcile_due_at,
          reconcile_started_at > NOW() - '${LEASE_INTERVAL}'::interval AS reconciling,
          digest_text, digest_json, digest_at, digest_error,
          discovery_version, placement_version, digest_version`;

// A version column as the row holds it; absent (a fixture from before the
// columns) is the schema's default. Not `|| 1`: 0 is a version too, and one
// a bump test reaches for.
function versionOf(v) {
  return v == null ? 1 : Number(v);
}

function shapeRow(r) {
  if (!r) return null;
  const placements = r.placements_json && typeof r.placements_json === 'object' && !Array.isArray(r.placements_json)
    ? r.placements_json : {};
  return {
    inputHash: r.input_hash,
    themes: Array.isArray(r.themes_json) ? r.themes_json : [],
    placements,
    unplaced: Array.isArray(r.unplaced_json) ? r.unplaced_json.map(String) : [],
    source: r.source || 'ai',
    model: r.model || null,
    generatedAt: r.generated_at || null,
    discoveredAt: r.discovered_at || null,
    discoveryKeyCount: Number(r.discovery_key_count) || 0,
    churnAdded: Number(r.churn_added) || 0,
    churnRemoved: Number(r.churn_removed) || 0,
    lastError: r.last_error || null,
    lastFailedAt: r.last_failed_at || null,
    lastViewedAt: r.last_viewed_at || null,
    reconcileStartedAt: r.reconcile_started_at || null,
    // A pass owed (reconcile_due_at) or one holding the lease now: what the
    // page reads as pending, from any process.
    reconcileDueAt: r.reconcile_due_at || null,
    reconciling: !!r.reconciling,
    digest: r.digest_text || null,
    // The three windowed lines the lander draws as cards. `digest_text`
    // beside it is the same answer flattened to prose, kept so a row stays
    // readable to anything that only knows the paragraph — including this
    // file's own staleness check, which asks whether ANY text was written.
    digestCards: r.digest_json && typeof r.digest_json === 'object' && !Array.isArray(r.digest_json)
      ? r.digest_json : null,
    digestAt: r.digest_at || null,
    digestError: r.digest_error || null,
    // The prompt version each stage last ran with (llm.WORKSHOP_*_VERSION).
    // 1 for a row written before the columns existed: the schema's default.
    discoveryVersion: versionOf(r.discovery_version),
    placementVersion: versionOf(r.placement_version),
    digestVersion: versionOf(r.digest_version),
  };
}

async function getRow(pool, appId) {
  const { rows } = await pool.query(
    `SELECT ${ROW_COLUMNS} FROM app_workshop_themes WHERE app_id = $1`,
    [appId]
  );
  return shapeRow(rows[0]);
}
// For tests and the route: the cached row without the working columns.
async function getCached(pool, appId) {
  return getRow(pool, appId);
}

// The row exists before the first model call, so a failure has somewhere
// to be recorded and the sweep sees the app from its first view.
async function ensureRow(pool, appId) {
  await pool.query(
    `INSERT INTO app_workshop_themes (app_id, input_hash, last_viewed_at)
     VALUES ($1, '', NOW())
     ON CONFLICT (app_id) DO NOTHING`,
    [appId]
  );
}

// One reconcile per app at a time ACROSS processes: a board change or a
// page view reaches whichever process served it, and the sweep runs
// wherever the workflow does. The lease lapses on its own so a crashed
// holder cannot wedge the app. Its stamp (to the microsecond, as text) is
// the reconcile's token: what it writes back is conditional on still
// holding it, so one that stalled past the lease writes nothing over the
// reconcile that took the app after it.
async function claimLease(pool, appId) {
  const { rows } = await pool.query(
    `UPDATE app_workshop_themes SET reconcile_started_at = clock_timestamp()
      WHERE app_id = $1
        AND (reconcile_started_at IS NULL OR reconcile_started_at < NOW() - $2::interval)
      RETURNING reconcile_started_at::text AS stamp`,
    [appId, LEASE_INTERVAL]
  );
  return rows[0] ? rows[0].stamp : null;
}

async function releaseLease(pool, appId, stamp) {
  await pool.query(
    'UPDATE app_workshop_themes SET reconcile_started_at = NULL WHERE app_id = $1 AND reconcile_started_at = $2::timestamptz',
    [appId, stamp]
  );
}

async function stillLeased(pool, appId, stamp) {
  const { rows } = await pool.query(
    'SELECT 1 FROM app_workshop_themes WHERE app_id = $1 AND reconcile_started_at = $2::timestamptz', [appId, stamp]);
  return rows.length > 0;
}

async function writeRow(pool, appId, next, stamp) {
  const { rows } = await pool.query(
    `UPDATE app_workshop_themes
        SET input_hash = $2, themes_json = $3::jsonb, placements_json = $4::jsonb,
            unplaced_json = $5::jsonb, source = 'ai', model = $6, generated_at = NOW(),
            discovered_at = CASE WHEN $7::boolean THEN NOW() ELSE discovered_at END,
            discovery_key_count = CASE WHEN $7::boolean THEN $8::integer ELSE discovery_key_count END,
            churn_added = $9, churn_removed = $10,
            last_error = $11, last_failed_at = CASE WHEN $11::text IS NULL THEN NULL ELSE NOW() END,
            -- A digest is written only when this pass produced one. A pass
            -- that did not (no model, the call failed, nothing changed) keeps
            -- the last one rather than blanking the paragraph: a stale
            -- sentence beside fresh themes is worth more than no sentence.
            --
            -- The CLOCK, though, moves on any pass that TRIED. Staleness is
            -- what schedules the next attempt, so stamping only successes
            -- would put a failing model back on the wire at every single
            -- view, forever. Tried and got nothing is still tried.
            digest_text = COALESCE($12::text, digest_text),
            -- Written together with the text and by the same rule: a pass
            -- that produced nothing leaves both standing rather than
            -- blanking the cards. $19 rather than a slot in the middle
            -- because tests/workshop-prompt-versions.test.js pins the
            -- version columns to their placeholder numbers.
            digest_json = COALESCE($19::jsonb, digest_json),
            digest_at = CASE WHEN $13::boolean THEN NOW() ELSE digest_at END,
            -- The error travels with the clock: a pass that tried records
            -- why it got nothing (or NULL, on success); one that did not try
            -- leaves the last verdict standing. It is what the footnote
            -- shows and what picks the retry window.
            digest_error = CASE WHEN $13::boolean THEN $14::text ELSE digest_error END,
            -- The prompt version each stage ran with, stamped on the ATTEMPT
            -- like the digest clock: a discovery that ran, a pass that placed
            -- EVERY card (a re-draft or a re-place, never an incremental
            -- batch), a digest that was tried. A bump against a failing model
            -- then waits its backoff rather than retrying on every view.
            discovery_version = CASE WHEN $7::boolean THEN $15::integer ELSE discovery_version END,
            placement_version = CASE WHEN $16::boolean THEN $17::integer ELSE placement_version END,
            digest_version = CASE WHEN $13::boolean THEN $18::integer ELSE digest_version END,
            reconcile_started_at = NULL
      WHERE app_id = $1 AND reconcile_started_at = $20::timestamptz
      RETURNING ${ROW_COLUMNS}`,
    [
      appId, next.inputHash, JSON.stringify(next.themes), JSON.stringify(next.placements),
      JSON.stringify(next.unplaced), next.model || null, !!next.discovered, next.discoveryKeyCount,
      next.churnAdded, next.churnRemoved, next.lastError || null, next.digest || null,
      !!next.digestTried, next.digestError || null,
      llm.WORKSHOP_DISCOVERY_VERSION, !!next.placedAll, llm.WORKSHOP_PLACEMENT_VERSION, llm.WORKSHOP_DIGEST_VERSION,
      next.digestCards ? JSON.stringify(next.digestCards) : null, stamp,
    ]
  );
  return rows[0] ? shapeRow(rows[0]) : null;
}

async function recordFailure(pool, appId, message, stamp) {
  await pool.query(
    `UPDATE app_workshop_themes
        SET last_error = $2, last_failed_at = NOW(), reconcile_started_at = NULL
      WHERE app_id = $1 AND reconcile_started_at = $3::timestamptz`,
    [appId, String(message || 'failed').slice(0, 200), stamp]
  );
}

// Stamped by GET, at most every few minutes per app: the sweep reads it to
// decide which apps are still worth re-checking.
async function touchViewed(pool, appId) {
  await pool.query(
    `UPDATE app_workshop_themes SET last_viewed_at = NOW()
      WHERE app_id = $1 AND (last_viewed_at IS NULL OR last_viewed_at < NOW() - $2::interval)`,
    [appId, '5 minutes']
  );
}

function backingOff(row) {
  if (!row || !row.lastFailedAt) return false;
  const t = Date.parse(row.lastFailedAt);
  return Number.isFinite(t) && (Date.now() - t) < FAILURE_BACKOFF_MS;
}

// ── 2. The diff, and what it says about the definitions ──────────────

// Pure. A stage's recorded prompt version against the one in the code
// (llm.WORKSHOP_*_VERSION). Behind in either direction: after a rollback the
// row should match the code that is running, not the code that was. Unknown
// (a caller that passed none) is not behind, so the pure predicates keep
// answering from the fields they are about.
function versionBehind(ran, current) {
  return ran != null && Number(ran) !== Number(current);
}

// Pure. Why a discovery is due, or null: 'first' with no definitions yet,
// 'version' when they were drafted under an older prompt, 'drift' when churn
// since the last discovery is a tenth of the board it was drafted from,
// 'age' when the definitions are a day old and anything has changed since.
// Churn is cards added, cards removed and cards the placer could not fit —
// never a vote, a comment or an edit.
function needsDiscovery({ hasThemes, discoveredAt, discoveryKeyCount, churnAdded, churnRemoved, unplacedCount, discoveryVersion, now }) {
  if (!hasThemes) return 'first';
  if (versionBehind(discoveryVersion, llm.WORKSHOP_DISCOVERY_VERSION)) return 'version';
  const churn = (churnAdded || 0) + (churnRemoved || 0) + (unplacedCount || 0);
  const base = Math.max(Number(discoveryKeyCount) || 0, 1);
  if (churn / base >= DRIFT_RATIO) return 'drift';
  const at = Date.parse(discoveredAt || '');
  const age = (now || Date.now()) - at;
  if ((!Number.isFinite(at) || age >= DISCOVERY_MAX_AGE_MS) && churn > 0) return 'age';
  return null;
}

// The row's placements against the snapshot: what is placed, what the
// placer declined, what neither knows yet. A placement pointing at a theme
// that no longer exists is pending, not placed.
function diffRow(row, keys) {
  const themeIds = new Set(row.themes.map((t) => t.id));
  const keySet = new Set(keys);
  const placements = {};
  let removed = 0;
  for (const [k, id] of Object.entries(row.placements)) {
    if (!keySet.has(k)) { removed += 1; continue; }
    if (themeIds.has(id)) placements[k] = id;
  }
  const unplaced = new Set(row.unplaced.filter((k) => keySet.has(k)));
  const added = keys.filter((k) => !(k in placements) && !unplaced.has(k));
  return { placements, unplaced, added, removed };
}

// The themes as the client reads them: definitions with `items` filled from
// the placements, in snapshot order. A row written before placements
// existed carries `items` on the definitions themselves; those serve until
// the first reconcile replaces them.
//
// `votes` (key -> theme key, from loadThemeVotes) is the GROUP'S answer and
// it WINS: the model's placement is a seed, and a card somebody has voted
// into a theme sits there whatever the placer said. That overlay is applied
// at read time rather than written back into placements_json on purpose —
// a re-draft must not be able to quietly overwrite a vote, and a vote must
// not register as churn and trigger one.
//
// `registry` are the app's live vocabulary rows. Any of them the current
// draft does not contain — a theme a member minted by typing it, or one
// pinned before the latest draft — is appended, so a card can never be
// voted into a theme the view then fails to draw.
function themesWithItems(row, keys, placements, votes = {}, registry = []) {
  const defs = row.themes.slice();
  const known = new Set(defs.map((t) => t.id));
  for (const r of (registry || [])) {
    if (!r || !r.id || known.has(r.id)) continue;
    known.add(r.id);
    defs.push({ id: r.id, name: r.name, description: r.description || '', saying: null, icon: r.icon || '' });
  }

  const byTheme = new Map(defs.map((t) => [t.id, []]));
  const hasPlacements = Object.keys(row.placements).length > 0;
  const hasVotes = votes && Object.keys(votes).length > 0;
  if (hasPlacements || hasVotes) {
    // A row written before placements existed carries `items` on the
    // definitions. That is still the grouping for every card NOBODY has
    // voted on, so it has to be consulted here rather than only in the
    // branch below — otherwise the first vote cast on such a board would
    // drop every other card off it.
    const legacy = new Map();
    if (!hasPlacements) {
      for (const t of defs) {
        for (const k of (Array.isArray(t.items) ? t.items : [])) {
          if (!legacy.has(k)) legacy.set(k, t.id);
        }
      }
    }
    for (const k of keys) {
      // The vote first, then the placement it overrides. A vote naming a
      // theme no longer in the vocabulary falls through to the placement
      // rather than dropping the card off the board.
      const voted = votes[k];
      const id = (voted && byTheme.has(voted))
        ? voted
        : (hasPlacements ? placements[k] : legacy.get(k));
      if (id && byTheme.has(id)) byTheme.get(id).push(k);
    }
  } else {
    const keySet = new Set(keys);
    for (const t of defs) {
      for (const k of (Array.isArray(t.items) ? t.items : [])) {
        if (keySet.has(k)) byTheme.get(t.id).push(k);
      }
    }
  }
  // #4417: a topic says so, with its channel's handle, which is what the
  // client splits By category on and what "Discuss in #name" opens.
  const topicOf = new Map((registry || []).filter((r) => r && r.topic).map((r) => [r.id, r.topic]));
  return defs.map((t) => ({
    id: t.id, name: t.name, description: t.description || '', saying: t.saying || null,
    // '' when the model gave none, or on a row written before icons existed —
    // the client draws the theme's initial rather than a stand-in glyph.
    icon: t.icon || '',
    items: byTheme.get(t.id),
    ...(topicOf.has(t.id) ? { topic: { key: t.id, handle: topicOf.get(t.id).handle } } : {}),
  }));
}

// ── The registry: minting, retiring and the member overlay ────────────
//
// app_category_registry is the app's live vocabulary and the bridge
// between the model's grouping and the group's votes. `themes_json` on
// app_workshop_themes remains the DRAFT the placer works against; the
// registry is what the picker offers and what a vote can name.

// A board key addresses a topic_attribute_votes row. `issue:N` is the
// GitHub issue number; `session:N` and `gov:N` are both ('proposal', N) —
// the same collision the Dev board's own card-order overlay carries, since
// a promoted proposal is keyed by chat_sessions.id and a governance one by
// issues.id. Nothing here invents a new addressing scheme: on the rare
// clash the session card wins, which is how the rest of the platform reads
// a proposal ref.
function targetOfKey(key) {
  const [kind, raw] = String(key || '').split(':');
  const ref = parseInt(raw, 10);
  if (!Number.isInteger(ref) || ref <= 0) return null;
  if (kind === 'issue') return { targetType: 'issue', ref };
  if (kind === 'session' || kind === 'gov') return { targetType: 'proposal', ref };
  return null;
}

// The group's CATEGORY votes for the cards on the board, as key -> category
// key. This is the one grouping now: the model's placement is a seed and
// whatever the group voted wins over it.
// Ranking is topic-attributes' own (count desc, earliest suggestion, then
// alphabetical), reused rather than re-implemented so a theme chip and a
// Workshop row can never disagree about who won.
async function loadThemeVotes(pool, appId, keys) {
  const byType = { issue: new Map(), proposal: new Map() };
  for (const k of keys) {
    const t = targetOfKey(k);
    if (!t) continue;
    // First key wins the ref, so `session:` beats `gov:` as documented.
    if (!byType[t.targetType].has(t.ref)) byType[t.targetType].set(t.ref, k);
  }
  const out = {};
  for (const targetType of ['issue', 'proposal']) {
    const refs = [...byType[targetType].keys()];
    if (!refs.length) continue;
    const summaries = await topicAttrs.summarizeForTargets(pool, appId, targetType, refs, null);
    for (const [ref, summary] of summaries) {
      const top = summary && summary.category && summary.category.top;
      if (!top) continue;
      const key = byType[targetType].get(ref);
      if (key) out[key] = top;
    }
  }
  return out;
}

// The app's live vocabulary, in the shape discovery reads as
// `previousCategories` — ids, names and, crucially, `pinned`.
//
// The six BUILT-INS are deliberately not here. They are offered to members
// and given to the prompt as context (builtInCategories below), but they are
// not rows, nothing can retire them, and `keepPinned` must not force all six
// into every draft — that would make the model sort cards by kind of work as
// well as by part of the product, which is the junk-drawer the discovery
// prompt's one-axis rule exists to prevent.
async function registryCategories(pool, appId) {
  const rows = await topicAttrs.listCategories(pool, appId);
  return rows
    .filter((r) => r.custom)
    .map((r) => ({
      id: r.value, name: r.label, description: r.description || '',
      icon: r.icon || '', pinned: !!r.pinned, origin: r.origin || 'ai',
      ...(r.topic ? { topic: { handle: r.topic.handle, order: r.topic.order ?? null } } : {}),
    }));
}

// The built-in six, as context for the draft: the model is told they exist
// and that members vote for them, so it neither redraws them nor treats the
// board as if they were missing.
function builtInCategories() {
  return topicAttrs.CATEGORY_VALUES.map((v) => ({ id: v, name: v }));
}

// Publish a draft into the registry: mint or revive everything it drew,
// then retire every live, UNPINNED theme it did not. This is the whole
// generational contract, and the reason the 24-slot cap survives a model
// that re-drafts daily — the discards free their slots in the same pass
// that mints their replacements.
//
// Best-effort by design: a registry write that fails must not lose a draft
// the model was paid for, so the caller logs and carries on with the
// themes in hand.
async function syncCategories(pool, appId, themes) {
  const keep = [];
  for (const t of themes) {
    if (!t || !t.id) continue;
    keep.push(t.id);
    try {
      await topicAttrs.ensureCategory(
        pool, appId,
        { slug: t.id, label: t.name || t.id, description: t.description || '', icon: t.icon || '' },
        null, { pin: false }
      );
    } catch (err) {
      // CATEGORY_CAP_ERROR here means the group has pinned every slot. The
      // draft still stands for placement; it simply cannot also be offered
      // in the picker until a pinned category is freed.
      log.warn('workshop-themes', 'category registry write skipped', { appId, category: t.id, message: err.message });
    }
  }
  const retired = await topicAttrs.retireCategoriesExcept(pool, appId, keep);
  if (retired.length) {
    log.info('workshop-themes', 'categories retired', { appId, count: retired.length, categories: retired });
  }
  return { kept: keep, retired };
}

// ── 3 + 4. The model calls ────────────────────────────────────────────

// Debited to the platform's own account: nobody clicked "generate".
async function recordSpend(pool, app, usage, model) {
  if (!usage) return;
  try {
    const { ensurePlatformUser } = require('./fleet-maintenance');
    const platformUserId = await ensurePlatformUser(pool);
    await limits.recordSpend(pool, platformUserId, llm.estimateCostCents(usage, model));
  } catch (err) {
    log.warn('workshop-themes', 'spend record failed', { app: app.slug, message: err.message });
  }
}

// What the placer reads about a card: enough to match it against a
// definition, none of the numbers.
function placementCard(it) {
  return {
    key: it.key,
    kind: it.kind,
    title: it.title,
    excerpt: it.excerpt || undefined,
    by: it.by || undefined,
    linked: it.linked && it.linked.length ? it.linked : undefined,
  };
}

function chunk(arr, n) {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

async function discover({ pool, app, input, previous, retired = [] }) {
  const keys = input.items.map((i) => i.key);
  const topics = liveTopicsOf(previous);
  const result = await llm.generateWorkshopThemeDefinitions({
    inputJson: JSON.stringify({
      ...input,
      previousCategories: previous.filter((p) => !p.topic),
      // The six the platform ships. Named so the draft works AROUND them
      // instead of redrawing "bug" as a category of its own.
      builtInCategories: builtInCategories(),
      // #4417: the project's topics, fixed: returned as given, drafted
      // around (fixTopics holds the draft to it).
      ...(topics.length ? {
        topics: topics.map((t) => ({ id: t.id, name: t.name, description: t.description || '' })),
      } : {}),
    }),
    appName: app.name || app.slug,
    itemKeys: keys,
    telemetryContext: { pool, appId: app.id },
  });
  await recordSpend(pool, app, result.usage, result.model);
  // assignIds keeps a reused id stable; keepPinned then re-adds any theme
  // the GROUP pinned that the model dropped. Order matters — a pinned theme
  // re-added here already carries its final id and must not be re-slugged.
  // And then the topics lead, fixed, and no retired topic survives.
  const themes = fixTopics(keepPinned(assignIds(result.themes, previous), previous), previous, retired);
  return { themes, model: result.model };
}

// The status paragraph. Written from the SAME snapshot and the same themes
// this pass just settled on, so the sentence and the grouping beside it can
// never describe different boards. Failure is not the reconcile's failure:
// the paragraph is one line on a lander and the themes are the product, so a
// digest that throws is logged, the previous one is kept, and the pass
// carries on. Only ever attempted on a pass that re-drafted the themes —
// between drafts nothing about the board's shape has moved enough to say
// anything new, and it would be a Sonnet call per placement batch.
/**
 * How long a digest stands before it is written again.
 *
 * Round three tied the digest to discovery alone, which sounded frugal and
 * was in fact a bug with no symptom in the tests: an app whose themes are
 * settled never re-drafts, so the paragraph was never written AT ALL and
 * every reader saw the client's derived fallback instead. It was invisible
 * because the fallback is a complete sentence — nothing looked broken, it
 * just was not the feature.
 *
 * A day is the cadence the paragraph itself talks in ("this week", "right
 * now"), and it bounds the cost at one call per app per day.
 */
const DIGEST_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/**
 * How long after a FAILED attempt the next one waits. A day was the rule for
 * every attempt, which meant a paragraph that hit the output limit at 4pm
 * stayed missing until 4pm tomorrow, with nothing on the page saying why.
 * An hour is long enough that a model outage does not become a retry storm
 * and short enough that a transient failure costs one refresh, not a day.
 */
const DIGEST_RETRY_MS = 60 * 60 * 1000;

/**
 * `digestAt` is when the digest was last ATTEMPTED, not when text last
 * landed — see writeRow. That is what stops a model that is failing from
 * being retried on every view: a pass that tried and got nothing still
 * stamps the clock and keeps the previous text. `digestError` says whether
 * that last attempt failed, and picks the window: an hour after a failure,
 * a day after a success. Never attempted at all is due now.
 *
 * A row with NO text and NO error is never a success, whatever its clock
 * says. The day's window is earned by a paragraph the page can show; the
 * hour by a failure that was recorded. Neither is there, so it is due now.
 * This is the state a row is left in by the code that ran before
 * `digest_error` existed: it stamped the clock on every attempt and could
 * not record that the attempt got nothing, so a fresh clock, no text and no
 * error read as "written an hour ago" and the page kept its worked-out
 * sentence for a day.
 *
 * `digestDue` answers WHY the paragraph is due ('version', 'never', 'retry',
 * 'age') or null; `digestStale` is the same as a yes or no.
 */
function digestDue(row, now = Date.now()) {
  if (!row) return 'never';
  // Written under another prompt: due whatever the clocks say. The version
  // is stamped on the attempt (writeRow), so a failing model is asked once
  // and then waits its hour like any other failure.
  if (versionBehind(row.digestVersion, llm.WORKSHOP_DIGEST_VERSION)) return 'version';
  const at = Date.parse(row.digestAt || '');
  if (!Number.isFinite(at)) return 'never';
  if (!row.digest && !row.digestError) return 'never';
  if (row.digestError) return now - at >= DIGEST_RETRY_MS ? 'retry' : null;
  // #3293: a digest written before this Monday names the wrong weeks. Its
  // "last week" is now the week before, which the derived history behind it
  // (fetchDigestHistory) also draws, so the walk would show that week twice
  // until the day's window ran out. Crossing the week boundary ages it too.
  if (weekStart(at) < weekStart(now)) return 'age';
  return now - at >= DIGEST_MAX_AGE_MS ? 'age' : null;
}
function digestStale(row, now = Date.now()) {
  return digestDue(row, now) !== null;
}

// ── The two calendar weeks the cards are drawn for ────────────────────
//
// Monday-anchored, in UTC. The digest is cached PER APP and read by
// everyone, so a viewer's own timezone cannot decide where the week starts
// without the cached line disagreeing with half the people who read it.
//
// These windows are fetched SEPARATELY from the board snapshot, and that
// separation is the point. The snapshot caps merged rows at MAX_MERGED over
// MERGED_WINDOW_DAYS, which is right for the themes — they want a bounded
// sample of what the app is about. It is wrong for a week: on a board
// merging ~180 changes a week the hundred most recent cover about three
// days, so the old `landedThisWeek` filtered an already-truncated list and
// handed the model a partial week labelled as a whole one. The model then
// did what anyone would with a biased sample and generalised from its top:
// "mostly reshaped the Workshop and Dev board", written about a week whose
// largest single block was Kubernetes work it had never been shown.
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
// A week's list is capped too — an unbounded one could blow the prompt on a
// fleet-scale app — but an order of magnitude above the busiest week this
// platform has had, and the cap is DISCLOSED per window rather than being a
// silent slice. Truncation the model is told about is a hedge it can write;
// truncation it is not told about is the bug above.
const DIGEST_WEEK_MAX = 400;

/** Midnight UTC on the Monday of the week containing `ms`. */
function weekStart(ms) {
  const d = new Date(ms);
  const dow = (d.getUTCDay() + 6) % 7; // Monday 0 … Sunday 6
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - dow * 86400000;
}

/**
 * The two windows: `last` is the completed Monday–Sunday just gone, `this`
 * is Monday up to now and is therefore PARTIAL by construction — which the
 * prompt is told, so a Tuesday's two-day list does not read as a drought.
 */
function weekWindows(now = Date.now()) {
  const thisStart = weekStart(now);
  return {
    lastStart: thisStart - WEEK_MS,
    lastEnd: thisStart,
    thisStart,
    thisEnd: now,
  };
}

const iso = (ms) => new Date(ms).toISOString();
const label = (ms) => iso(ms).slice(0, 10);

/**
 * Everything that LANDED in `[fromMs, toMs)` — merged proposals and the
 * issues an applied close-issue proposal closed, the same two sources the
 * board snapshot folds into its "merged" state. Complete unless it says
 * otherwise.
 */
async function fetchDigestWeek(pool, appId, fromMs, toMs) {
  const args = [appId, iso(fromMs), iso(toMs), DIGEST_WEEK_MAX + 1];
  const { rows: merged } = await pool.query(
    `SELECT cs.pr_number, cs.pr_title, cs.pr_summary_md, u.username, cs.merged_at, cs.created_at
       FROM chat_sessions cs
       LEFT JOIN users u ON u.id = cs.user_id
      WHERE cs.app_id = $1 AND cs.status = 'merged'
        AND COALESCE(cs.merged_at, cs.created_at) >= $2::timestamptz
        AND COALESCE(cs.merged_at, cs.created_at) <  $3::timestamptz
      ORDER BY COALESCE(cs.merged_at, cs.created_at) DESC
      LIMIT $4`,
    args
  );
  const { rows: closed } = await pool.query(
    `SELECT i.title, i.payload, i.github_issue_number, u.username AS created_by_username, i.created_at
       FROM issues i
       LEFT JOIN users u ON u.id = i.created_by
      WHERE i.app_id = $1 AND i.kind = 'close_issue' AND i.status = 'closed'
        AND i.payload ? 'appliedAt'
        AND i.created_at >= $2::timestamptz
        AND i.created_at <  $3::timestamptz
      ORDER BY i.created_at DESC
      LIMIT $4`,
    args
  );
  const truncated = merged.length > DIGEST_WEEK_MAX || closed.length > DIGEST_WEEK_MAX;
  const items = [
    ...merged.slice(0, DIGEST_WEEK_MAX).map((r) => ({
      kind: 'merged',
      pr: r.pr_number,
      title: clip(r.pr_title, TITLE_MAX),
      // The plain-language summary voters read. It is what the line has to
      // be written from: a title on this board reads like a headline and
      // says nothing about what a person using the app will notice.
      excerpt: excerpt(r.pr_summary_md),
      by: r.username || null,
      at: day(r.merged_at || r.created_at),
    })),
    ...closed.slice(0, DIGEST_WEEK_MAX).map((r) => {
      const p = r.payload || {};
      return {
        kind: 'closed-issue',
        title: clip(p.issueTitle || r.title, TITLE_MAX),
        by: r.created_by_username || null,
        at: day(p.appliedAt || r.created_at),
      };
    }),
  ];
  return { items, truncated };
}

// ── #3293: the weeks before those two, back to the project's start ────
//
// The walk under the Workshop's lead paragraph ended at LAST WEEK, and not
// by design: the model is asked for two windowed lines, the client was built
// to walk further (`older`, `firstWeek`) and nothing ever sent it more. So
// the third press of "Show past week" had nothing behind it, whatever the
// project's age.
//
// The older weeks are DERIVED, not drafted. One model call per week per app
// per day, for windows nothing will ever change again, is a cost the walk
// cannot justify — and the rows fetchDigestWeek reads already say what
// landed: the count, and the titles of the newest few. One grouped query
// over the whole history answers every week at once, bounded by the
// project's age (a year is ~52 groups) and by DIGEST_HISTORY_TITLES rows
// per group, so a busy week costs the payload no more than a quiet one. A
// week that held nothing has no group and so no card, which is the rule the
// model's own empty strings follow.
const DIGEST_HISTORY_TITLES = 3;

const toMs = (v) => (v instanceof Date ? v.getTime() : Date.parse(v || ''));

/**
 * One derived line: the newest titles, then how many more. The count itself
 * rides the card's own figure above the line (`closed`), so the line only
 * owes the reader what the figure cannot say: what the changes WERE.
 */
function historyLine(titles, closed) {
  if (!titles.length) return closed === 1 ? 'One change landed.' : `${closed} changes landed.`;
  const list = titles.join('; ');
  const more = closed - titles.length;
  if (more > 0) return `${list}; and ${more} more.`;
  return /[.!?]$/.test(list) ? list : `${list}.`;
}

/**
 * Every week that landed anything BEFORE last week, newest first, and
 * `firstWeek`: the Monday of the week the project began, which is where the
 * walk stops and says so.
 *
 * Same rows and same timestamp as fetchDigestWeek and the tiles' shipped
 * count (routes/votes.js, #1922): a PR's merged_at falling back to
 * created_at, and an applied close-issue proposal's created_at. Weeks are
 * date_trunc('week') in UTC, which is `weekStart` above.
 *
 * `firstWeek` is the project's creation week, or the oldest week anything
 * landed in when that is earlier (an import, a skewed clock). It is sent
 * only beside a COMPLETE `older` (this query has no horizon), which is what
 * lets the client say "this is where the project started" rather than the
 * weaker "that is as far back as the summary goes".
 */
async function fetchDigestHistory(pool, appId, { now = Date.now(), createdAt = null } = {}) {
  const before = weekStart(now) - WEEK_MS;
  const { rows } = await pool.query(
    `WITH landed AS (
       SELECT COALESCE(cs.merged_at, cs.created_at) AS t, cs.pr_title AS title, cs.pr_number AS pr
         FROM chat_sessions cs
        WHERE cs.app_id = $1 AND cs.status = 'merged'
          AND COALESCE(cs.merged_at, cs.created_at) < $2::timestamptz
       UNION ALL
       -- 15 Dec 2026: a vote to close a request is named from its data, in
       -- English, whatever words its stored title was filed in.
       SELECT i.created_at AS t, ${voteTitles.VOTE_TITLE_TEXT_SQL} AS title, NULL::int AS pr
         FROM issues i
        WHERE i.app_id = $1 AND i.kind = 'close_issue' AND i.status = 'closed'
          AND i.payload ? 'appliedAt'
          AND i.created_at < $2::timestamptz
     ), ranked AS (
       SELECT date_trunc('week', t AT TIME ZONE 'UTC') AS wk, title, pr,
              COUNT(*) OVER (PARTITION BY date_trunc('week', t AT TIME ZONE 'UTC'))::int AS n,
              row_number() OVER (PARTITION BY date_trunc('week', t AT TIME ZONE 'UTC') ORDER BY t DESC) AS rn
         FROM landed
     )
     SELECT wk AT TIME ZONE 'UTC' AS week_start, n, title, pr
       FROM ranked
      WHERE rn <= $3
      ORDER BY wk DESC, rn`,
    [appId, iso(before), DIGEST_HISTORY_TITLES]
  );
  const weeks = new Map();
  for (const r of rows) {
    const t = toMs(r.week_start);
    if (!Number.isFinite(t)) continue;
    const start = weekStart(t);
    let w = weeks.get(start);
    if (!w) weeks.set(start, (w = { start, closed: Math.max(0, Number(r.n) || 0), titles: [] }));
    const title = clip(r.title, TITLE_MAX) || (r.pr != null ? `PR #${r.pr}` : '');
    if (title) w.titles.push(title);
  }
  const older = [...weeks.values()]
    .filter((w) => w.closed > 0)
    .sort((a, b) => b.start - a.start)
    .map((w) => ({ start: iso(w.start), closed: w.closed, line: historyLine(w.titles, w.closed) }));
  const starts = [];
  const created = toMs(createdAt);
  if (Number.isFinite(created)) starts.push(weekStart(created));
  if (older.length) starts.push(Date.parse(older[older.length - 1].start));
  return { older, firstWeek: starts.length ? iso(Math.min(...starts)) : null };
}

/**
 * The three lines as one paragraph, for `digest_text`.
 *
 * Not a second rendering of the feature — the lander reads the fields. It
 * keeps the text column meaningful for a reader that predates the cards, and
 * it is what `digestDue` asks about when it decides whether ANY text has ever
 * been written for this app (a row with no text and no error is due now).
 * Joining in window order is the only sensible flattening: it is the order
 * the cards are drawn in.
 */
function flattenDigest(cards) {
  if (!cards) return null;
  const text = [cards.lastWeek, cards.thisWeek, cards.open].filter(Boolean).join(' ').trim();
  return text || null;
}

async function makeDigest({ pool, app, input, themes, now = Date.now() }) {
  try {
    const w = weekWindows(now);
    const [last, cur] = await Promise.all([
      fetchDigestWeek(pool, app.id, w.lastStart, w.lastEnd),
      fetchDigestWeek(pool, app.id, w.thisStart, w.thisEnd),
    ]);
    const out = await llm.generateWorkshopDigest({
      inputJson: JSON.stringify(input),
      lastWeekJson: JSON.stringify(last.items),
      thisWeekJson: JSON.stringify(cur.items),
      themesJson: JSON.stringify(themes.map((t) => ({ id: t.id, name: t.name, description: t.description }))),
      appName: app.name || app.slug,
      windows: {
        lastWeekLabel: `${label(w.lastStart)} to ${label(w.lastEnd - 1)}`,
        thisWeekLabel: `${label(w.thisStart)} to today`,
        lastWeekTruncated: last.truncated,
        thisWeekTruncated: cur.truncated,
      },
      telemetryContext: { pool, appId: app.id },
    });
    await recordSpend(pool, app, out.usage, out.model);
    // An answer with nothing usable in it is a failure with a name, not a
    // success with no text: it must retry on the failure clock and show up
    // in the footnote, or it is the silent day-long gap this replaces.
    if (!out.digest) return { digest: null, error: 'the model returned nothing usable' };
    return { digest: out.digest, error: null };
  } catch (err) {
    const message = String((err && err.message) || err).slice(0, 160);
    log.warn('workshop-themes', 'digest failed', { app: app.slug, message });
    return { digest: null, error: message };
  }
}

// Place `keys` into `themes`, a batch at a time. A batch the model answers
// incompletely is asked again for what it skipped; a batch that fails
// outright is left for the next reconcile (`failed`) and the error is the
// row's to report. Sequential on purpose: the theme prefix is cached after
// the first call, and the platform account's rate budget is shared.
async function placeAll({ pool, app, themes, input, keys, topicIds = null }) {
  const byKey = new Map(input.items.map((i) => [i.key, i]));
  const themeIds = themes.map((t) => t.id);
  // #4417: the topics lead the list already (fixTopics), marked, and the
  // prompt sends a card that fits one as well as another category to it.
  const themesJson = JSON.stringify(themes.map((t) => ({
    id: t.id, name: t.name, description: t.description, anchors: t.anchors || [],
    ...(topicIds && topicIds.has(t.id) ? { topic: true } : {}),
  })));
  const placed = {};
  const none = [];
  const failed = [];
  let error = null;
  let model = null;
  const call = async (batch) => {
    const res = await llm.placeWorkshopItems({
      themesJson,
      itemsJson: JSON.stringify(batch.map((k) => placementCard(byKey.get(k)))),
      appName: app.name || app.slug,
      itemKeys: batch,
      themeIds,
      telemetryContext: { pool, appId: app.id },
    });
    await recordSpend(pool, app, res.usage, res.model);
    model = res.model;
    return res;
  };
  for (const batch of chunk(keys.filter((k) => byKey.has(k)), PLACEMENT_BATCH)) {
    try {
      const res = await call(batch);
      Object.assign(placed, res.placed);
      none.push(...res.none);
      if (res.missing.length) {
        const again = await call(res.missing);
        Object.assign(placed, again.placed);
        none.push(...again.none);
        failed.push(...again.missing);
      }
    } catch (err) {
      error = err;
      failed.push(...batch);
      log.warn('workshop-themes', 'placement batch failed', { app: app.slug, size: batch.length, message: err.message });
    }
  }
  return { placed, none, failed, error, model };
}

// ── 5. Notify ─────────────────────────────────────────────────────────

let notifier = null;
function setNotifier(fn) { notifier = fn; }
function notify(app, stage) {
  try {
    const fn = notifier || require('./ws').pushWorkshopUpdate;
    if (typeof fn === 'function') fn({ appId: app.id, appSlug: app.slug, stage });
  } catch (err) {
    log.debug('workshop-themes', 'notify skipped', { app: app.slug, message: err.message });
  }
}

// ── The reconcile ─────────────────────────────────────────────────────

async function reconcile({ pool, app, reason }) {
  const result = {
    reason: reason || null, skipped: null, discovered: false, replaced: false, placed: 0, none: 0, failed: 0, removed: 0,
    // A draft that was due, attempted and failed. The pass still ran: the
    // standing categories stood, and placement and the digest used them.
    discoveryFailed: false,
    // The stages this pass re-ran because their prompt version had moved.
    outdated: [],
  };
  if (!llm.isEnabled()) return { ...result, skipped: 'no-model' };
  let leased = null;
  try {
    const { input } = await buildThemeInput(pool, app);
    if (!input.items.length) return { ...result, skipped: 'empty' };
    await ensureRow(pool, app.id);
    const row = await getRow(pool, app.id);
    if (!row) return { ...result, skipped: 'no-row' };
    if (backingOff(row)) return { ...result, skipped: 'backoff' };
    leased = await claimLease(pool, app.id);
    if (!leased) return { ...result, skipped: 'leased' };
    const stamp = leased;

    const keys = input.items.map((i) => i.key);
    const diff = diffRow(row, keys);
    const churnAdded = row.churnAdded + diff.added.length;
    const churnRemoved = row.churnRemoved + diff.removed;
    result.removed = diff.removed;
    // #4417: the registry (whose topics are fixed definitions) and the keys
    // of the retired topics, read once for the pass. A failed read degrades
    // to the grouping before topics: the standing draft as it is.
    let registryNow = [];
    let retiredKeys = [];
    try {
      [registryNow, retiredKeys] = await Promise.all([
        registryCategories(pool, app.id),
        topicAttrs.retiredTopicKeys(pool, app.id),
      ]);
    } catch (err) {
      log.warn('workshop-themes', 'registry read failed', { app: app.slug, message: err.message });
    }
    const standing = row.themes.length ? fixTopics(row.themes, registryNow, retiredKeys) : row.themes;
    // A topic added, retired or moved since the draft: the standing list is
    // not the one the cards were placed against, so they are placed again,
    // all of them, as for a placement prompt that moved.
    const topicsMoved = row.themes.length > 0 && !sameIds(standing, row.themes);
    const why = needsDiscovery({
      hasThemes: row.themes.length > 0, discoveredAt: row.discoveredAt,
      discoveryKeyCount: row.discoveryKeyCount, churnAdded, churnRemoved,
      unplacedCount: diff.unplaced.size, discoveryVersion: row.discoveryVersion,
    });
    // Cards placed under an older prompt are placed again, all of them,
    // against the definitions as they stand. A re-draft does that anyway.
    const replace = !why && (versionBehind(row.placementVersion, llm.WORKSHOP_PLACEMENT_VERSION) || topicsMoved);
    // A pass with nothing else to do still runs when the paragraph is due:
    // on a settled board this branch is the ONLY one that ever fires, which
    // is exactly why the digest never got written before.
    const digestWhy = why ? 'discovery' : digestDue(row);
    // `let`, because a draft that FAILS has to take this back. See the catch.
    let wantDigest = !!digestWhy;
    if (why === 'version') result.outdated.push('discovery');
    if (replace) result.outdated.push(topicsMoved ? 'topics' : 'placement');
    if (digestWhy === 'version') result.outdated.push('digest');
    if (result.outdated.length) log.info('workshop-themes', 'prompt version moved', { app: app.slug, stages: result.outdated });
    if (!why && !replace && !wantDigest && !diff.added.length && !diff.removed && !row.lastError) {
      await releaseLease(pool, app.id, stamp);
      leased = null;
      return { ...result, skipped: 'unchanged' };
    }

    let themes = standing;
    let model = row.model;
    const next = {
      placements: diff.placements, unplaced: diff.unplaced,
      churnAdded, churnRemoved, discovered: false, discoveryKeyCount: row.discoveryKeyCount,
    };
    let toPlace = diff.added;
    let placedAll = false;
    // A draft that fails is THIS STAGE's failure, not the pass's — the rule
    // `placeAll` has followed all along, and the one the digest's own comment
    // states ("a digest that throws is logged, the previous one is kept, and
    // the pass carries on"). Discovery was the one stage that threw straight
    // past the outer catch, and the cost of that asymmetry was not
    // theoretical: on this platform's own board a discovery that could not
    // fit its output budget aborted every pass for seventeen hours, so the
    // categories froze, new cards sat in "being placed" indefinitely, and the
    // digest — which needs the STANDING themes, not a fresh draft — was never
    // written again. A prompt-version bump on a later stage could not reach
    // the row at all, because the pass died before it got there.
    //
    // So a failed draft keeps the categories the row already has, and the
    // rest of the pass runs on them. `next.discovered` stays false, so the
    // discovery clock and version are not stamped and the draft is due again
    // on the next pass; the error goes to `lastError`, which the footnote
    // shows and which sets the failure backoff, so a model that cannot answer
    // is not asked on every view.
    let discoveryError = null;
    if (why) {
      // `previousThemes` now comes from the REGISTRY rather than from the
      // row's own draft, because the registry is the only place that knows
      // which themes the group has pinned — and a pinned theme has to reach
      // the prompt (and keepPinned) or a re-draft would drop it. The row's
      // draft is folded in for anything the registry write missed, so a
      // failed registry sync degrades to the old behaviour instead of
      // losing the standing vocabulary.
      const previous = registryNow.slice();
      const seenPrev = new Set(previous.map((p2) => p2.id));
      const gone = new Set(retiredKeys);
      for (const t of row.themes) {
        if (seenPrev.has(t.id) || gone.has(t.id)) continue;
        seenPrev.add(t.id);
        previous.push({ id: t.id, name: t.name, description: t.description, icon: t.icon || '', pinned: false });
      }
      try {
        const disc = await discover({ pool, app, input, previous, retired: retiredKeys });
        themes = disc.themes;
        model = disc.model;
        next.placements = {};
        next.unplaced = new Set();
        for (const t of themes) for (const k of t.anchors) if (!(k in next.placements)) next.placements[k] = t.id;
        toPlace = keys.filter((k) => !(k in next.placements));
        next.discovered = true;
        next.discoveryKeyCount = keys.length;
        next.churnAdded = 0;
        next.churnRemoved = 0;
        result.discovered = true;
        placedAll = true;
        log.info('workshop-themes', 'themes drafted', { app: app.slug, reason: why, themes: themes.length, cards: keys.length });
      } catch (err) {
        discoveryError = `discovery: ${String((err && err.message) || err).slice(0, 120)}`;
        result.discoveryFailed = true;
        // The digest was due only because a DRAFT was — that is what
        // `why ? 'discovery'` means. No draft happened, so it falls back to
        // its own clock. Without this the digest is re-asked on EVERY pass
        // for as long as discovery keeps failing, because `why` never clears
        // on a drifting board: one model call per failure-backoff window,
        // indefinitely, billed to the platform user — and that is the row
        // the GLOBAL daily cap sums, so it is everyone's budget, not just
        // this app's. Letting a failed stage carry on is right; letting it
        // re-trigger a stage that is not due is not.
        wantDigest = !!digestDue(row);
        log.warn('workshop-themes', 'discovery failed; keeping the standing categories', {
          app: app.slug, reason: why, message: err && err.message,
        });
      }
    } else if (replace) {
      // The anchors stay where the draft put them: they are the draft's own
      // examples, not the placer's work. Everything else is placed afresh.
      const keySet = new Set(keys);
      next.placements = {};
      next.unplaced = new Set();
      for (const t of themes) for (const k of t.anchors || []) if (keySet.has(k) && !(k in next.placements)) next.placements[k] = t.id;
      toPlace = keys.filter((k) => !(k in next.placements));
      placedAll = true;
      result.replaced = true;
      log.info('workshop-themes', 'cards re-placed', { app: app.slug, reason: 'version', cards: toPlace.length });
    }

    // Both stages' failures, not the last one to happen: a pass can now fail
    // its draft AND a placement batch, and the footnote should name both.
    let lastError = discoveryError;
    // `themes.length`, because there is nothing to place INTO otherwise.
    // Reachable only since a failed draft stopped aborting the pass: a board
    // whose FIRST draft fails has no standing categories, and placement then
    // serialised an empty themesJson and empty themeIds and asked the model,
    // one call per batch of forty, to sort cards into no categories at all.
    // Every card came back unplaced, which then counts as churn.
    if (toPlace.length && themes.length) {
      const out = await placeAll({
        pool, app, themes, input, keys: toPlace,
        topicIds: new Set(liveTopicsOf(registryNow).map((t) => t.id)),
      });
      Object.assign(next.placements, out.placed);
      for (const k of out.none) next.unplaced.add(k);
      if (out.model) model = out.model;
      if (out.error) {
        const placementError = `placement: ${String(out.error.message || out.error).slice(0, 120)}`;
        lastError = lastError ? `${lastError}; ${placementError}` : placementError;
      }
      result.placed = Object.keys(out.placed).length;
      result.none = out.none.length;
      result.failed = out.failed.length;
    }

    // Publish the standing vocabulary: mint what the draft drew, retire the
    // unpinned categories it dropped.
    //
    // This runs on EVERY pass that has categories, not only on a pass that
    // re-drafted them. #2332 called it inside the discovery branch alone,
    // which left the registry — and therefore the picker a member opens from
    // a card's chip — EMPTY for any app until a re-draft happened to run,
    // while the grouping those categories name was visibly on screen above
    // it. Idempotent by construction: ensureCategory upserts, and on a
    // non-discovery pass `themes` IS the standing draft, so the retire step
    // matches what is already there and removes nothing.
    //
    // Best-effort — a registry failure must not throw away a draft the
    // platform has already paid for.
    // Only while this reconcile still holds the app: one that stalled past
    // its lease leaves the registry to the reconcile that took over.
    if (themes.length && await stillLeased(pool, app.id, stamp)) {
      try {
        await syncCategories(pool, app.id, themes);
      } catch (err) {
        log.warn('workshop-themes', 'category registry sync failed', { app: app.slug, message: err.message });
      }
    }

    const dig = wantDigest ? await makeDigest({ pool, app, input, themes }) : { digest: null, error: null };

    const written = await writeRow(pool, app.id, {
      inputHash: fingerprintKeys(keys), themes, placements: next.placements,
      unplaced: [...next.unplaced], model, discovered: next.discovered,
      discoveryKeyCount: next.discoveryKeyCount, churnAdded: next.churnAdded,
      churnRemoved: next.churnRemoved, lastError,
      digest: flattenDigest(dig.digest), digestCards: dig.digest,
      digestTried: wantDigest, digestError: dig.error,
      placedAll,
    }, stamp);
    leased = null;
    // Another reconcile took the app after this one's lease lapsed: its
    // result stands, and this one's is dropped.
    if (!written) return { ...result, skipped: 'lease-lost' };
    // What the pass DID, not what it set out to do: a draft that failed
    // published no new categories, so telling open pages otherwise would have
    // them re-fetch expecting a grouping that never changed.
    notify(app, result.discovered ? 'discovery' : 'placement');
    return result;
  } catch (err) {
    log.warn('workshop-themes', 'reconcile failed', { app: app.slug, reason, message: err.message });
    if (leased) await recordFailure(pool, app.id, err && err.message, leased).catch(() => {});
    leased = null;
    return { ...result, error: String(err && err.message || err) };
  } finally {
    if (leased) await releaseLease(pool, app.id, leased).catch(() => {});
  }
}

// ── Triggers ──────────────────────────────────────────────────────────

async function loadApp(pool, { appId, appSlug }) {
  const { rows } = appId != null
    ? await pool.query('SELECT id, slug, name, repo_url FROM apps WHERE id = $1', [appId])
    : await pool.query('SELECT id, slug, name, repo_url FROM apps WHERE slug = $1', [appSlug]);
  return rows[0] || null;
}

// A board change (ws.pushSessionUpdate / pushIssueUpdate, and a machine's
// push marked boardChange, in every process that relays it): the app is
// owed a pass once the board has been quiet for CHANGE_DEBOUNCE_MS from its
// first change, kept on its row (reconcile_due_at) and run by the
// workshop-changes clock (changeTargets, changeApp), so a burst — a merge
// that closes three issues and lands a row — is one placement call. Each
// process that heard the change writes the same due time. A change while a
// pass holds the row (its due a lease, further off than the quiet period)
// owes the next pass from now, so the pass under way does not take it off.
// It was a timer per process that heard it: lost to a restart, and one per
// process. Resolves whether a pass is owed.
async function noteBoardChange(pool, info) {
  if (!llm.isEnabled() || !pool || !info || (info.appId == null && !info.appSlug)) return false;
  try {
    await pool.query(
      `INSERT INTO app_workshop_themes (app_id, input_hash, last_viewed_at, reconcile_due_at)
       SELECT id, '', NOW(), NOW() + make_interval(secs => $3::double precision / 1000) FROM apps
        WHERE ($1::int IS NOT NULL AND id = $1::int) OR ($1::int IS NULL AND slug = $2::text)
       ON CONFLICT (app_id) DO UPDATE
         SET reconcile_due_at = CASE
               WHEN app_workshop_themes.reconcile_due_at IS NULL
                 OR app_workshop_themes.reconcile_due_at > EXCLUDED.reconcile_due_at
               THEN EXCLUDED.reconcile_due_at ELSE app_workshop_themes.reconcile_due_at END`,
      [info.appId ?? null, info.appSlug || null, CHANGE_DEBOUNCE_MS]
    );
    return true;
  } catch (err) {
    log.warn('workshop-themes', 'Could not owe a pass for a board change', { appId: info.appId, message: err.message });
    return false;
  }
}

// A page view's pass: owed now (it was a reconcile started in the web
// process that served the view, once a minute per process).
async function owePassNow(pool, appId) {
  await pool.query(
    `UPDATE app_workshop_themes SET reconcile_due_at = LEAST(COALESCE(reconcile_due_at, NOW()), NOW()) WHERE app_id = $1`,
    [appId]
  );
}

// The workshop-changes clock: the apps whose pass is due, each a target.
async function changeTargets({ pool, limit = SWEEP_MAX_APPS }) {
  if (!llm.isEnabled()) return { apps: 0, skipped: 'no-model', items: [] };
  const { rows } = await pool.query(
    `SELECT app_id, reconcile_due_at::text AS due FROM app_workshop_themes
      WHERE reconcile_due_at IS NOT NULL AND reconcile_due_at <= NOW()
      ORDER BY reconcile_due_at LIMIT $1`,
    [limit]
  );
  return { apps: rows.length, items: rows.map((r) => ({ target: `app:${r.app_id}`, input: { appId: Number(r.app_id), due: r.due } })) };
}

// One target of it: the pass it owes claimed on the row (only the one it was
// listed for: its due moved PASS_LEASE_MS on, so a process that dies in the
// pass leaves it owed then), run, and taken off only if no change came
// meanwhile (a change pulls the claim back to its quiet period). A pass
// another holds the reconcile's lease for now is owed again shortly, as the
// change that owed it may be newer than what that pass read.
const PASS_LEASE_MS = 10 * 60 * 1000;
async function changeApp({ pool, appId, due }) {
  const { rows: [claimed] } = await pool.query(
    `UPDATE app_workshop_themes SET reconcile_due_at = NOW() + make_interval(secs => $3::double precision / 1000)
      WHERE app_id = $1 AND reconcile_due_at = $2::timestamptz
      RETURNING reconcile_due_at::text AS claim`,
    [appId, due, PASS_LEASE_MS]
  );
  if (!claimed) return { skipped: 'not_owed' };
  // Off the row only if no change came while it ran (it would have pulled
  // the claim in).
  const done = () => pool.query(
    'UPDATE app_workshop_themes SET reconcile_due_at = NULL WHERE app_id = $1 AND reconcile_due_at = $2::timestamptz',
    [appId, claimed.claim]
  );
  const app = await loadApp(pool, { appId });
  if (!app) {
    await done();
    return { skipped: 'gone' };
  }
  const r = await reconcile({ pool, app, reason: 'change' });
  if (r && r.skipped === 'leased') {
    await pool.query(
      `UPDATE app_workshop_themes SET reconcile_due_at = NOW() + make_interval(secs => $3::double precision / 1000)
        WHERE app_id = $1 AND reconcile_due_at = $2::timestamptz`,
      [appId, claimed.claim, CHANGE_DEBOUNCE_MS]
    );
  } else {
    await done();
  }
  return { discovered: !!(r && r.discovered), skipped: (r && r.skipped) || null, error: (r && r.error) || null };
}

// The hourly sweep (the `workshop-themes` clock, src/workflow/clock/services.ts):
// every app somebody opened in the last week, each a target of its own, so a
// reconcile (and its model calls) runs once per app however many passes find
// it. Discovery is due for most of them at most once a day; the rest is a
// diff that finds nothing and costs no model call. While GitHub's hourly
// budget is nearly used up (each reconcile reads the app's open issues) the
// sweep hands back none: a board change or a page view still reconciles on
// its own trigger.
async function sweepTargets({ pool }) {
  if (!llm.isEnabled()) return { apps: 0, skipped: 'no-model', items: [] };
  if (!githubBudget.budgetAllows('background')) return { apps: 0, held: true, items: [] };
  const { rows } = await pool.query(
    `SELECT a.id
       FROM app_workshop_themes t
       JOIN apps a ON a.id = t.app_id
      WHERE t.last_viewed_at IS NOT NULL AND t.last_viewed_at >= NOW() - $1::interval
      ORDER BY t.last_viewed_at DESC
      LIMIT $2`,
    [SWEEP_VIEWED_INTERVAL, SWEEP_MAX_APPS]
  );
  return { apps: rows.length, items: rows.map((r) => ({ target: `app:${r.id}`, input: { appId: Number(r.id) } })) };
}

// One target of the sweep: its app reconciled.
async function sweepApp({ pool, appId }) {
  if (!githubBudget.budgetAllows('background')) return { held: true };
  const app = await loadApp(pool, { appId });
  if (!app) return { skipped: 'gone' };
  const r = await reconcile({ pool, app, reason: 'sweep' });
  return { discovered: !!(r && r.discovered), skipped: (r && r.skipped) || null };
}

// What the route serves. Never waits on the model. With definitions, the
// themes with their items from the placements, `coverage` counting how
// much of the board they hold, `unplaced` naming the cards the placer
// declined, and `pending` when a reconcile is running or owed, or this view
// owed one (`pendingStage` says which stage): the workshop-changes clock
// runs it, never the process that served the view. Without definitions, the category
// grouping (or staging's demo) with the same flags.
async function getThemes({ pool, app }) {
  const { input } = await buildThemeInput(pool, app);
  const keys = input.items.map((i) => i.key);
  const row = await getRow(pool, app.id);
  const enabled = llm.isEnabled();
  if (row) touchViewed(pool, app.id).catch(() => {});

  // The group's own answers, read on every GET so a vote shows immediately
  // rather than waiting for the next reconcile. Both are non-fatal: with no
  // registry and no votes this degrades exactly to the model-only grouping
  // that shipped before, which is also what a brand-new app sees.
  let votes = {};
  let registry = [];
  let retired = [];
  try {
    [votes, registry, retired] = await Promise.all([
      loadThemeVotes(pool, app.id, keys),
      registryCategories(pool, app.id),
      topicAttrs.retiredTopicKeys(pool, app.id),
    ]);
  } catch (err) {
    log.warn('workshop-themes', 'theme vote overlay failed', { app: app.slug, message: err.message });
  }

  const hasThemes = !!(row && row.themes.length);
  if (!hasThemes) {
    let pending = !!(row && (row.reconciling || row.reconcileDueAt));
    if (!pending && enabled && keys.length && !backingOff(row)) {
      pending = true;
      await ensureRow(pool, app.id);
      await owePassNow(pool, app.id);
    }
    if (IS_STAGING && !enabled) {
      return {
        themes: stagingDemoGrouping(input, registry), source: 'demo', generatedAt: null, discoveredAt: null,
        stale: true, pending: false, pendingStage: null, lastError: null, coverage: null, unplaced: [],
        digest: 'Staging demo: the model\u2019s three lines on the two weeks and the open board would sit here.',
        digestCards: {
          lastWeek: 'Staging demo: what landed in the completed week just gone would be one line here.',
          thisWeek: 'Staging demo: what has landed so far this week would be one line here.',
          open: 'Staging demo: what the open issues and waiting proposals are about would be one line here.',
        },
        digestError: null,
      };
    }
    return {
      themes: fallbackThemes(input, registry), source: 'category', generatedAt: null, discoveredAt: null,
      registry, votes,
      digest: null, digestCards: null,
      stale: true, pending, pendingStage: pending ? 'discovery' : null,
      lastError: enabled && row ? row.lastError : null, coverage: null, unplaced: [],
      digestError: null,
    };
  }

  const diff = diffRow(row, keys);
  // #4417: the topics lead, fixed, whatever the standing draft says; a
  // retired one is in no list (its cards wait for the next pass).
  const themes = themesWithItems(
    { ...row, themes: fixTopics(row.themes, registry, retired) }, keys, diff.placements, votes, registry
  );
  const placedCount = themes.reduce((n, t) => n + t.items.length, 0);
  const unplacedKeys = [...diff.unplaced];
  const pendingCount = Math.max(0, keys.length - placedCount - unplacedKeys.length);
  const why = needsDiscovery({
    hasThemes: true, discoveredAt: row.discoveredAt, discoveryKeyCount: row.discoveryKeyCount,
    churnAdded: row.churnAdded + diff.added.length, churnRemoved: row.churnRemoved + diff.removed,
    unplacedCount: unplacedKeys.length, discoveryVersion: row.discoveryVersion,
  });
  const replace = !why && versionBehind(row.placementVersion, llm.WORKSHOP_PLACEMENT_VERSION);
  const digestWhy = digestDue(row);
  let pending = !!(row.reconciling || row.reconcileDueAt);
  // A view owes a pass for anything the row does not know or holds under
  // an older prompt, the paragraph included. It used to wait for unplaced
  // cards or a due draft alone, so a version bump, or a day-old paragraph,
  // reached the page only when the hourly sweep came round.
  const due = pendingCount > 0 || !!why || replace || !!digestWhy;
  if (!pending && enabled && due && !backingOff(row)) {
    pending = true;
    await owePassNow(pool, app.id);
  }
  return {
    themes,
    source: row.source || 'ai',
    generatedAt: row.generatedAt,
    discoveredAt: row.discoveredAt,
    stale: !!why || replace || pendingCount > 0,
    pending,
    pendingStage: pending ? (why ? 'discovery' : (pendingCount > 0 || replace ? 'placement' : 'digest')) : null,
    lastError: row.lastError,
    coverage: { total: keys.length, placed: placedCount, unplaced: unplacedKeys.length, pending: pendingCount },
    unplaced: unplacedKeys,
    // The app's live vocabulary, for the theme picker on a card, and the
    // cards the GROUP placed, so the view can mark a member-placed row
    // rather than presenting every placement as the model's.
    registry,
    votes,
    digest: row.digest || null,
    digestCards: row.digestCards || null,
    digestError: row.digestError || null,
  };
}

module.exports = {
  buildThemeInput, fingerprint, fingerprintKeys, fallbackThemes, stagingDemoGrouping, assignIds, slugify, excerpt,
  needsDiscovery, versionBehind, digestDue, digestStale, diffRow, themesWithItems,
  keepPinned, targetOfKey, loadThemeVotes, registryCategories, builtInCategories, syncCategories,
  liveTopicsOf, fixTopics,
  getCached, getThemes, reconcile, noteBoardChange, changeTargets, changeApp, sweepTargets, sweepApp, setNotifier,
  DISCOVERY_MAX_AGE_MS, DIGEST_MAX_AGE_MS, DIGEST_RETRY_MS, DRIFT_RATIO, CHANGE_DEBOUNCE_MS, FAILURE_BACKOFF_MS, PLACEMENT_BATCH,
  // The digest’s own windows, fetched apart from the board snapshot so a
  // week is never a truncated slice of one. DIGEST_WEEK_MAX is the cap it
  // discloses rather than hides.
  weekStart, weekWindows, fetchDigestWeek, flattenDigest, DIGEST_WEEK_MAX,
  // #3293: the weeks before those two, derived rather than drafted, back to
  // the project's start.
  fetchDigestHistory, historyLine, DIGEST_HISTORY_TITLES,
};
