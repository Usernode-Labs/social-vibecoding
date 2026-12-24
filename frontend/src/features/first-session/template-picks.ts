/**
 * MAKING YOUR OWN FROM A TEMPLATE: the block, the picks and the three answers.
 *
 * An app can say it is a TEMPLATE in its dapp.json (`template`, read by the
 * server's `readTemplate`). Its "Use as template" opens the make screen in
 * from-template mode (./make.tsx, ./make-template.tsx), which makes a version
 * of the app through POST /api/apps/:slug/fork with three answers written
 * into the new version: what it starts with (`picks`), who can get in
 * (`getIn`) and who approves changes (`approval`).
 *
 * Everything here is pure, so tests/template-picks.test.js runs it:
 *
 *   - `readTemplateBlock` reads the block GET /api/apps/:slug answers as
 *     `template`. The server has already normalised it; this reads it by the
 *     same rules all the same, so a part that is not as agreed is dropped
 *     here too and never reaches a render.
 *   - `validPicks` is the client's mirror of the server's rule for picks:
 *     unknown groups and unknown choices are dropped, a missing group gets
 *     its defaults, and a "many" group may be empty.
 *   - `startingPicks` is where the make screen starts: what the template's
 *     demo reported while it was open (the shell keeps it in localStorage
 *     under `hr:template-picks:<slug>`), held to the block, else the block's
 *     defaults.
 *   - `picksLine` says the picks in one line ("8 tools, Porch look"), each
 *     part a whole catalog message and the joiner one too.
 */

import { listText, t as translate } from '../../lib/i18n/runtime';
import { readSuggested, type SuggestedApp } from '../shelf/model';

/** A choice's colours, for the small square on its tile: one or two, each `#RRGGBB`. */
export type Swatch = readonly [string] | readonly [string, string];
export type TemplateChoice = { id: string; label: string; note?: string; swatch?: Swatch; default?: boolean };
export type TemplateGroup = { id: string; label: string; pick: 'many' | 'one'; choices: TemplateChoice[] };
export type TemplateBlock = {
  enabled: true;
  options: TemplateGroup[];
  asks: { getIn: boolean; approval: boolean };
  /** The name of the group the app keeps for its organizers, when it names one. */
  organizers?: string;
};

/** A "many" group's value is its choice ids; a "one" group's is one choice id. */
export type Picks = Record<string, string | string[]>;

/** Who can get in: anyone with the link, ask first, or ask first and listed on Homeroom. */
export const GET_IN_KEYS = ['link', 'ask', 'listed'] as const;
export type GetIn = (typeof GET_IN_KEYS)[number];
export const DEFAULT_GET_IN: GetIn = 'link';

/** Who approves a change: the maker and the organizers, or a vote of the whole group. */
export const APPROVAL_KEYS = ['organizers', 'group'] as const;
export type Approval = (typeof APPROVAL_KEYS)[number];
export const DEFAULT_APPROVAL: Approval = 'organizers';

/** The block's limits, as the server enforces them. */
export const MAX_GROUPS = 4;
export const MAX_CHOICES = 12;
export const MAX_LABEL = 40;
export const MAX_NOTE = 80;
const ID = /^[a-z0-9-]{1,32}$/;

/** The shortest name the route takes, and the longest (the fork dialog's own limits). */
export const NAME_MIN = 3;
export const NAME_MAX = 64;

function plain(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function label(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.trim();
  return clean && clean.length <= max ? clean : null;
}

const COLOUR = /^#[0-9a-fA-F]{6}$/;

/**
 * A choice's swatch as the contract has it: a list of one or two `#RRGGBB`
 * colours. Anything else (another shape, a third colour, a colour written
 * any other way) is no swatch at all, so nothing but a checked colour ever
 * reaches a style.
 */
export function readSwatch(raw: unknown): Swatch | null {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 2) return null;
  if (!raw.every((c) => typeof c === 'string' && COLOUR.test(c))) return null;
  return raw.length === 1 ? [raw[0]] : [raw[0], raw[1]];
}

/**
 * The swatch as a CSS background: one colour solid, two split on a 135
 * degree diagonal, the first taking 60%. The colours are the template's
 * data, so this is an inline style, never a class. Pure.
 */
export function swatchBackground(swatch: Swatch): string {
  const [first, second] = swatch;
  return second ? `linear-gradient(135deg, ${first} 0 60%, ${second} 60% 100%)` : first;
}

function readChoices(raw: unknown): TemplateChoice[] {
  if (!Array.isArray(raw)) return [];
  const choices: TemplateChoice[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (choices.length >= MAX_CHOICES) break;
    const c = plain(entry);
    const name = c ? label(c.label, MAX_LABEL) : null;
    if (!c || typeof c.id !== 'string' || !ID.test(c.id) || seen.has(c.id) || !name) continue;
    seen.add(c.id);
    const note = label(c.note, MAX_NOTE);
    const swatch = readSwatch(c.swatch);
    choices.push({ id: c.id, label: name, ...(note ? { note } : {}), ...(swatch ? { swatch } : {}), ...(c.default === true ? { default: true } : {}) });
  }
  return choices;
}

/**
 * The template block, or null for an app that is not a template (no block,
 * or `enabled: false`). A malformed part is dropped, never the whole block.
 */
export function readTemplateBlock(raw: unknown): TemplateBlock | null {
  const block = plain(raw);
  if (!block || block.enabled === false) return null;
  const options: TemplateGroup[] = [];
  const seen = new Set<string>();
  for (const entry of Array.isArray(block.options) ? block.options : []) {
    if (options.length >= MAX_GROUPS) break;
    const g = plain(entry);
    const name = g ? label(g.label, MAX_LABEL) : null;
    if (!g || typeof g.id !== 'string' || !ID.test(g.id) || seen.has(g.id) || !name) continue;
    if (g.pick !== 'many' && g.pick !== 'one') continue;
    const choices = readChoices(g.choices);
    if (!choices.length) continue;
    seen.add(g.id);
    options.push({ id: g.id, label: name, pick: g.pick, choices });
  }
  const asks = plain(block.asks);
  const organizers = label(block.organizers, MAX_LABEL);
  return {
    enabled: true,
    options,
    asks: { getIn: asks?.getIn === true, approval: asks?.approval === true },
    ...(organizers ? { organizers } : {}),
  };
}

/** A group's own defaults: every choice marked so, or, for a "one" group with none, its first. */
function groupDefault(group: TemplateGroup): string | string[] {
  if (group.pick === 'many') return group.choices.filter((c) => c.default).map((c) => c.id);
  return (group.choices.find((c) => c.default) || group.choices[0]).id;
}

/** What the template starts with when nothing was picked. */
export function defaultPicks(block: TemplateBlock): Picks {
  const picks: Picks = {};
  for (const group of block.options) picks[group.id] = groupDefault(group);
  return picks;
}

/**
 * Picks held to a block, as the server holds them: an unknown group or
 * choice is dropped, a missing group (or one whose value is the wrong kind)
 * gets its defaults, and a "many" group may be empty. A "many" group's ids
 * come back in the block's own order, each once.
 */
export function validPicks(block: TemplateBlock, raw: unknown): Picks {
  const given = plain(raw) || {};
  const picks: Picks = {};
  for (const group of block.options) {
    const value = Object.prototype.hasOwnProperty.call(given, group.id) ? given[group.id] : undefined;
    if (group.pick === 'many') {
      picks[group.id] = Array.isArray(value)
        ? group.choices.filter((c) => value.includes(c.id)).map((c) => c.id)
        : groupDefault(group);
    } else {
      picks[group.id] = typeof value === 'string' && group.choices.some((c) => c.id === value)
        ? value
        : groupDefault(group);
    }
  }
  return picks;
}

/** Where the shell keeps what a template's demo reported (the bridge's `usernode.template.setPicks`). */
export function picksKey(slug: string): string {
  return `hr:template-picks:${slug}`;
}

/** What is kept for `slug`, as it was parsed, or null. Never throws. */
export function readStoredPicks(slug: string, storage?: Pick<Storage, 'getItem'> | null): unknown {
  try {
    const store = storage === undefined ? window.localStorage : storage;
    const kept = store ? store.getItem(picksKey(slug)) : null;
    return kept ? JSON.parse(kept) : null;
  } catch {
    return null;
  }
}

/**
 * Where the make screen starts: the demo's picks held to the block, else the
 * block's defaults. `fromDemo` says whether anything kept named one of the
 * block's groups, which is what the Starts with sheet's first line tells them.
 */
export function startingPicks(block: TemplateBlock, stored: unknown): { picks: Picks; fromDemo: boolean } {
  const kept = plain(stored);
  const fromDemo = !!kept && block.options.some((g) => Object.prototype.hasOwnProperty.call(kept, g.id));
  return { picks: fromDemo ? validPicks(block, kept) : defaultPicks(block), fromDemo };
}

/**
 * One group's picks, as the Starts with line says them:
 *   count  a "many" group with several switched on ("8 tools");
 *   named  a "many" group with one switched on, by its own name ("Polls"):
 *          the group's label is the template's own word and has no singular;
 *   none   a "many" group with nothing switched on ("no tools");
 *   one    a "one" group's choice ("Porch look").
 * The group's label is lowercased: it stands inside a line here.
 */
export type PicksPart =
  | { kind: 'count'; count: number; label: string }
  | { kind: 'named'; label: string }
  | { kind: 'none'; label: string }
  | { kind: 'one'; choice: string; label: string };

export function picksParts(block: TemplateBlock, picks: Picks): PicksPart[] {
  const held = validPicks(block, picks);
  return block.options.map((group): PicksPart => {
    const within = group.label.toLowerCase();
    const value = held[group.id];
    if (group.pick === 'one') {
      const choice = group.choices.find((c) => c.id === value) || group.choices[0];
      return { kind: 'one', choice: choice.label, label: within };
    }
    const on = group.choices.filter((c) => (value as string[]).includes(c.id));
    if (!on.length) return { kind: 'none', label: within };
    if (on.length === 1) return { kind: 'named', label: on[0].label };
    return { kind: 'count', count: on.length, label: within };
  });
}

/** One part in words: a whole message each, so a language orders it its own way. */
export function partText(part: PicksPart): string {
  if (part.kind === 'count') return translate('onboarding:firstSession.template.picks.count', { count: part.count, label: part.label });
  if (part.kind === 'none') return translate('onboarding:firstSession.template.picks.none', { label: part.label });
  if (part.kind === 'one') return translate('onboarding:firstSession.template.picks.one', { choice: part.choice, label: part.label });
  return part.label;
}

/** The picks in one line ("8 tools, Porch look"), or '' for a template with no options. */
export function picksLine(block: TemplateBlock, picks: Picks): string {
  return listText(picksParts(block, picks).map(partText));
}

/**
 * The `template` object Make it sends: the picks held to the block, and the
 * two answers. One the template does not ask goes as its default, which is
 * what the server stores for it either way.
 */
export function templateSetup(
  block: TemplateBlock,
  answers: { picks: Picks; getIn: GetIn; approval: Approval },
): { picks: Picks; getIn: GetIn; approval: Approval } {
  return {
    picks: validPicks(block, answers.picks),
    getIn: block.asks.getIn && GET_IN_KEYS.includes(answers.getIn) ? answers.getIn : DEFAULT_GET_IN,
    approval: block.asks.approval && APPROVAL_KEYS.includes(answers.approval) ? answers.approval : DEFAULT_APPROVAL,
  };
}

/** The app a make screen was opened from: "Use as template" hands in its slug and its name. */
export type TemplateSource = { slug: string; name: string };

/**
 * What App.showCreateModal's `template` may be: a slug as Homeroom writes
 * them and, when it is a string, the name to say until the app is read.
 * Null for anything else, and the ordinary make screen opens.
 */
export function templateSource(raw: unknown): TemplateSource | null {
  const given = plain(raw);
  if (!given || typeof given.slug !== 'string' || !/^[a-z0-9][a-z0-9-]{0,99}$/.test(given.slug)) return null;
  const name = typeof given.name === 'string' ? given.name.trim().slice(0, NAME_MAX) : '';
  return { slug: given.slug, name };
}

/** The template as the make screen holds it once the app is read. */
export type TemplateFrom = {
  block: TemplateBlock;
  /** The app's own name, when it has one that is not its slug. */
  name: string | null;
  /** Its icon, for the new version's card until its own is read: an image on this origin, or an emoji. */
  iconUrl: string | null;
  iconEmoji: string | null;
  /** The other templates it suggests, when it suggests any (../shelf/goes-well.tsx). */
  suggested?: SuggestedApp[];
};

/** An icon image's address, only when it is a path on this origin. */
function ownPath(value: unknown): string | null {
  return typeof value === 'string' && /^\/[^/\\]/.test(value) ? value : null;
}

/**
 * The template in GET /api/apps/:slug's answer (`{ app }`, its `template`
 * the normalised block), or null when the answer names no app or the app is
 * not a template.
 */
export function templateOf(body: unknown): TemplateFrom | null {
  const app = plain(plain(body)?.app);
  if (!app) return null;
  const block = readTemplateBlock(app.template);
  if (!block) return null;
  const name = typeof app.name === 'string' && app.name.trim() && app.name !== app.slug ? app.name.trim() : null;
  const emoji = typeof app.icon_emoji === 'string' && app.icon_emoji.trim() ? app.icon_emoji : null;
  const suggested = readSuggested(app.goes_well_with);
  return { block, name, iconUrl: ownPath(app.icon_url), iconEmoji: emoji, ...(suggested.length ? { suggested } : {}) };
}
