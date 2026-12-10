'use strict';

// A new project creates its community in the same transaction. Pilot selection
// is tied to its authenticated creator before that community has an ID.
function canCreate(user, env = process.env) {
  return !!user?.id && (env.TABLES_CHECKLIST_CREATORS || '').split(',').some(id => id.trim() === String(user.id));
}
module.exports = { canCreate };
