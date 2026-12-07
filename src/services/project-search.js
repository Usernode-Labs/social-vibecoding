'use strict';

// The admin console's project search (GET /api/admin/project-search): what a
// field that takes a project suggests as an admin types, so nobody has to
// know a project's exact slug. Admin › Wasm runtime's two Add fields use it
// (frontend/src/features/admin/admin-project-field.tsx).
//
// It matches any part of a project's name or slug, case ignored, and a
// project's id typed whole. Every project answers, private ones and Homeroom
// itself included: the console is for admins, and the list a field adds to
// says no on its own terms (wasm-production.js `refusal`).
//
// The order puts what was typed exactly first, so an exact slug or id is the
// first suggestion: the id, then the slug, then the slugs and names that
// start with it, then the rest, each by name.

const { escapeLike } = require('./user-directory');

const SEARCH_LIMIT = 8;
// Longer than any slug (63) or name an admin would type to find one.
const QUERY_MAX = 64;

async function searchProjects(pool, raw) {
  const q = typeof raw === 'string' ? raw.trim().toLowerCase().slice(0, QUERY_MAX) : '';
  if (!q) return [];
  // Nine digits at most: an apps.id is an int, and a longer number is no id.
  const id = /^\d{1,9}$/.test(q) ? Number(q) : null;
  const like = escapeLike(q);
  const { rows } = await pool.query(
    `SELECT id, slug, name FROM apps
      WHERE id = $1 OR LOWER(slug) LIKE '%' || $2 || '%' ESCAPE '\\' OR LOWER(name) LIKE '%' || $2 || '%' ESCAPE '\\'
      ORDER BY CASE WHEN id = $1 THEN 0
                    WHEN LOWER(slug) = $3 THEN 1
                    WHEN LOWER(slug) LIKE $2 || '%' ESCAPE '\\' OR LOWER(name) LIKE $2 || '%' ESCAPE '\\' THEN 2
                    ELSE 3 END,
               LOWER(name), id
      LIMIT $4`,
    [id, like, q, SEARCH_LIMIT]
  );
  return rows.map((r) => ({ id: Number(r.id), slug: r.slug, name: r.name }));
}

module.exports = { searchProjects, SEARCH_LIMIT, QUERY_MAX };
