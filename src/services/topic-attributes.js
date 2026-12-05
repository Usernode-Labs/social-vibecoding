// Community-voted "priority" + "assigned person" on issues and PR
// proposals (see schema.sql `topic_attribute_votes`). Shared between the
// dedicated read/cast routes (src/routes/topic-attributes.js) and the
// feed-enrichment in the issue + proposal list routes, so the card chips
// can paint on first load and the dropdown can lazy-load the full tally.
//
// Voting model: ONE movable vote per user per (target, field). Casting a
// vote is an upsert — "suggesting" a brand-new value and "voting" for an
// existing one are the same operation. The displayed chip is the
// top-voted value: ranked by count desc, then earliest first-suggestion,
// then alphabetically (a stable tie-break so the chip never flickers).

const TARGET_TYPES = ['issue', 'proposal'];
// #2332 added a fourth field, `theme`, as a SECOND grouping axis. It is gone
// again: the product had one name for this idea all along — the card chip's
// own tooltip read "Category: {name}" — and two lists was the thing the merge
// was asked to end. There is ONE grouping now, `category`, and what #2332
// built for themes is what powers it: the model DRAFTS the vocabulary and
// places each card as a SEED, and a member's vote overrides that placement.
// See app_category_registry in schema.sql for why the registry behind it has
// to be generational where app_topic_categories was append-only.
const FIELDS = ['priority', 'assignee', 'category'];
const PRIORITY_VALUES = ['low', 'medium', 'high'];
// The BUILT-IN category vocabulary. Since #780 this is no longer the whole
// set: an app can also register CUSTOM categories (app_topic_categories),
// which list under these in the dropdown. These six stay hardcoded because
// they need stable colours + labels and are mirrored on the FE
// (ATTR_CATEGORY_VALUES in public/js/app-view.js — keep the two in sync).
const CATEGORY_VALUES = ['feature', 'bug', 'improvement', 'design', 'docs', 'chore'];
const MAX_ASSIGNEE_LEN = 64;
// #780: custom categories are free text, but tighter than the assignee
// field — they render inside a tiny chip pill and a 260px dropdown, so the
// cap is short. The per-app cap bounds how far one spammer can grow the
// vocabulary everybody in the app then sees.
// A category NAMES a part of the product now as well as a kind of work
// ("Onboarding and sign-in", not just "bug"), so it gets the room #2332 gave
// a theme rather than the 24 characters a chip-only label needed.
const MAX_CATEGORY_LEN = 48;
const MAX_CUSTOM_CATEGORIES_PER_APP = 24;
// Thrown by ensureCategory when the app is already at its custom cap, so
// the route can turn it into a distinct 400 instead of a 500.
const CATEGORY_CAP_ERROR = 'category_cap_exceeded';
// #4417: thrown by ensureCategory for a RETIRED topic's key (archived, or
// merged into another): a vote may not bring a retired topic back, and no
// category may be minted under a topic's key. The vote route answers 400.
const TOPIC_CLOSED_ERROR = 'topic_closed';
// Votes for a retired topic stay on their rows (an archive moves nothing),
// and every tally leaves them out: this is the one spelling of "retired".
const RETIRED_TOPIC_KEYS_SQL = `SELECT category_key FROM app_category_registry
                                  WHERE app_id = $1 AND origin = 'topic'
                                    AND topic_state IN ('archived', 'merged')`;
// Counted over LIVE rows only (retired_at IS NULL). That is what makes the
// cap survive a model that re-drafts the whole vocabulary every day: the
// draft it no longer wants is retired in the same pass that mints its
// replacement, so churn is free and only categories in USE hold a slot.
const IS_STAGING = process.env.USERNODE_ENV === 'staging';

// The ONE slug function for the grouping, used by every writer so that a
// member typing "Signing in" and the model drafting a category it calls
// `signing-in` land on the same registry row and the same vote value.
// services/workshop-themes.js imports it rather than keeping its own copy —
// two implementations would mean a member could never vote for a category
// the model had drafted, which is the whole point of one list.
function slugifyCategory(name) {
  const s = String(name || '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return s || 'category';
}

// #780: validate + normalize a TYPED category into the pair we persist:
//   slug  — the dedupe key AND the value stored on the vote
//   label — the same string with its typed casing, for display
// Returns null when the input can't be a category. Control characters are
// neutralised to spaces (never a legitimate part of a label, and they'd
// corrupt the chip), the string is trimmed, internal whitespace runs
// collapse to a single space (so "dev  experience" and "dev experience" are
// one option), and we require at least one letter or digit so pure
// punctuation ("---") can't become a category.
//
// The slug is SLUGIFIED now, not merely lower-cased. It has to be: since the
// merge, a category key must be able to equal an id the model drafted, and
// the model's are slugs. Values stored under the old lower-cased rule (a
// space rather than a hyphen) are NOT rewritten — resolveCategoryKey below
// matches a typed name against both spellings, so "dev experience" keeps
// voting for the row it always did.
function normalizeCategoryInput(raw) {
  if (typeof raw !== 'string') return null;
  // Control chars become a SPACE (not nothing) so a tab/newline between
  // two words can't silently glue them together, then whitespace collapses.
  /* eslint-disable-next-line no-control-regex */
  const cleaned = raw.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned.length > MAX_CATEGORY_LEN) return null;
  if (!/[A-Za-z0-9]/.test(cleaned)) return null;
  return { slug: slugifyCategory(cleaned), label: cleaned, typed: cleaned };
}

// The two spellings a typed name could already be stored under: the slug we
// mint today, and the bare lower-cased form #780 used. Deduped, order
// significant — the slug wins when both exist.
function categoryKeyCandidates(typed) {
  const slug = slugifyCategory(typed);
  const legacy = String(typed || '').toLowerCase();
  return legacy && legacy !== slug ? [slug, legacy] : [slug];
}

// Which key a typed category should actually vote for. A name that already
// names a built-in, or a row in this app's registry under EITHER spelling,
// votes for that one; anything else mints the slug. This is what stops the
// change of spelling above from orphaning the categories members typed
// before it.
async function resolveCategoryKey(pool, appId, typed) {
  const candidates = categoryKeyCandidates(typed);
  for (const c of candidates) {
    if (CATEGORY_VALUES.includes(c)) return c;
  }
  // #4417: a topic answers to its key, its channel's handle and the handles
  // it had before, and a merged topic to the one it was merged into.
  const { rows: topics } = await pool.query(
    `SELECT category_key, topic_state, merged_into FROM app_category_registry
      WHERE app_id = $1 AND origin = 'topic'
        AND (category_key = ANY($2::text[]) OR topic_handle = ANY($2::text[])
             OR topic_aliases && $2::text[])
      ORDER BY (category_key = ANY($2::text[])) DESC, (topic_state = 'live') DESC, id ASC
      LIMIT 1`,
    [appId, candidates]
  );
  if (topics[0]) {
    return topics[0].topic_state === 'merged' && topics[0].merged_into
      ? topics[0].merged_into : topics[0].category_key;
  }
  const { rows } = await pool.query(
    `SELECT category_key FROM app_category_registry
      WHERE app_id = $1 AND category_key = ANY($2::text[])
      ORDER BY (retired_at IS NULL) DESC, id ASC
      LIMIT 1`,
    [appId, candidates]
  );
  return (rows[0] && rows[0].category_key) || candidates[0];
}

// Validate + normalize a submitted value for a field. Returns the string
// to store (raw casing preserved for assignee) or null when invalid.
// Priority is a fixed enum; assignee and — since #780 — category are free
// text (trimmed, length-capped). Assignee is deliberately NOT restricted to
// registered usernames, since the requirement is "type someone's name";
// category likewise accepts anything typeable so a new option can be
// suggested in the same gesture as voting for it. The category slug is
// lower-cased here because groupKey() case-folds only `assignee` — every
// category tally relies on values already being lowercase.
function normalizeValue(field, value) {
  if (field === 'priority') {
    const v = typeof value === 'string' ? value.trim().toLowerCase() : '';
    return PRIORITY_VALUES.includes(v) ? v : null;
  }
  if (field === 'category') {
    const c = normalizeCategoryInput(value);
    return c ? c.slug : null;
  }
  if (field === 'assignee') {
    const v = typeof value === 'string' ? value.trim() : '';
    if (!v || v.length > MAX_ASSIGNEE_LEN) return null;
    return v;
  }
  return null;
}

// Case-insensitive grouping key. Assignee "Evan" and "evan" collapse to
// one option; priority is already lower-cased by normalizeValue.
function groupKey(field, value) {
  return field === 'assignee' ? String(value).toLowerCase() : String(value);
}

// Rank a field's grouped option rows and return the winning one (or null).
// rows: [{ value, count, firstAt }]. Pure — unit-tested directly.
function pickTop(rows) {
  if (!rows || !rows.length) return null;
  const sorted = [...rows].sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    const at = Date.parse(a.firstAt || '') || 0;
    const bt = Date.parse(b.firstAt || '') || 0;
    if (at !== bt) return at - bt;
    return String(a.value).localeCompare(String(b.value));
  });
  return sorted[0];
}

// Empty per-card summary (no votes yet). Shape the card chips read.
function emptySummary() {
  return {
    priority: { top: null, count: 0, myValue: null },
    assignee: { top: null, count: 0, myValue: null },
    category: { top: null, count: 0, myValue: null },
  };
}

// Coerce a loose ref list (numbers, numeric strings, int[] from pg) to a
// clean list of positive integers.
function normRefs(refs) {
  return (refs || [])
    .map((r) => (typeof r === 'number' ? r : parseInt(r, 10)))
    .filter((n) => Number.isInteger(n) && n > 0);
}

// Grouped tally per (target, field, case-folded value) for a set of refs,
// bucketed as Map<`${ref}|${field}`, [{ value, count, firstAt }]>. This is
// the shared read the summary + inheritance paths build on; array_agg keeps
// the most-recent casing for each display value.
async function fetchBuckets(pool, appId, targetType, ids) {
  const buckets = new Map();
  if (!ids.length) return buckets;
  const { rows } = await pool.query(
    `SELECT target_ref AS ref, field,
            CASE WHEN field = 'assignee' THEN lower(value) ELSE value END AS norm,
            COUNT(*)::int AS count,
            MIN(created_at) AS first_at,
            (array_agg(value ORDER BY created_at DESC))[1] AS display_value
       FROM topic_attribute_votes
      WHERE app_id = $1 AND target_type = $2 AND target_ref = ANY($3::int[])
        AND NOT (field = 'category' AND value IN (${RETIRED_TOPIC_KEYS_SQL}))
      GROUP BY target_ref, field, norm`,
    [appId, targetType, ids]
  );
  for (const r of rows) {
    const key = `${r.ref}|${r.field}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push({ value: r.display_value, count: r.count, firstAt: r.first_at });
  }
  return buckets;
}

// The viewer's own current pick per (target, field), as Map<`${ref}|${field}`,
// value>. Empty when there's no viewer.
async function fetchMyVotes(pool, appId, targetType, ids, userId) {
  const mine = new Map();
  if (!userId || !ids.length) return mine;
  const { rows } = await pool.query(
    `SELECT target_ref AS ref, field, value
       FROM topic_attribute_votes
      WHERE app_id = $1 AND target_type = $2 AND target_ref = ANY($3::int[])
        AND user_id = $4`,
    [appId, targetType, ids, userId]
  );
  for (const m of rows) mine.set(`${m.ref}|${m.field}`, m.value);
  return mine;
}

// Combine already-grouped bucket lists (each from one target) into one
// deduped list for a field: same case-folded value across targets collapses
// (counts sum, earliest first-suggestion wins, display casing follows the
// higher-count member). Used to fold several linked issues' votes into a
// single inherited tally. Pure — unit-testable.
function mergeBuckets(field, lists) {
  const byKey = new Map(); // groupKey -> { value, count, firstAt, _top }
  for (const list of lists || []) {
    for (const b of list || []) {
      const k = groupKey(field, b.value);
      const ex = byKey.get(k);
      if (!ex) {
        byKey.set(k, { value: b.value, count: b.count, firstAt: b.firstAt, _top: b.count });
      } else {
        ex.count += b.count;
        const exT = Date.parse(ex.firstAt || '') || 0;
        const bT = Date.parse(b.firstAt || '') || 0;
        if (bT < exT) ex.firstAt = b.firstAt;
        if (b.count > ex._top) { ex.value = b.value; ex._top = b.count; }
      }
    }
  }
  return [...byKey.values()].map(({ value, count, firstAt }) => ({ value, count, firstAt }));
}

// Turn a bucket list into a per-card summary field ({ top, count, myValue }).
function summaryFromBuckets(list) {
  const top = pickTop(list || []);
  return { top: top ? top.value : null, count: top ? top.count : 0, myValue: null };
}

// Build, for a set of target refs, the minimal per-card summary the feed
// routes attach to each issue / proposal: { priority|assignee: { top,
// count, myValue } }. Returns a Map keyed by target_ref. One grouped
// query + one tiny my-votes query, regardless of how many refs.
async function summarizeForTargets(pool, appId, targetType, refs, userId) {
  const out = new Map();
  const ids = normRefs(refs);
  if (!ids.length) return out;
  for (const id of ids) out.set(id, emptySummary());

  const buckets = await fetchBuckets(pool, appId, targetType, ids);
  for (const [key, list] of buckets) {
    const [refStr, field] = key.split('|');
    const ref = parseInt(refStr, 10);
    if (!FIELDS.includes(field) || !out.has(ref)) continue;
    out.get(ref)[field] = summaryFromBuckets(list);
  }

  const mine = await fetchMyVotes(pool, appId, targetType, ids, userId);
  for (const [key, value] of mine) {
    const [refStr, field] = key.split('|');
    const ref = parseInt(refStr, 10);
    const s = out.get(ref);
    if (s && s[field]) s[field].myValue = value;
  }
  return out;
}

// Proposal-aware summary (#639). Priority/assignee are voted while a task is
// an OPEN ISSUE — keyed ('issue', github_number) — but once the task is
// promoted for voting the card's identity flips to ('proposal', session_id),
// so the chips would read empty and "vanish" (and stay empty through merge,
// since a proposal keeps its session id). This bridges the two keys at read
// time via the proposal's own `linked_issues`, with a PER-FIELD fallback:
// use the proposal's own votes for a field when it has any, otherwise inherit
// the combined tally across its linked issue(s). Retroactive — no backfill.
//
// `proposals` is [{ id, linked_issues }]. Returns a Map keyed by proposal id,
// same shape as summarizeForTargets.
async function summarizeForProposals(pool, appId, proposals, userId) {
  const out = new Map();
  const list = Array.isArray(proposals) ? proposals : [];
  const propIds = normRefs(list.map((p) => p && p.id));
  if (!propIds.length) return out;
  for (const id of propIds) out.set(id, emptySummary());

  // proposal id -> its sanitized linked issue numbers; plus the union set.
  const linkedByProp = new Map();
  const allIssueIds = new Set();
  for (const p of list) {
    const pid = typeof p.id === 'number' ? p.id : parseInt(p.id, 10);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const issues = normRefs(Array.isArray(p.linked_issues) ? p.linked_issues : []);
    linkedByProp.set(pid, issues);
    for (const n of issues) allIssueIds.add(n);
  }
  const issueIds = [...allIssueIds];

  const propBuckets = await fetchBuckets(pool, appId, 'proposal', propIds);
  const issueBuckets = await fetchBuckets(pool, appId, 'issue', issueIds);
  const propMine = await fetchMyVotes(pool, appId, 'proposal', propIds, userId);
  const issueMine = await fetchMyVotes(pool, appId, 'issue', issueIds, userId);

  for (const pid of propIds) {
    const summary = out.get(pid);
    const issues = linkedByProp.get(pid) || [];
    for (const field of FIELDS) {
      const own = propBuckets.get(`${pid}|${field}`);
      let mv = propMine.get(`${pid}|${field}`) || null;
      if (own && own.length) {
        // The proposal has its own votes for this field — use them as-is.
        summary[field] = summaryFromBuckets(own);
      } else if (issues.length) {
        // Inherit: fold every linked issue's votes for this field together.
        const merged = mergeBuckets(field, issues.map((n) => issueBuckets.get(`${n}|${field}`)));
        summary[field] = summaryFromBuckets(merged);
        // myValue: the viewer's proposal vote wins (none here), else their
        // vote on any linked issue so the dropdown pre-selects correctly.
        if (mv == null) {
          for (const n of issues) {
            const iv = issueMine.get(`${n}|${field}`);
            if (iv != null) { mv = iv; break; }
          }
        }
      }
      if (mv != null) summary[field].myValue = mv;
    }
  }
  return out;
}

// Rank a bucket list into the dropdown's option array, flagging the option
// the viewer currently backs. Shared by the own-target and inherited paths.
function rankOptions(list, field, myValue) {
  const myKey = myValue != null ? groupKey(field, myValue) : null;
  const options = [...(list || [])]
    .sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      const at = Date.parse(a.firstAt || '') || 0;
      const bt = Date.parse(b.firstAt || '') || 0;
      if (at !== bt) return at - bt;
      return String(a.value).localeCompare(String(b.value));
    })
    .map((r) => ({
      value: r.value,
      count: r.count,
      mine: myKey != null && groupKey(field, r.value) === myKey,
    }));
  return { field, options, myValue };
}

// Full option list for ONE target+field, for the dropdown. Returns
// { field, options: [{ value, count, mine }], myValue }, ranked the same
// way pickTop ranks. `mine` flags the option the viewer currently backs.
//
// #639: for a proposal target with NO votes of its own on this field, fall
// back to the combined tally across its `linkedIssues` — the same per-field
// inheritance the card summary uses — so opening a promoted card's dropdown
// shows the tally that was building up on the origin issue (with the viewer's
// earlier issue pick pre-selected). Casting still writes the proposal key
// (see castVote), which "detaches" the field on first vote.
async function listOptions(pool, appId, targetType, ref, field, userId, linkedIssues = []) {
  const { rows } = await pool.query(
    `SELECT CASE WHEN field = 'assignee' THEN lower(value) ELSE value END AS norm,
            COUNT(*)::int AS count,
            MIN(created_at) AS first_at,
            (array_agg(value ORDER BY created_at DESC))[1] AS display_value
       FROM topic_attribute_votes
      WHERE app_id = $1 AND target_type = $2 AND target_ref = $3 AND field = $4
        AND NOT (field = 'category' AND value IN (${RETIRED_TOPIC_KEYS_SQL}))
      GROUP BY norm`,
    [appId, targetType, ref, field]
  );
  let myValue = null;
  if (userId) {
    const { rows: mine } = await pool.query(
      `SELECT value FROM topic_attribute_votes
        WHERE app_id = $1 AND target_type = $2 AND target_ref = $3
          AND field = $4 AND user_id = $5`,
      [appId, targetType, ref, field, userId]
    );
    myValue = mine[0] ? mine[0].value : null;
  }

  // Proposal inheritance: only when the proposal itself carries no votes for
  // this field. Its own votes (even one) win outright.
  if (targetType === 'proposal' && rows.length === 0) {
    const issueIds = normRefs(linkedIssues);
    if (issueIds.length) {
      const buckets = await fetchBuckets(pool, appId, 'issue', issueIds);
      const merged = mergeBuckets(field, issueIds.map((n) => buckets.get(`${n}|${field}`)));
      if (merged.length) {
        if (myValue == null && userId) {
          const im = await fetchMyVotes(pool, appId, 'issue', issueIds, userId);
          for (const n of issueIds) {
            const v = im.get(`${n}|${field}`);
            if (v != null) { myValue = v; break; }
          }
        }
        return rankOptions(merged, field, myValue);
      }
    }
  }

  return rankOptions(
    rows.map((r) => ({ value: r.display_value, count: r.count, firstAt: r.first_at })),
    field, myValue
  );
}

// The app's full category vocabulary for the chip's dropdown and the filter
// bar: the six built-ins first, then this app's LIVE registry rows, then a
// SELF-HEAL tail — any category value that appears in this app's votes but
// has no live row, appended alphabetically. The tail guarantees a chip can
// never display a value the picker does not list, and since the merge it
// also covers the one case the lifecycle allows: a vote on a row a later
// draft retired before anybody pinned it.
//
// Registry order is pinned rows first — somebody in the group chose them, so
// they are the vocabulary that has actually been agreed — then the model's
// standing draft in the order it was minted.
//
// `value` is the key (what a vote stores); `label` is what the front end
// renders. Built-ins return the slug as their label — the front end owns
// their display names and colours in _categoryMeta, so echoing them here
// would just be a second place to keep in sync.
async function listCategories(pool, appId) {
  const out = CATEGORY_VALUES.map((v) => ({
    value: v, label: v, custom: false, description: '', icon: '', origin: 'builtin', pinned: true,
  }));
  const seen = new Set(CATEGORY_VALUES);

  // #4417: the project's live TOPICS lead the registry, in dapp.json's
  // order, each carrying its channel's handle; a retired topic is not on
  // offer (retired_at is set with its state).
  const { rows } = await pool.query(
    `SELECT category_key, label, description, icon, origin,
            (pinned_at IS NOT NULL) AS pinned, topic_handle, topic_order
       FROM app_category_registry
      WHERE app_id = $1 AND retired_at IS NULL
      ORDER BY (origin = 'topic') DESC, topic_order ASC NULLS LAST,
               (pinned_at IS NULL) ASC, created_at ASC, id ASC`,
    [appId]
  );
  for (const r of rows) {
    if (seen.has(r.category_key)) continue;
    seen.add(r.category_key);
    out.push({
      value: r.category_key,
      label: r.label || r.category_key,
      custom: true,
      description: r.description || '',
      icon: r.icon || '',
      origin: r.origin || 'ai',
      pinned: !!r.pinned,
      ...(r.origin === 'topic' ? { topic: { handle: r.topic_handle || r.category_key, order: r.topic_order ?? null } } : {}),
    });
  }

  // Self-heal tail: values that cards are already using with no live row.
  // Never a retired topic's: those votes stay where they were cast, and the
  // tally reads past them, so offering one would offer a closed topic.
  const { rows: orphans } = await pool.query(
    `SELECT DISTINCT value FROM topic_attribute_votes
      WHERE app_id = $1 AND field = 'category'
        AND value NOT IN (${RETIRED_TOPIC_KEYS_SQL})
      ORDER BY value ASC`,
    [appId]
  );
  for (const o of orphans) {
    if (!o.value || seen.has(o.value)) continue;
    seen.add(o.value);
    out.push({
      value: o.value, label: o.value, custom: true,
      description: '', icon: '', origin: 'member', pinned: true,
    });
  }

  // Staging previews start from a copy of production, so a brand-new table
  // arrives EMPTY and the custom block would have nothing to show. Two
  // obviously-fake entries make the dropdown, the chip colours and the
  // filter option reviewable. Strictly a no-op in production.
  if (IS_STAGING) {
    for (const label of ['Staging demo perf', 'Staging demo onboarding']) {
      const slug = slugifyCategory(label);
      if (seen.has(slug)) continue;
      seen.add(slug);
      out.push({
        value: slug, label, custom: true,
        description: '', icon: '', origin: 'ai', pinned: false,
      });
    }
  }

  return out;
}

// Register (or revive) a category so it becomes an option on every card.
//
// `pin` is what a HUMAN vote passes, and it is the hinge of the design: a
// pinned row is never retired by a later draft, so the group's own
// vocabulary outlives the model's. Pinning is idempotent and one-way —
// COALESCE keeps the first pin's timestamp, and withdrawing the vote does
// not unpin, because a category the group has used is a commitment rather
// than a tally. That does mean a member can hold a slot against the cap; the
// bound is a human one rather than a machine one, which is the point.
//
// No-op for a built-in slug — those need no row. Throws CATEGORY_CAP_ERROR
// when the app is at its LIVE cap and this key is neither already live nor
// revivable within it, so voting for an existing option keeps working at the
// cap exactly as it always did.
async function ensureCategory(pool, appId, { slug, label, description, icon }, userId, opts = {}) {
  if (CATEGORY_VALUES.includes(slug)) return;
  const pin = !!opts.pin;
  const { rows } = await pool.query(
    `SELECT id, (retired_at IS NULL) AS live, origin, topic_state FROM app_category_registry
      WHERE app_id = $1 AND category_key = $2`,
    [appId, slug]
  );
  const existing = rows[0] || null;

  // #4417: A TOPIC'S KEY IS dapp.json'S. A vote for a live topic is a vote
  // like any other, and changes nothing about it (its name, about and icon
  // are the file's); nothing mints, revives or redraws a category under a
  // retired topic's key.
  if (existing && existing.origin === 'topic') {
    if (existing.live && (existing.topic_state || 'live') === 'live') return;
    throw new Error(TOPIC_CLOSED_ERROR);
  }

  if (existing && existing.live) {
    // Already on offer. A member's vote pins it; the model's draft may
    // refresh the prose. COALESCE keeps a row readable when a caller passes
    // nothing for a field.
    await pool.query(
      `UPDATE app_category_registry
          SET label       = COALESCE($3, label),
              description = COALESCE($4, description),
              icon        = COALESCE($5, icon),
              pinned_at   = CASE WHEN $6 THEN COALESCE(pinned_at, NOW()) ELSE pinned_at END
        WHERE id = $1 AND app_id = $2`,
      [existing.id, appId, label || null, description ?? null, icon ?? null, pin]
    );
    return;
  }

  // Reviving a retired row and minting a new one both consume a live slot,
  // so both go through the cap.
  // Topics are bounded by dapp.json (MAX_LIVE_TOPICS), not by this cap.
  const { rows: countRows } = await pool.query(
    `SELECT COUNT(*)::int AS live FROM app_category_registry
      WHERE app_id = $1 AND retired_at IS NULL AND origin <> 'topic'`,
    [appId]
  );
  if (((countRows[0] && countRows[0].live) || 0) >= MAX_CUSTOM_CATEGORIES_PER_APP) {
    throw new Error(CATEGORY_CAP_ERROR);
  }

  if (existing) {
    await pool.query(
      `UPDATE app_category_registry
          SET retired_at  = NULL,
              label       = COALESCE($3, label),
              description = COALESCE($4, description),
              icon        = COALESCE($5, icon),
              pinned_at   = CASE WHEN $6 THEN COALESCE(pinned_at, NOW()) ELSE pinned_at END
        WHERE id = $1 AND app_id = $2`,
      [existing.id, appId, label || null, description ?? null, icon ?? null, pin]
    );
    return;
  }

  await pool.query(
    `INSERT INTO app_category_registry
       (app_id, category_key, label, description, icon, origin, created_by, pinned_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (app_id, category_key) DO NOTHING`,
    [appId, slug, label || slug, description || '', icon || '',
     pin ? 'member' : 'ai', userId || null, pin ? new Date() : null]
  );
}

// #4417: the keys of this app's RETIRED topics (archived, or merged into
// another). The Workshop's grouping drops them from a standing draft; the
// tallies above read past their votes in SQL (RETIRED_TOPIC_KEYS_SQL).
async function retiredTopicKeys(pool, appId) {
  const { rows } = await pool.query(RETIRED_TOPIC_KEYS_SQL, [appId]);
  return rows.map((r) => r.category_key).filter(Boolean);
}

// Retire every LIVE, UNPINNED category whose key the latest draft did not
// redraw. This is the half of the generational registry that makes the cap
// survive a daily re-draft: the model's discards free their slots in the
// same pass that mints their replacements.
//
// `pinned_at IS NULL` is the entire protection rule, and it is checked HERE
// in SQL rather than trusted to the prompt — a category somebody voted for
// cannot be retired by a model that simply stopped mentioning it. The six
// built-ins are not rows at all, so no draft can touch them either.
// Returns the keys retired, for the caller's log.
async function retireCategoriesExcept(pool, appId, keepKeys) {
  const keep = [...new Set((keepKeys || []).map(String))];
  // An empty keep list would match every live row and retire the app's whole
  // vocabulary. No caller should reach here with one — reconcile only syncs
  // a standing vocabulary — but "the model answered nothing" must never be
  // the input that empties the registry.
  if (!keep.length) return [];
  const { rows } = await pool.query(
    `UPDATE app_category_registry
        SET retired_at = NOW()
      WHERE app_id = $1
        AND retired_at IS NULL
        AND pinned_at IS NULL
        AND origin <> 'topic'
        AND NOT (category_key = ANY($2::text[]))
      RETURNING category_key`,
    [appId, keep]
  );
  return rows.map((r) => r.category_key);
}

// Cast / move the caller's vote, then return the refreshed option list so
// the FE can repaint chip + open dropdown in one round-trip. Upsert keyed
// by the UNIQUE(app_id, target_type, target_ref, field, user_id). The vote
// is always written to the given (targetType, ref) key — casting on a
// proposal writes the proposal key, detaching the field from any inherited
// issue votes. `linkedIssues` is forwarded to listOptions only for the
// (rare) refresh where the proposal still has no own vote for the field.
//
// #780: for `category`, an unknown value is REGISTERED for the app first —
// typing a new category and voting for it are one operation, exactly like
// suggesting an assignee. `valueLabel` carries the typed display casing (the
// caller has it from normalizeCategoryInput / normalizeThemeInput); it
// defaults to the slug. `theme` behaves the same way and pins in addition.
async function castVote(pool, appId, targetType, ref, field, value, userId, linkedIssues = [], valueLabel = null) {
  if (field === 'category') {
    // Registering the value and voting for it are ONE operation, and a
    // member's vote also PINS: from here on no re-draft may retire it.
    // Typing a category the model never drafted is therefore how the group
    // adds to its own vocabulary, in the same gesture that files the card
    // under it — exactly as suggesting an assignee works.
    await ensureCategory(pool, appId, { slug: value, label: valueLabel || value }, userId, { pin: true });
  }
  await pool.query(
    `INSERT INTO topic_attribute_votes (app_id, target_type, target_ref, field, value, user_id)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (app_id, target_type, target_ref, field, user_id)
       DO UPDATE SET value = EXCLUDED.value, created_at = NOW()`,
    [appId, targetType, ref, field, value, userId]
  );
  return listOptions(pool, appId, targetType, ref, field, userId, linkedIssues);
}

// A person who starts proposal-shaped work owns it by default. Authorship
// lives on chat_sessions.user_id, while the cards and PM filters read this
// table, so session creation must bridge the two records explicitly.
//
// This is deliberately INSERT-ONLY across the whole proposal field, rather
// than castVote's per-user upsert. Creation retries and repair/backfill passes
// must never reintroduce the issuer after somebody has made an explicit
// proposal-level assignment (including assigning the work to somebody else).
// Callers use the same transaction as their session INSERT where they already
// have one, and otherwise await this before broadcasting or returning success.
async function selfAssignProposal(pool, appId, sessionId, user) {
  const username = typeof user?.username === 'string' ? user.username.trim() : '';
  if (!user?.id || !username) {
    throw new Error('Proposal issuer has no assignable identity');
  }
  const result = await pool.query(
    `INSERT INTO topic_attribute_votes
       (app_id, target_type, target_ref, field, value, user_id)
     SELECT $1::integer, $2::varchar(16), $3::integer,
            $4::varchar(16), $5::text, $6::integer
      WHERE NOT EXISTS (
        SELECT 1 FROM topic_attribute_votes
         WHERE app_id = $1 AND target_type = $2 AND target_ref = $3
           AND field = $4
      )
     ON CONFLICT (app_id, target_type, target_ref, field, user_id) DO NOTHING`,
    [appId, 'proposal', sessionId, 'assignee', username, user.id]
  );
  return result.rowCount > 0;
}

// Withdraw the caller's own vote for a (target, field), then return the
// refreshed option list (same shape as castVote/listOptions) so the FE can
// repaint chip + card in one round-trip. Only removes THIS user's row — the
// card's top value only changes if no other votes remain. Backs the
// drag-to-Unassigned gesture in the PM view (and could back an explicit
// "clear" affordance on the chip). Idempotent: deleting a non-existent vote
// is a no-op.
async function clearVote(pool, appId, targetType, ref, field, userId, linkedIssues) {
  await pool.query(
    `DELETE FROM topic_attribute_votes
      WHERE app_id = $1 AND target_type = $2 AND target_ref = $3
        AND field = $4 AND user_id = $5`,
    [appId, targetType, ref, field, userId]
  );
  // #1187: the refreshed tally must include a proposal's inherited issue
  // votes (like GET/POST do) — the popover repaints straight from this
  // response, so dropping them here would blank inherited options until
  // the next full load.
  return listOptions(pool, appId, targetType, ref, field, userId, linkedIssues);
}

module.exports = {
  TARGET_TYPES,
  FIELDS,
  PRIORITY_VALUES,
  CATEGORY_VALUES,
  MAX_ASSIGNEE_LEN,
  MAX_CATEGORY_LEN,
  MAX_CUSTOM_CATEGORIES_PER_APP,
  CATEGORY_CAP_ERROR,
  TOPIC_CLOSED_ERROR,
  RETIRED_TOPIC_KEYS_SQL,
  normalizeValue,
  normalizeCategoryInput,
  categoryKeyCandidates,
  resolveCategoryKey,
  slugifyCategory,
  listCategories,
  ensureCategory,
  retireCategoriesExcept,
  retiredTopicKeys,
  groupKey,
  fetchBuckets,
  pickTop,
  mergeBuckets,
  emptySummary,
  summarizeForTargets,
  summarizeForProposals,
  listOptions,
  castVote,
  selfAssignProposal,
  clearVote,
};
