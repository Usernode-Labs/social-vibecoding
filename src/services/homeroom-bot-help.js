'use strict';

// What Homeroom bot can say about Homeroom itself (29 Dec 2026).
//
// Somebody writing in their own project's thread asked how to make an account
// and where their app's own link was, and was told the bot only covers that
// project. The private chat had a few lines on how Homeroom works, a
// project's threads had none, and no tool gave an app's address.
//
//   HELP_LINES      one text for both prompts (homeroom-bot-mayor.js for the
//                   private chat, homeroom-bot-voice.js for a project's
//                   threads). Each prompt keeps only what is true of its own
//                   place beside it.
//   addressesFor    the web address of each app one person may open.
//
// Every line says what the screens say. The file each was read from is beside
// it: change the screen, change the line. HELP_MAX_CHARS is its budget, held
// by tests/homeroom-bot-help.test.js: every turn pays for this text, so it
// covers what people ask most, not every screen.

const log = require('./logger');

const HELP_MAX_CHARS = 1700;

const HELP_LINES = Object.freeze([
  // features/auth/sign-in-sheet.tsx (its header says every step).
  '- To make an account: Sign up on Homeroom\'s front page, then Continue with Apple, Google, email or phone (email',
  '  and phone get a 6-digit code), then pick a username. Sign in takes the same ways in. No password is needed; one',
  '  can be added in Settings. An app here has no accounts of its own: people use their Homeroom account in it.',
  // The ⋯ menu's Suggest an improvement: features/dev-board/actions-row.tsx.
  '- How a change goes live: somebody asks for it as a request (⋯, Suggest an improvement on the project\'s page, or',
  '  by asking you), listed in the project\'s Workshop. You or a member builds it into a change, with a preview to try',
  '  and automated checks. The project\'s group votes on it; on a project that is just one person\'s, their own yes',
  '  approves it. Once it is approved and its checks pass, it goes live by itself.',
  // features/dev-board/workshop/hub-settings.tsx AccessCard.
  '- How changes are approved and who can see a project are set by its creator or admins on its page: ⋯, Settings,',
  '  Access and approvals. What they pick goes to the group as one change. A request to change them is not built: say',
  '  where it is changed, and that its creator or admins can do it.',
  // services/edge-gate.js (who an app's address lets in), and the hub's ⋯:
  // features/dev-board/workshop/community-card.tsx HubMenuActs.
  '- An app that is running has its own web address. When you were given it, say it exactly; never make one up. A',
  '  public project\'s opens for anyone (using it may need an account), and ⋯, Share on its page gives a link to send.',
  '  A private or just-you project has no Share: its app opens only for its members, and with ⋯, Settings, Public',
  '  link the group can let people without an account look at it.',
  // features/app-context/invite-pane.tsx.
  '- To invite people: ⋯, Invite people on the project\'s page (a project with no app to open yet, or with several',
  '  apps, has an Invite button there instead). It makes a link, and whoever opens it can join, new to Homeroom or not.',
]);

/**
 * The web address of each app of `slugs` that `user` may open, by slug: its
 * custom domain once that is live, else its Homeroom address (the one Share
 * shows, services/app-links.js addressOf). An app that is not running, is
 * suspended, is Homeroom itself, or that this person may not see is left
 * out, by the project list's own rule (routes/apps.js GET /api/apps). `open`
 * is whether anyone may open it: a public project's, or a private one whose
 * group opened its address (services/app-links.js). One read. Never throws:
 * unread, nobody is given an address.
 */
async function addressesFor(pool, { slugs, user }) {
  const addresses = new Map();
  if (!slugs.length || !user?.id) return addresses;
  try {
    const { rows } = await pool.query(
      `SELECT a.slug, d.hostname,
              (a.view_visibility = 'public' OR EXISTS (
                SELECT 1 FROM app_public_links l
                 WHERE l.app_id = a.id AND l.kind = 'address' AND l.turned_off_at IS NULL)) AS open
         FROM apps a
         LEFT JOIN app_domains d ON d.app_id = a.id AND d.status = 'live'
        WHERE a.slug = ANY($1::text[]) AND a.status = 'running' AND NOT a.self_hosted
          AND a.moderation_suspended_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM user_app_blocks b WHERE b.user_id = $2 AND b.app_id = a.id)
          AND ($3::boolean OR a.view_visibility = 'public' OR EXISTS (
            SELECT 1 FROM app_collaborators c WHERE c.app_id = a.id AND c.user_id = $2 AND c.status = 'member'))`,
      [slugs, user.id, user.isAdmin === true],
    );
    const caddy = require('./caddy');
    for (const row of rows) {
      addresses.set(row.slug, {
        address: `https://${row.hostname || caddy.productionHostname(row.slug)}`,
        open: row.open === true,
      });
    }
  } catch (err) {
    log.warn('homeroom-bot-help', 'Could not read app addresses', { err: err.message });
    return new Map();
  }
  return addresses;
}

/** Pure: an app's address (one value of addressesFor) as a fact line, or null. */
function addressLine(found) {
  if (!found) return null;
  return `The app's own web address: ${found.address} (${found.open ? 'anyone can open it' : 'only its members can open it'}).`;
}

module.exports = { HELP_LINES, HELP_MAX_CHARS, addressesFor, addressLine };
