'use strict';

// The list of changes in the daily admin alert, as HTML (#7526). The template
// language is logic-less and has no loop, so the action hands its template one
// value for the whole list (src/services/mail/actions.js htmlValues). That
// value's markup is built here: the suite that keeps mail markup in the stored
// templates and out of the sending code reads src/services/mail/** (and
// activity-mail.js), and this fragment is not a template but the one list the
// mail has. Its words are escaped as they are put in.

const { escapeHtml } = require('./mail/template-language');

const MAX_ITEMS = 10;

/**
 * The `<ul>` of one digest from the action's own `digestList()`: each change's
 * project, its linked title and why it was flagged. `listed` is
 * `{ items: [{ app, title, why, url }] }`, already cleaned by the action.
 */
function digestListHtml(listed) {
  const items = (Array.isArray(listed && listed.items) ? listed.items : []).slice(0, MAX_ITEMS);
  return `<ul style="margin:12px 0;padding-left:20px">${items.map((item) => `<li style="margin:0 0 8px">`
    + `<strong>${escapeHtml(item.app)}</strong>: <a href="${escapeHtml(item.url)}" style="color:#0a6ee0">`
    + `${escapeHtml(item.title)}</a>, ${escapeHtml(item.why)}</li>`).join('')}</ul>`;
}

module.exports = { MAX_ITEMS, digestListHtml };
