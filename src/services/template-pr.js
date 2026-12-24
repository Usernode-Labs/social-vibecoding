'use strict';

// Whether an app offers itself as a template, as a proposal
// (docs/plans/versions.md, "Templates").
//
// That is a line of the app's dapp.json, `template.enabled`, so changing it
// is a vote like any other line there: this opens the manifest PR that sets
// it (services/rename-pr.js createManifestPR, the core every settings
// proposal shares), and when it merges the production rebuild's
// app-manifest.reconcileAppTemplate writes the block into
// `apps.template_block`, or clears it. The route is
// POST /api/apps/:slug/template-pr (routes/versions.js), run on a conductor
// as the `manifest.propose` operation's `template` flavor
// (services/manifest-proposal-operation.js). One in flight per project.
//
// Turning it on writes `template.enabled = true`, making the block
// `{ "enabled": true }` when the file has none. Turning it off writes
// `template.enabled = false` and keeps the rest of the block, so what the
// make screen asks is still there if the group offers it again.
//
// What goes well with it (`suggests`, services/suggested-apps.js: up to four
// other templates, each with a line saying why) is changed the same way, by
// the same operation: `{ suggests }` in place of `{ enabled }`.
//
// It touches no protected block (services/explicit-approval.js): the
// ordinary merge rule decides it, as it does a rename.

const renamePr = require('./rename-pr');

const BRANCH_PREFIX = 'template';

// The proposal's title, in the words people read: "Offer Community
// Organizer as a template" / "Stop offering Community Organizer as a
// template".
function templatePrTitle(enabled, appName) {
  const name = String(appName || '').trim() || 'this app';
  return enabled ? `Offer ${name} as a template` : `Stop offering ${name} as a template`;
}

/** Set `template.enabled` in a parsed dapp.json, keeping whatever else its block holds. */
function setEnabled(manifest, enabled) {
  const held = manifest.template;
  const block = held && typeof held === 'object' && !Array.isArray(held) ? held : {};
  block.enabled = !!enabled;
  manifest.template = block;
}

/**
 * Open the proposal that sets `template.enabled` to `enabled` in `app`'s
 * dapp.json. The caller (the route, then the operation's authorize) owns who
 * may ask and the one-in-flight check (findTemplatePr). Resolves
 * { sessionId, prNumber, prUrl, branch }.
 */
async function createTemplatePR(config, pool, app, { enabled, suggests }, actor, { steps } = {}) {
  if (suggests) return createSuggestsPR(config, pool, app, suggests, actor, { steps });
  const title = templatePrTitle(enabled, app.name);
  const who = actor.username || 'Someone';
  return renamePr.createManifestPR(config, pool, app, actor, {
    steps,
    mutate: (m) => setEnabled(m, enabled),
    branchPrefix: BRANCH_PREFIX,
    commitMessage: title,
    prTitle: title,
    prBody: enabled
      ? `${who} (via Homeroom) proposed offering "${app.name}" as a template.\n\n`
        + 'This sets `template.enabled` to true in `dapp.json`. Once it merges, the app is tagged Template, '
        + 'and anyone who can see it can start their own from it.'
      : `${who} (via Homeroom) proposed that "${app.name}" stops being offered as a template.\n\n`
        + 'This sets `template.enabled` to false in `dapp.json`. Once it merges, the Template tag goes away. '
        + 'The ones people already made from it stay as they are.',
    chatText: (prData, majority, activeUsers) =>
      `${who} proposed: ${title}. Opened PR #${prData.number}, which needs ${majority}/${activeUsers} votes to land.`,
    eventMetadata: { templateEnabled: !!enabled },
  });
}

/** Set `suggests` in a parsed dapp.json, or take it out when nothing is left in it. */
function setSuggests(manifest, suggests) {
  if (suggests.length) manifest.suggests = suggests.map(({ slug, why }) => ({ slug, ...(why ? { why } : {}) }));
  else delete manifest.suggests;
}

function createSuggestsPR(config, pool, app, suggests, actor, { steps } = {}) {
  const name = String(app.name || '').trim() || 'this app';
  const title = suggests.length ? `Change what goes well with ${name}` : `Suggest nothing beside ${name}`;
  const who = actor.username || 'Someone';
  return renamePr.createManifestPR(config, pool, app, actor, {
    steps,
    mutate: (m) => setSuggests(m, suggests),
    branchPrefix: BRANCH_PREFIX,
    commitMessage: title,
    prTitle: title,
    prBody: `${who} (via Homeroom) proposed what the template "${name}" suggests beside itself:\n\n`
      + `${suggests.map((s) => `- \`${s.slug}\`${s.why ? `: ${s.why}` : ''}`).join('\n') || '- Nothing.'}\n\n`
      + 'This sets `suggests` in `dapp.json`. Once it merges, these are offered on the template\'s page and in the '
      + 'communities people make from it. Each is a separate choice, and none is picked for anybody.',
    chatText: (prData, majority, activeUsers) =>
      `${who} proposed: ${title}. Opened PR #${prData.number}, which needs ${majority}/${activeUsers} votes to land.`,
    eventMetadata: { templateSuggests: suggests.length },
  });
}

/** The open proposal to change whether this app is offered as a template, or null. */
async function findTemplatePr(pool, appId) {
  const { rows } = await pool.query(
    `SELECT id, pr_number, pr_url, pr_title FROM chat_sessions
      WHERE app_id = $1 AND status IN ('promoted', 'merging')
        AND branch_name LIKE 'template/%'
      ORDER BY id DESC
      LIMIT 1`,
    [appId]
  );
  return rows[0] || null;
}

module.exports = { BRANCH_PREFIX, createTemplatePR, findTemplatePr, templatePrTitle, setEnabled, setSuggests };
