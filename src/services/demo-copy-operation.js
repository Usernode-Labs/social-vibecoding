'use strict';

// `demoCopy.propose`, a platform operation (services/platform-operations.js,
// "git-host flows"): the open change of a demo copy being made
// (services/demo-accounts/copies.js), filed as its scenario's author.
//
// It is demo mode's proposal (services/demo-operation.js propose): the
// patch applied at main's head and pushed as the bot, its pull request, the
// imported proposal filed as the app's partner, its declared visible
// changes, preview, checks and promote. Only who may ask differs. Demo mode
// is for an app's creator who is also a full admin; a copy's creator is its
// presenter, a test account, and nobody asks for this but the copies'
// clock. So the conductor checks the copy instead, on every attempt: one
// still being made, whose presenter is the requester and made this app (not
// the platform's own), whose partner is one of the copy's made-up members,
// with no other open proposal of the partner's.

const github = require('./github');
const repoRef = require('./repo-ref');
const demoOperation = require('./demo-operation');

const refused = (status, error) => ({ status, body: { error } });

async function authorize({ pool }, request, user, { steps = null } = {}) {
  if (request.op !== 'demoCopy.propose') {
    throw Object.assign(new Error(`Unknown demo copy operation ${request.op}`), { permanent: true });
  }
  if (steps?.has('result')) return null;
  const copyId = Number(request.input && request.input.copyId);
  const { rows: [copy] } = await pool.query('SELECT * FROM demo_copies WHERE id = $1', [copyId]);
  if (!copy || copy.state !== 'provisioning' || copy.app_id !== request.appId || copy.presenter_id !== user.id) {
    return refused(403, 'This is not a demo copy being made.');
  }
  const { rows: [app] } = await pool.query('SELECT * FROM apps WHERE id = $1', [request.appId]);
  if (!app || app.self_hosted || app.created_by !== user.id) return refused(403, 'This is not a demo copy\'s app.');
  const partner = await demoOperation.loadPartner(pool, app);
  const cast = Object.values(copy.cast_ids || {}).map(Number);
  if (!partner || !cast.includes(Number(partner.id))) return refused(409, 'The demo copy has no author for its change.');
  if (!repoRef.ownerRepo(app.repo_url) || !github.isEnabled()) return refused(409, 'The code host is not configured for this app.');
  const open = await demoOperation.openDemoSession(pool, app, partner);
  const ownPr = steps?.get?.('pr')?.number;
  const mine = open && (open.id === steps?.get?.('session') || (ownPr != null && Number(open.pr_number) === Number(ownPr)));
  if (open && !mine) return refused(409, 'The demo copy already has its change.');
  return null;
}

async function run(deps, request, user, steps) {
  const out = await steps.once('result', () => demoOperation.propose(deps, request, user, steps));
  await require('./platform-operations').dropInput(deps.pool, request.requestId);
  return out;
}

module.exports = { authorize, run };
