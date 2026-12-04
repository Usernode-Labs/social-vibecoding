'use strict';

// Every demo scenario the platform can provision copies of, by id
// (services/demo-accounts/README.md). To add a demo account with a
// different app: add a folder beside ./volunteer-sheet with an index.js of
// the same shape, list it here, and point a demo door at its id from
// Admin › Demo accounts. Nothing else changes.

const fs = require('node:fs');
const path = require('node:path');

const SCENARIOS = Object.freeze([
  require('./volunteer-sheet'),
]);

const byId = new Map(SCENARIOS.map((s) => [s.id, s]));

/** The scenario with this id, or null. */
function scenarioOf(id) {
  return byId.get(String(id || '')) || null;
}

/** The open change's patch, read from the scenario's own folder. */
function patchOf(scenario) {
  const name = scenario && scenario.openChange && scenario.openChange.patch;
  if (!name || path.basename(name) !== name) return null;
  return fs.readFileSync(path.join(__dirname, scenario.id, name), 'utf8');
}

/**
 * The problems with a scenario's definition, as sentences; [] when it can
 * be provisioned. The test suite runs every scenario through this, so a
 * broken one fails there rather than on a provision.
 */
function problemsOf(scenario, { templateIds = null, presets = null } = {}) {
  const out = [];
  const s = scenario || {};
  if (!/^[a-z][a-z0-9-]{1,39}$/.test(String(s.id || ''))) out.push('id must be lowercase letters, digits and dashes');
  if (!s.presenter || !s.presenter.handle || !s.presenter.displayName) out.push('presenter needs a handle and a display name');
  if (!s.app || !s.app.name) out.push('app needs a name');
  if (s.app && templateIds && !templateIds.includes(s.app.template)) out.push(`app.template "${s.app && s.app.template}" is not a starter`);
  if (s.app && s.app.governance && presets && !presets.includes(s.app.governance.preset)) out.push(`governance preset "${s.app.governance.preset}" is unknown`);
  const keys = new Set((s.cast || []).map((c) => c.key));
  if (!keys.size) out.push('cast is empty');
  const known = (k) => k === 'presenter' || keys.has(k);
  const handleRe = /^[a-z][a-z0-9_]{1,15}$/;
  if (s.presenter && !handleRe.test(String(s.presenter.handle || ''))) out.push('presenter.handle must be 2-16 lowercase letters, digits or underscores');
  for (const c of s.cast || []) {
    if (!c.key || !handleRe.test(String(c.handle || '')) || !c.displayName) out.push(`cast member "${c.key}" needs a key, a short handle and a display name`);
  }
  for (const m of s.chat || []) {
    if (!keys.has(m.by)) out.push(`chat line by unknown "${m.by}"`);
    for (const r of m.replies || []) if (!keys.has(r.by)) out.push(`reply by unknown "${r.by}"`);
  }
  for (const c of s.pastChanges || []) {
    if (!keys.has(c.by)) out.push(`past change by unknown "${c.by}"`);
    for (const v of [...(c.yes || []), ...(c.no || [])]) if (!known(v)) out.push(`past change vote by unknown "${v}"`);
  }
  if (s.seedApp != null && typeof s.seedApp !== 'function') out.push('seedApp must be a function');
  if (s.timeZone) {
    try { new Intl.DateTimeFormat('en-US', { timeZone: s.timeZone }); } catch { out.push(`timeZone "${s.timeZone}" is unknown`); }
  }
  for (const e of (s.appData && s.appData.events) || []) {
    if (e.by && !keys.has(e.by)) out.push(`event made by unknown "${e.by}"`);
    for (const slot of e.slots || []) for (const k of slot.on || []) if (!known(k)) out.push(`sign-up by unknown "${k}"`);
  }
  const oc = s.openChange;
  if (oc) {
    if (!oc.title || !oc.summary) out.push('open change needs a title and a summary');
    if (!keys.has(oc.by)) out.push(`open change by unknown "${oc.by}"`);
    for (const v of oc.yes || []) if (!known(v)) out.push(`open change vote by unknown "${v}"`);
    try { if (!patchOf(s)) out.push('open change has no patch'); } catch { out.push('open change patch is missing'); }
  }
  return out;
}

module.exports = { SCENARIOS, scenarioOf, patchOf, problemsOf };
