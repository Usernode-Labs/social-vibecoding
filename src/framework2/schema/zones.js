'use strict';

// `_homeroom_zones` (B8): the time-zone names a `zone` column accepts, each
// with the canonical name stored in its place. Filled from the server's own
// list (pg_timezone_names) plus tzdata's links (old and alias names, the
// `backward` file among them), shipped with the platform in
// tzdata-links.json rather than read from the image: production's image
// (Debian 13) has no old link names, and some browsers still report them
// (`Asia/Calcutta`). A name is stored as the zone its link names when the
// server knows that zone; a name the server knows whose link goes to an
// `Etc/` zone (`UTC`, `GMT`) is kept as written. A `zone` column is a foreign
// key to this table, so an unknown name is refused, and its trigger stores
// the canonical name. When the server's list changes, the table is filled
// again and the stored names whose canonical name changed are rewritten.

const LINKS_FILE = require('./tzdata-links.json');

/** name → the zone it ends at, chains followed. */
function linkTargets(links = LINKS_FILE.links) {
  const out = new Map();
  for (const name of Object.keys(links)) {
    let target = links[name];
    const seen = new Set([name]);
    while (Object.prototype.hasOwnProperty.call(links, target) && !seen.has(target)) {
      seen.add(target);
      target = links[target];
    }
    out.set(name, target);
  }
  return out;
}

/**
 * Pure: the rows of `_homeroom_zones` for the server's names (`known`).
 * Answers [name, canonical] pairs, sorted by name.
 */
function zoneRows(known, links = LINKS_FILE.links) {
  const names = new Set(known);
  const targets = linkTargets(links);
  const rows = new Map();
  for (const name of names) {
    const target = targets.get(name);
    const keep = !target || !names.has(target) || (target.startsWith('Etc/'));
    rows.set(name, keep ? name : target);
  }
  for (const [name, target] of targets) {
    if (!names.has(name) && names.has(target)) rows.set(name, target);
  }
  return [...rows.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

module.exports = { LINKS: LINKS_FILE, linkTargets, zoneRows };
