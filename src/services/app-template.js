'use strict';

// Templates (docs/plans/versions.md, "Templates"): an original that presents
// itself as something a group starts its own from. It says so in its own
// dapp.json, in a `template` block:
//
//   "template": {
//     "enabled": true,
//     "options": [
//       { "id": "tools", "label": "Tools", "pick": "many",
//         "choices": [ { "id": "polls", "label": "Polls", "note": "Quick votes", "default": true } ] },
//       { "id": "look", "label": "Look", "pick": "one",
//         "choices": [ { "id": "porch", "label": "Porch", "swatch": ["#F7C89C", "#9FB88E"], "default": true } ] }
//     ],
//     "asks": { "getIn": true, "approval": true },
//     "organizers": "Organizers"
//   }
//
// Everything here is pure, so each rule is tested without a server
// (tests/app-template.test.js):
//
//   normalize(raw)                 the block as the platform keeps it
//                                  (apps.template_block) and answers it, or
//                                  null for an app that is not a template;
//   validPicks(block, picks)       what a maker picked, held to the block;
//   parseSetup(block, raw)         the fork route's `template` object;
//   governanceBlockFor(block, approval)   the dapp.json rule a new version
//                                  starts with, and storedGovernanceFor the
//                                  same rule as apps.governance_rules holds it;
//   wordsEntry(setup, name)        the `template` key of the version's
//                                  words.json.
//
// The reader is lenient where the fork route is strict: a typo in a
// template's dapp.json drops that part and never fails its deploy, while a
// maker who sent a value meant it.

const governanceRules = require('./governance-rules');

const MAX_OPTION_GROUPS = 4;
const MAX_CHOICES = 12;
const ID_RE = /^[a-z0-9-]{1,32}$/;
const LABEL_MAX = 40;
const NOTE_MAX = 80;
const SWATCH_MAX = 2;
const COLOUR_RE = /^#[0-9A-Fa-f]{6}$/;
const ORGANIZERS_MAX = 40;
const DEFAULT_ORGANIZERS = 'Organizers';
const PICK_KINDS = Object.freeze(['many', 'one']);

// How people get into a version made from a template: by a link its maker
// shares, by asking, or because it is listed for anyone (a public community).
const GET_IN = Object.freeze(['link', 'ask', 'listed']);
const DEFAULT_GET_IN = 'link';
// Who says yes to its changes: its organizers, or the whole group's vote.
const APPROVALS = Object.freeze(['organizers', 'group']);
const DEFAULT_APPROVAL = 'organizers';

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

// A line of text a person reads, tidied: null unless it is 1 to `max`
// characters once its whitespace is collapsed.
function line(raw, max) {
  if (typeof raw !== 'string') return null;
  const text = raw.replace(/[\s\p{Cc}]+/gu, ' ').trim();
  return text && text.length <= max ? text : null;
}

// A choice's swatch: one or two colours, drawn as a small two-tone square
// beside it. Each is `#RRGGBB`, kept in capitals so the same colour always
// reads back the same. Anything else (a third colour, a named colour, a
// short `#RGB`) drops the swatch and keeps the choice.
function normalizeSwatch(raw) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > SWATCH_MAX) return null;
  if (!raw.every((c) => typeof c === 'string' && COLOUR_RE.test(c))) return null;
  return raw.map((c) => c.toUpperCase());
}

function normalizeChoice(raw) {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.id !== 'string' || !ID_RE.test(raw.id)) return null;
  const label = line(raw.label, LABEL_MAX);
  if (!label) return null;
  const note = line(raw.note, NOTE_MAX);
  const swatch = normalizeSwatch(raw.swatch);
  return {
    id: raw.id,
    label,
    ...(note ? { note } : {}),
    ...(swatch ? { swatch } : {}),
    default: raw.default === true,
  };
}

function normalizeGroup(raw) {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.id !== 'string' || !ID_RE.test(raw.id)) return null;
  const label = line(raw.label, LABEL_MAX);
  if (!label || !PICK_KINDS.includes(raw.pick) || !Array.isArray(raw.choices)) return null;
  const seen = new Set();
  const choices = [];
  for (const entry of raw.choices) {
    const choice = normalizeChoice(entry);
    if (!choice || seen.has(choice.id) || choices.length >= MAX_CHOICES) continue;
    seen.add(choice.id);
    choices.push(choice);
  }
  if (!choices.length) return null;
  if (raw.pick === 'one') {
    // Exactly one default: the first marked, else the first choice.
    const marked = choices.findIndex((c) => c.default);
    const chosen = marked < 0 ? 0 : marked;
    choices.forEach((c, i) => { c.default = i === chosen; });
  }
  return { id: raw.id, label, pick: raw.pick, choices };
}

/**
 * dapp.json's `template` block as the platform keeps and answers it, or null
 * when the app is not a template (no block, not an object, or
 * `enabled: false`). Defaults are filled and unknown keys dropped; a part
 * that cannot be read is left out, never the whole block. Never throws.
 */
function normalize(raw) {
  if (!isPlainObject(raw) || raw.enabled === false) return null;
  const options = [];
  if (Array.isArray(raw.options)) {
    const seen = new Set();
    for (const entry of raw.options) {
      const group = normalizeGroup(entry);
      if (!group || seen.has(group.id) || options.length >= MAX_OPTION_GROUPS) continue;
      seen.add(group.id);
      options.push(group);
    }
  }
  const asks = isPlainObject(raw.asks) ? raw.asks : {};
  return {
    enabled: true,
    options,
    asks: { getIn: asks.getIn === true, approval: asks.approval === true },
    organizers: line(raw.organizers, ORGANIZERS_MAX) || DEFAULT_ORGANIZERS,
  };
}

/** What `normalize` could not keep, in words, for the deploy log. Never throws. */
function problems(raw) {
  if (raw == null) return [];
  if (!isPlainObject(raw)) return ['template must be an object'];
  if (raw.enabled === false) return [];
  const said = [];
  if (raw.options != null && !Array.isArray(raw.options)) said.push('template.options must be a list');
  if (Array.isArray(raw.options)) {
    if (raw.options.length > MAX_OPTION_GROUPS) said.push(`template.options holds at most ${MAX_OPTION_GROUPS} groups`);
    raw.options.forEach((entry, i) => {
      const group = normalizeGroup(entry);
      if (!group) { said.push(`template.options[${i}] cannot be read`); return; }
      const given = Array.isArray(entry.choices) ? entry.choices.length : 0;
      if (group.choices.length < given) said.push(`template.options[${i}] lost ${given - group.choices.length} of its choices`);
    });
  }
  if (raw.asks != null && !isPlainObject(raw.asks)) said.push('template.asks must be an object');
  if (raw.organizers != null && !line(raw.organizers, ORGANIZERS_MAX)) {
    said.push(`template.organizers must be 1 to ${ORGANIZERS_MAX} characters`);
  }
  return said;
}

/** The block a row holds (apps.template_block, JSONB or its text), normalized again, or null. */
function blockOf(row) {
  let raw = row ? row.template_block : null;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { raw = null; }
  }
  return normalize(raw);
}

function defaultsOf(group) {
  const marked = group.choices.filter((c) => c.default).map((c) => c.id);
  if (group.pick === 'many') return marked;
  return marked[0] || group.choices[0].id;
}

/**
 * A maker's picks held to a template's block: one entry per option group of
 * the block, keyed by its id. A "many" group's value is its chosen choice
 * ids, in the block's order (it may be empty); a "one" group's is one choice
 * id. Unknown groups and unknown choice ids are dropped; a group that is
 * missing, or whose value is the wrong kind, gets its defaults.
 */
function validPicks(block, picks) {
  const given = isPlainObject(picks) ? picks : {};
  const out = {};
  for (const group of (block && Array.isArray(block.options) ? block.options : [])) {
    const value = Object.prototype.hasOwnProperty.call(given, group.id) ? given[group.id] : undefined;
    if (group.pick === 'many') {
      out[group.id] = Array.isArray(value)
        ? group.choices.filter((c) => value.includes(c.id)).map((c) => c.id)
        : defaultsOf(group);
    } else {
      out[group.id] = typeof value === 'string' && group.choices.some((c) => c.id === value)
        ? value
        : defaultsOf(group);
    }
  }
  return out;
}

function setupError(field, error) {
  return { error, code: 'invalid_template_setup', field };
}

/**
 * The fork route's `template` object against the source's block:
 * `{ setup: { picks, getIn, approval, organizers } }`, or
 * `{ error, code: 'invalid_template_setup', field }` for a 400. A choice the
 * template does not ask is stored as its default whatever was sent.
 * `organizers` is the block's group name, kept beside the choices so the
 * copy writes the same rule even if the template renames it meanwhile.
 */
function parseSetup(block, raw) {
  if (!isPlainObject(raw)) return setupError('template', 'template must be an object');
  const asks = (block && block.asks) || {};
  let getIn = DEFAULT_GET_IN;
  if (asks.getIn && raw.getIn != null) {
    if (!GET_IN.includes(raw.getIn)) return setupError('getIn', `getIn must be one of ${GET_IN.join(', ')}`);
    getIn = raw.getIn;
  }
  let approval = DEFAULT_APPROVAL;
  if (asks.approval && raw.approval != null) {
    if (!APPROVALS.includes(raw.approval)) return setupError('approval', `approval must be one of ${APPROVALS.join(', ')}`);
    approval = raw.approval;
  }
  return { setup: { picks: validPicks(block, raw.picks), getIn, approval, organizers: organizersOf(block) } };
}

/** A stored setup (apps.template_setup, JSONB or its text) as the copy reads it, or null. */
function readSetup(row) {
  let raw = row ? row.template_setup : null;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { raw = null; }
  }
  if (!isPlainObject(raw)) return null;
  return {
    picks: isPlainObject(raw.picks) ? raw.picks : {},
    getIn: GET_IN.includes(raw.getIn) ? raw.getIn : DEFAULT_GET_IN,
    approval: APPROVALS.includes(raw.approval) ? raw.approval : DEFAULT_APPROVAL,
    organizers: line(raw.organizers, ORGANIZERS_MAX) || DEFAULT_ORGANIZERS,
  };
}

function organizersBlock(name) {
  return {
    groups: [{ name, keptByApp: true }],
    rules: [{ group: 'creator', atLeast: 1 }, { group: name, atLeast: 1 }],
  };
}

// The organizers group's name: the block's, unless the approval rules cannot
// hold a group by that name (one of the built-in groups, or longer than a
// group's name may be), in which case the default stands in.
function organizersOf(block) {
  const name = line(block && block.organizers, ORGANIZERS_MAX);
  if (name && name !== DEFAULT_ORGANIZERS) {
    try {
      governanceRules.parseRulesBlock(organizersBlock(name));
      return name;
    } catch (err) {
      if (!(err instanceof governanceRules.RulesError)) throw err;
    }
  }
  return DEFAULT_ORGANIZERS;
}

/**
 * The `governance` block a new version's dapp.json starts with:
 * `organizers` is the maker's yes or one organizer's, the organizers being a
 * group the app itself keeps; `group` is the Group vote preset. `block` is
 * the template's block, or a stored setup, which carries the same
 * `organizers` name.
 */
function governanceBlockFor(block, approval) {
  if (approval === 'group') return { preset: 'group_vote' };
  return organizersBlock(organizersOf(block));
}

/**
 * The same rule as apps.governance_rules stores it, so it holds from the new
 * version's first proposal and its first deploy's reconcile finds nothing to
 * change. A group the app keeps names nobody, so no username is resolved.
 */
function storedGovernanceFor(block, approval) {
  return governanceRules.storedForm(governanceRules.parseRulesBlock(governanceBlockFor(block, approval)));
}

/**
 * The `template` key of the new version's words.json: what was picked, how
 * people get in, the name its maker typed, and the name of the group the app
 * keeps. The app's image carries no dapp.json, so this file is the only place
 * it can read its own name and that group's from. `organizers` is written
 * only when the organizers approve changes; under the group's vote there is
 * no such group, and the app reports none. It is the same name
 * governanceBlockFor writes, so the app and the rule agree on it.
 */
function wordsEntry(setup, name) {
  const entry = { picks: (setup && setup.picks) || {}, getIn: (setup && setup.getIn) || DEFAULT_GET_IN };
  if (typeof name === 'string' && name.trim()) entry.name = name.trim();
  if (setup && setup.approval !== 'group') entry.organizers = organizersOf(setup);
  return entry;
}

module.exports = {
  MAX_OPTION_GROUPS,
  MAX_CHOICES,
  LABEL_MAX,
  NOTE_MAX,
  SWATCH_MAX,
  ORGANIZERS_MAX,
  DEFAULT_ORGANIZERS,
  GET_IN,
  DEFAULT_GET_IN,
  APPROVALS,
  DEFAULT_APPROVAL,
  normalize,
  problems,
  blockOf,
  validPicks,
  parseSetup,
  readSetup,
  governanceBlockFor,
  storedGovernanceFor,
  wordsEntry,
};
