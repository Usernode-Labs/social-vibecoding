'use strict';

// A running app on the before/after copies, by name (#7525).
//
// Homeroom's own copies are throwaway databases: another project's app does
// not run there, so `/app/<that project>` shows "App not available" on both
// sides and a change seen around a running app (the bar, the frame, the side
// menu beside it) could not be shot. Every Homeroom run does start one app
// of its own, the hosted-app fixture "Homeroom shots app"
// (shots-fixtures.installHostedAppFixture), at a slug that changes with each
// run. An author cannot know that slug, so a declared change names it by the
// reserved start path `/app/@shots-app`, and the run puts the real path in
// the brief before the agent starts. The agent never decides on its own that
// another app stands in for the one a change names: a missing app is a
// reason to skip, not to substitute.

const { HOSTED_APP_PROFILE, hostedAppSlug } = require('../../worker/shots-hosted-app-contract');

const SHOTS_APP_REF = '/app/@shots-app';
const SHOTS_APP_NAME = 'Homeroom shots app';
// The fixture is installed for the member, the persona every Homeroom run
// signs in; the others' sign-in and catalog are not checked against it.
const SHOTS_APP_PERSONAS = new Set(['member']);

// `/app/@shots-app`, alone or with a query; or `/app/@shots-app/full` with a
// plain inner path made of safe segments, with a query at most. Nothing else
// after it: a deeper path can normalise to another app
// (`/app/@shots-app/../other`) and a hash wins over the path in Homeroom's
// router (`#settings` opens Settings), so either would open something other
// than the run's app. The inner form opens the same app on one of its pages.
const REF_RE = /^\/app\/@shots-app(?:\?[^#]*)?$/;
const SHOTS_APP_FULL = `${SHOTS_APP_REF}/full`;
const INNER_REF_RE = /^\/app\/@shots-app\/full((?:\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)*)(?:\?([^#]*))?$/;
const INNER_PATH_MAX = 512;
const INNER_SEGMENT_RE = /^[A-Za-z0-9_~-][A-Za-z0-9._~-]*$/;
const SHOTS_APP_REF_REASON = `Only "${SHOTS_APP_REF}", or "${SHOTS_APP_FULL}/<page>" for one of its pages, `
  + 'with a query at most, opens the shots app.';

// Parses a valid reserved path: `{ inner, query, innerForm }`, where `inner`
// is '' for the app's home page and starts with '/' otherwise. Returns null
// for anything else.
function parseShotsAppRef(path) {
  if (typeof path !== 'string') return null;
  if (REF_RE.test(path)) {
    return { inner: '', query: path.slice(SHOTS_APP_REF.length), innerForm: false };
  }
  const match = INNER_REF_RE.exec(path);
  if (!match) return null;
  const inner = match[1] || '';
  if (inner.length > INNER_PATH_MAX) return null;
  for (const segment of inner.split('/').slice(1)) {
    if (segment === '.' || segment === '..' || !INNER_SEGMENT_RE.test(segment)) return null;
  }
  const query = match[2] === undefined ? null : match[2];
  if (query !== null && new URLSearchParams(query).has('path')) return null;
  return { inner, query, innerForm: true };
}

function isShotsAppRef(path) {
  return parseShotsAppRef(path) !== null;
}

// The suffix to put after the fixture's path: unchanged for the bare form,
// and the router's `/full?path=<inner>` form for an inner page.
function refTarget(declared) {
  const parsed = parseShotsAppRef(declared);
  if (!parsed) return null;
  if (!parsed.innerForm) return parsed.query;
  const parts = [];
  if (parsed.query) parts.push(parsed.query);
  if (parsed.inner) parts.push(`path=${encodeURIComponent(parsed.inner)}`);
  return `/full${parts.length ? `?${parts.join('&')}` : ''}`;
}

// Anything that starts like the reserved path, valid or not: an author who
// wrote one meant the run's app, and is told when it is not one.
function namesShotsApp(path) {
  return typeof path === 'string' && path.startsWith(SHOTS_APP_REF)
    && (path.length === SHOTS_APP_REF.length || /^[/?#]/.test(path.slice(SHOTS_APP_REF.length)));
}

// This run's fixture: its profile, at the path its run id gives
// (shots-hosted-app-contract.hostedAppSlug), never another run's.
function hostedFixture(availableFixtures, runId) {
  let expected;
  try { expected = `/app/${hostedAppSlug(runId)}`; } catch { return null; }
  return (Array.isArray(availableFixtures) ? availableFixtures : [])
    .find((fixture) => fixture && fixture.id === HOSTED_APP_PROFILE && fixture.path === expected) || null;
}

function unavailable(declaredStartPath, reason) {
  return { declaredStartPath, name: SHOTS_APP_NAME, path: null, unavailable: reason };
}

/**
 * The intent the brief carries: each change that names `/app/@shots-app`
 * opens this run's own fixture instead, and says so (`shotsApp`). A change
 * that cannot have it keeps its path and says why, so the agent skips it
 * at once with that reason. Every other change is returned as it was.
 */
function resolveIntent(intent, availableFixtures, runId) {
  if (!intent || !Array.isArray(intent.stories)) return intent;
  if (!intent.stories.some((story) => namesShotsApp(story?.intent?.startPath))) return intent;
  const fixture = hostedFixture(availableFixtures, runId);
  return {
    ...intent,
    stories: intent.stories.map((story) => {
      const declared = story?.intent?.startPath;
      if (!namesShotsApp(declared)) return story;
      const target = refTarget(declared);
      if (target === null) {
        return {
          ...story,
          shotsApp: unavailable(declared, SHOTS_APP_REF_REASON),
        };
      }
      if (!fixture) {
        return {
          ...story,
          shotsApp: unavailable(declared,
            'Only Homeroom\'s own before/after copies run the shots app, and this run has none.'),
        };
      }
      if (story.persona && !SHOTS_APP_PERSONAS.has(story.persona)) {
        return {
          ...story,
          shotsApp: unavailable(declared,
            `The shots app is set up for the member only, not for ${story.persona}.`),
        };
      }
      const path = `${fixture.path}${target}`;
      return {
        ...story,
        intent: { ...story.intent, startPath: path },
        shotsApp: { declaredStartPath: declared, name: SHOTS_APP_NAME, path },
      };
    }),
  };
}

// The addresses that open a project's running app, as Homeroom's router
// reads them (public/js/app.js): a hash route wins over the path when there
// is one; otherwise the clean path, its parts decoded. `app/<slug>`,
// `app/<slug>/app` or `app/<slug>/full` opens the app. A project's own places
// (`app/<slug>/workshop`, …) are pages of Homeroom, not the app, and are left
// alone.
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,254}$/;

function launchedAppSlug(path) {
  if (typeof path !== 'string') return null;
  let url;
  try { url = new URL(path, 'https://shots.invalid'); } catch { return null; }
  let parts;
  if (url.hash.length > 1) {
    parts = url.hash.slice(1).split('?')[0].split('/');
  } else {
    // The clean path's slug is matched as written, as the router does,
    // and the rest decoded.
    const raw = url.pathname.replace(/^\/+/, '').split('/');
    if (raw[0] !== 'app' || !SLUG_RE.test(raw[1] || '')) return null;
    try { parts = raw.map(decodeURIComponent); } catch { return null; }
  }
  if (parts[parts.length - 1] === '') parts.pop();
  if (parts[0] !== 'app' || !SLUG_RE.test(parts[1] || '')) return null;
  if (parts.length === 2 || (parts.length === 3 && (parts[2] === 'app' || parts[2] === 'full'))) return parts[1];
  return null;
}

/**
 * Advice for a Homeroom proposal whose declared change opens another
 * project's running app: said while its author can still declare again.
 * Advice only, because a named app can be the point of a change; never for
 * an app built on Homeroom, whose copies run its own app.
 */
function namedAppWarnings(intent, { selfApp = false, selfAppSlug = null } = {}) {
  if (!selfApp || !intent || intent.impact === 'none' || !Array.isArray(intent.stories)) return [];
  const warnings = [];
  for (const story of intent.stories) {
    const startPath = story?.intent?.startPath;
    if (namesShotsApp(startPath)) {
      const id = String(story.id || 'change');
      if (!isShotsAppRef(startPath)) {
        warnings.push(`Declared change "${id}" starts at ${startPath}: ${SHOTS_APP_REF_REASON} `
          + 'It will be skipped.');
      } else if (story.persona && !SHOTS_APP_PERSONAS.has(story.persona)) {
        warnings.push(`Declared change "${id}" opens ${SHOTS_APP_REF} as ${story.persona}: the shots app is set up `
          + 'for the member only, so it will be skipped. Declare persona "member".');
      }
      continue;
    }
    const slug = launchedAppSlug(startPath);
    if (!slug || slug === selfAppSlug) continue;
    warnings.push(`Declared change "${String(story.id || 'change')}" opens ${startPath}, another project's app. `
      + 'Other projects\' apps do not run on the before/after copies, which show "App not available" there. '
      + `If the change is about Homeroom around a running app (its bar, frame or side menu), declare startPath "${SHOTS_APP_REF}" `
      + `and persona "member": each run opens its own running app, "${SHOTS_APP_NAME}", there. `
      + 'Keep the named app only if the change needs that app\'s own content.');
  }
  return warnings;
}

/**
 * Why `/app/@shots-app` cannot be declared here, or null. Only Homeroom's
 * own copies run the shots app: an app built on Homeroom opens its own app
 * at `/`.
 */
function refMisuse(intent, { selfApp = false } = {}) {
  if (selfApp || !intent || !Array.isArray(intent.stories)) return null;
  const story = intent.stories.find((s) => namesShotsApp(s?.intent?.startPath));
  if (!story) return null;
  return `Declared change "${String(story.id || 'change')}" starts at ${SHOTS_APP_REF}, which only Homeroom's own `
    + 'proposals can use. An app built on Homeroom is already running on its copies: start at "/" or one of its pages.';
}

module.exports = {
  SHOTS_APP_REF,
  SHOTS_APP_NAME,
  isShotsAppRef,
  refTarget,
  namesShotsApp,
  hostedFixture,
  resolveIntent,
  launchedAppSlug,
  namedAppWarnings,
  refMisuse,
};
