'use strict';

// #7838: the optional "Create plan" step on the make screen. Before a maker
// presses Make it, they can ask Homeroom bot for suggested options in five
// groups, pick any of them or add their own words, then review and edit a
// five-part roadmap.
//
// The route and the screen keep this side pure and defensive: model output is
// normalized and validated here, and anything partial, declined or unusable
// becomes null so the screen can fall back to its fixed translated list.

// Matches services/homeroom-bot-dm.js MAX_BRIEF_CHARS, kept here so this
// module has no dependency on the DM service.
const MAX_BRIEF_CHARS = 4000;

const GROUP_ORDER = Object.freeze(['purpose', 'audience', 'features', 'look', 'ideas']);
const PREVIEW_KINDS = Object.freeze([
  'map', 'notes', 'people', 'person', 'pin', 'list', 'dots', 'lines', 'star', 'guide',
]);
const MIN_OPTIONS = 3;
const MAX_OPTIONS = 5;
const LABEL_MAX = 80;
const PICKS_MAX = 20;
const OWN_MAX = 500;
const SECTION_KEYS = Object.freeze(['scope', 'features', 'look', 'order', 'outcome']);
const SECTION_MAX = 320;
const PLAN_MAX = 2000;

const CONFIRMED_HEAD = 'Confirmed plan:\n';

function cleanLabel(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim().slice(0, LABEL_MAX).trim();
}

function cleanPicks(picks) {
  const list = Array.isArray(picks) ? picks : [];
  const out = [];
  for (const item of list) {
    const label = cleanLabel(item);
    if (!label || out.includes(label)) continue;
    out.push(label);
    if (out.length >= PICKS_MAX) break;
  }
  return out;
}

function cleanOwn(own) {
  if (typeof own !== 'string') return '';
  return own.trim().slice(0, OWN_MAX);
}

function cleanBrief(brief) {
  if (typeof brief !== 'string') return '';
  const text = brief.replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').trim();
  return text ? text.slice(0, MAX_BRIEF_CHARS) : '';
}

/**
 * The model's suggestions as the route answers them, in the fixed group
 * order, or null when any group is missing, out of bounds or holds an
 * unknown preview kind. Pure.
 */
function normalizeSuggestions(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = [];
  for (const key of GROUP_ORDER) {
    const list = raw[key];
    if (!Array.isArray(list) || list.length < MIN_OPTIONS || list.length > MAX_OPTIONS) return null;
    const options = [];
    for (const item of list) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
      const label = cleanLabel(item.label);
      const preview = typeof item.preview === 'string' && PREVIEW_KINDS.includes(item.preview) ? item.preview : null;
      if (!label || !preview) return null;
      options.push({ label, preview });
    }
    out.push({ key, options });
  }
  return out;
}

/**
 * The model's roadmap as five plain-text sections, or null when any section
 * is missing or empty. Each section is capped at SECTION_MAX characters. Pure.
 */
function normalizeRoadmap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const key of SECTION_KEYS) {
    if (typeof raw[key] !== 'string') return null;
    const value = raw[key].replace(/\r\n?/g, '\n').trim();
    if (!value) return null;
    out[key] = value.slice(0, SECTION_MAX).trim();
  }
  return out;
}

/**
 * Ask the model for the five groups of suggestions. Never throws: every
 * failure returns `{ suggestions: null }`, and the screen then shows its
 * fixed translated options.
 */
async function requestSuggestions({ brief, llm = require('./llm'), telemetryContext } = {}) {
  const text = cleanBrief(brief);
  if (!text) return { suggestions: null, usage: null, model: null };
  try {
    const out = await llm.generatePlanSuggestions({ brief: text, telemetryContext });
    return {
      suggestions: normalizeSuggestions(out && out.suggestions),
      usage: (out && out.usage) || null,
      model: (out && out.model) || null,
    };
  } catch {
    return { suggestions: null, usage: null, model: null };
  }
}

/**
 * Ask the model for the five-part roadmap from the idea, chosen labels and
 * own words. Never throws: `{ sections: null }` on every failure.
 */
async function requestRoadmap({ brief, picks, own, llm = require('./llm'), telemetryContext } = {}) {
  const text = cleanBrief(brief);
  if (!text) return { sections: null, usage: null, model: null };
  try {
    const out = await llm.generatePlanRoadmap({
      brief: text,
      picks: cleanPicks(picks),
      own: cleanOwn(own),
      telemetryContext,
    });
    return {
      sections: normalizeRoadmap(out && out.sections),
      usage: (out && out.usage) || null,
      model: (out && out.model) || null,
    };
  } catch {
    return { sections: null, usage: null, model: null };
  }
}

/**
 * The brief a confirmed plan is folded into. The plan is kept whole and the
 * idea is clipped so the result stays within MAX_BRIEF_CHARS. An absent or
 * empty plan returns the original brief unchanged. Pure.
 */
function composeConfirmedBrief(brief, plan) {
  const cleanPlan = typeof plan === 'string' ? plan.trim() : '';
  if (!cleanPlan) return brief;
  const tail = `${CONFIRMED_HEAD}${cleanPlan}`;
  const idea = typeof brief === 'string' ? brief.trim() : '';
  if (!idea) return tail.slice(0, MAX_BRIEF_CHARS);
  if (tail.length >= MAX_BRIEF_CHARS) return tail;
  const sep = '\n\n';
  const room = MAX_BRIEF_CHARS - tail.length - sep.length;
  if (idea.length <= room) return `${idea}${sep}${tail}`;
  if (room <= 0) return tail;
  const cut = idea.slice(0, room).trimEnd();
  return cut ? `${cut}${sep}${tail}` : tail;
}

module.exports = {
  MAX_BRIEF_CHARS,
  GROUP_ORDER,
  PREVIEW_KINDS,
  MIN_OPTIONS,
  MAX_OPTIONS,
  LABEL_MAX,
  PICKS_MAX,
  OWN_MAX,
  SECTION_KEYS,
  SECTION_MAX,
  PLAN_MAX,
  normalizeSuggestions,
  normalizeRoadmap,
  cleanPicks,
  cleanOwn,
  requestSuggestions,
  requestRoadmap,
  composeConfirmedBrief,
};
