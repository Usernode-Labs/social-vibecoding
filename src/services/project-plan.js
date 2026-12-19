'use strict';

/**
 * #7838: the Create plan step on "What do you want to make?".
 *
 * Two helper calls and their pure fallbacks:
 *   - suggestOptions: short suggestions for a new app's plan in five groups
 *     (what it's for, who it's for, core features, look and feel, and ideas
 *     the maker may not have thought of), from the idea and its name.
 *   - writeRoadmap: the picks the maker kept and their own words turned into
 *     an editable roadmap (scope, core features, look, build order, result).
 *
 * Neither call throws: with no AI (a test copy, staging), the model off, a
 * short outage or an unusable reply, options fall back to null (the screen
 * draws its own translated fixed list) and the roadmap is written from the
 * picks (roadmapFromPicks). The confirmed roadmap is stored with the project
 * as the tail of its brief and as its first version's ready early plan
 * (confirmedPlan), so Homeroom bot builds straight from it.
 */

const GROUPS = Object.freeze(['purpose', 'audience', 'features', 'look', 'ideas']);
const MAX_BRIEF_CHARS = 4000;
const OPTION_MAX_CHARS = 60;
const FEATURE_MAX_CHARS = 160;
const PICK_MAX = 12;

function cleanLine(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim().slice(0, max).trim();
}

function cleanBlock(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').trim().slice(0, max).trim();
}

function uniqueStrings(value, maxCount, maxChars, { lines = false } = {}) {
  const list = Array.isArray(value)
    ? value
    : lines && typeof value === 'string'
      ? value.split('\n')
      : [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const text = cleanLine(item, maxChars);
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length >= maxCount) break;
  }
  return out;
}

/** The five option groups, each a list of short unique strings (ideas at most 4). */
function normalizeOptions(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};
  for (const group of GROUPS) {
    out[group] = uniqueStrings(src[group], group === 'ideas' ? 4 : 6, OPTION_MAX_CHARS);
  }
  return out;
}

/** What the maker picked, per group, normalized the same way. */
function normalizePicks(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};
  for (const group of GROUPS) {
    out[group] = uniqueStrings(src[group], PICK_MAX, OPTION_MAX_CHARS);
  }
  return out;
}

function emptyRoadmap() {
  return { scope: '', features: [], look: '', steps: [], result: '' };
}

/**
 * The roadmap, cleaned and capped; null when every part is empty.
 * scope <= 600, features <= 10 x 160, look <= 400, steps <= 8 x 160,
 * result <= 400.
 */
function normalizeRoadmap(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const roadmap = {
    scope: cleanBlock(src.scope, 600),
    features: uniqueStrings(src.features, 10, FEATURE_MAX_CHARS, { lines: true }),
    look: cleanBlock(src.look, 400),
    steps: uniqueStrings(src.steps, 8, FEATURE_MAX_CHARS, { lines: true }),
    result: cleanBlock(src.result, 400),
  };
  if (!roadmap.scope && !roadmap.features.length && !roadmap.look && !roadmap.steps.length && !roadmap.result) return null;
  return roadmap;
}

/**
 * The fallback roadmap: written from the idea, the picks and the maker's own
 * words alone, with no model. Always returns a roadmap shape (possibly with
 * empty parts when nothing was said at all).
 */
function roadmapFromPicks({ brief, picks, own } = {}) {
  const idea = cleanLine(brief, 600);
  const p = normalizePicks(picks);
  const ownLines = typeof own === 'string'
    ? own.split(/\r?\n/).map((line) => cleanLine(line, FEATURE_MAX_CHARS)).filter(Boolean)
    : [];
  const first = idea ? ((idea.match(/^.+?[.!?](?=\s|$)/) || [idea])[0]).trim().slice(0, 240) : '';
  const scope = [
    first,
    p.purpose.length ? `What it's for: ${p.purpose.join(', ')}.` : '',
    p.audience.length ? `Who it's for: ${p.audience.join(', ')}.` : '',
  ].filter(Boolean).join(' ').slice(0, 600);
  const features = uniqueStrings([...p.features, ...p.ideas, ...ownLines], 10, FEATURE_MAX_CHARS);
  const look = p.look.join(', ').slice(0, 400);
  const steps = features.slice(0, 8);
  let result = '';
  if (features.length) result = `An app with ${features.slice(0, 3).join(', ')}.`;
  else if (p.purpose.length) {
    const purpose = p.purpose[0].replace(/^([A-Z])(?=[a-z])/, (c) => c.toLowerCase());
    result = `An app to ${purpose}.`;
  } else if (p.audience.length) result = `An app for ${p.audience[0]}.`;
  else if (first) result = first;
  return {
    scope,
    features,
    look,
    steps,
    result: cleanBlock(result, 400),
  };
}

/** The roadmap as plain text, for the brief and the build note. */
function roadmapText(roadmap) {
  const r = normalizeRoadmap(roadmap);
  if (!r) return '';
  const sections = [];
  if (r.scope) sections.push(`Scope: ${r.scope}`);
  if (r.features.length) sections.push(`Core features:\n${r.features.map((f) => `- ${f}`).join('\n')}`);
  if (r.look) sections.push(`Look and feel: ${r.look}`);
  if (r.steps.length) sections.push(`Build order:\n${r.steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}`);
  if (r.result) sections.push(`What you'll have: ${r.result}`);
  return sections.join('\n\n');
}

/** The idea first, then the plan its maker confirmed, cut to the brief's ceiling. */
function planBrief(brief, roadmap) {
  const idea = cleanBlock(brief, MAX_BRIEF_CHARS);
  const text = roadmapText(roadmap);
  if (!text) return idea;
  const marker = '\n\nThe plan its maker confirmed:\n';
  if (!idea) return `The plan its maker confirmed:\n${text}`.slice(0, MAX_BRIEF_CHARS);
  const room = MAX_BRIEF_CHARS - idea.length - marker.length;
  if (room <= 0) return idea.slice(0, MAX_BRIEF_CHARS);
  return `${idea}${marker}${text.slice(0, room)}`.slice(0, MAX_BRIEF_CHARS);
}

/**
 * The ready early plan written with a project made from a confirmed roadmap:
 * shaped like designPlan, asking none of the bot's own questions, so the bot
 * builds straight from the plan (first-version-plan.js runEarlyPlan skips a
 * row that is already ready).
 */
function confirmedPlan(roadmap) {
  const r = normalizeRoadmap(roadmap);
  const bullets = r && (r.features.length ? r.features : r.steps).length
    ? (r.features.length ? r.features : r.steps).slice(0, 10)
    : r && r.scope ? [r.scope.slice(0, 160)] : ['Build the first version from the plan its maker confirmed'];
  const text = r ? roadmapText(r) : '';
  return {
    bullets,
    questions: [],
    buildNote: `The first version is built from the plan its maker confirmed:${text ? `\n\n${text}` : ''}`,
    model: null,
    fromPlan: true,
  };
}

function llmOff(llm) {
  return typeof llm?.isEnabled === 'function' && !llm.isEnabled();
}

/**
 * Suggestions for the plan, from the idea. Resolves
 * { options, source, usage, model }: options is null with source 'fallback'
 * when AI is off or the call fails (the client draws its fixed, translated
 * list); a model reply that declines the idea comes back as empty arrays with
 * source 'model'. Never throws.
 */
async function suggestOptions({ name = '', brief, deps = {} } = {}) {
  const text = cleanBlock(brief, MAX_BRIEF_CHARS);
  if (!text) return { options: null, source: 'fallback', usage: null, model: null };
  const llm = deps.llm || require('./llm');
  if (llmOff(llm)) return { options: null, source: 'fallback', usage: null, model: null };
  try {
    const out = await llm.generatePlanOptions({ name: cleanLine(name, 120), brief: text });
    if (out && out.options && typeof out.options === 'object') {
      return { options: normalizeOptions(out.options), source: 'model', usage: out.usage || null, model: out.model || null };
    }
  } catch {
    // Any failure is the fixed list.
  }
  return { options: null, source: 'fallback', usage: null, model: null };
}

/**
 * The roadmap from the idea, picks and own words. Resolves
 * { roadmap, source, usage, model }: roadmap is null when the model sent an
 * empty plan (declining the idea); fallback writes it from the picks. Never
 * throws.
 */
async function writeRoadmap({ name = '', brief, picks, own = '', deps = {} } = {}) {
  const text = cleanBlock(brief, MAX_BRIEF_CHARS);
  const cleanPicks = normalizePicks(picks);
  const ownText = cleanBlock(own, 2000);
  const fromPicks = () => ({
    roadmap: roadmapFromPicks({ brief: text, picks: cleanPicks, own: ownText }),
    source: 'fallback',
    usage: null,
    model: null,
  });
  if (!text) return fromPicks();
  const llm = deps.llm || require('./llm');
  if (llmOff(llm)) return fromPicks();
  try {
    const out = await llm.generatePlanRoadmap({
      name: cleanLine(name, 120),
      brief: text,
      picks: cleanPicks,
      own: ownText,
    });
    if (out && Object.hasOwn(out, 'roadmap')) {
      return { roadmap: normalizeRoadmap(out.roadmap), source: 'model', usage: out.usage || null, model: out.model || null };
    }
  } catch {
    // Any failure: written from the picks.
  }
  return fromPicks();
}

module.exports = {
  GROUPS,
  MAX_BRIEF_CHARS,
  normalizeOptions,
  normalizePicks,
  normalizeRoadmap,
  roadmapFromPicks,
  roadmapText,
  planBrief,
  confirmedPlan,
  emptyRoadmap,
  suggestOptions,
  writeRoadmap,
};
