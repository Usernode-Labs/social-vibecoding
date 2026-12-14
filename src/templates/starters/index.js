'use strict';

// The starter modules a new project can seed from. Each exports the same
// shape (id, label, summary, hero, page, script, routes, ensureSql, tables,
// routeNames) so template.js can compose one shared server and page around
// whichever one was chosen. `empty` is the default and is today's starter,
// unchanged.
const starters = [
  require('./empty'),
  require('./social'),
  require('./multimedia'),
  require('./game2d'),
  require('./game3d'),
];

const STARTERS = Object.freeze(Object.fromEntries(starters.map((s) => [s.id, s])));

const TEMPLATE_IDS = Object.freeze(starters.map((s) => s.id));

const TEMPLATE_LABELS = Object.freeze(Object.fromEntries(starters.map((s) => [s.id, s.label])));

module.exports = { STARTERS, TEMPLATE_IDS, TEMPLATE_LABELS };
