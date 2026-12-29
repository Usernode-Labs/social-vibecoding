'use strict';

// `homeroom.people()`: the members of a project on the new framework, as its
// frontend asks for them (GET /_homeroom/v1/people). An app stores people by
// id (`owner_id`, a `user` column), so this is how it shows them by name and
// offers them to be picked, without keeping its own copy of names.
//
// This module reads the question and words the answer, for the platform
// (framework2-platform/decision.js, over the project's stored members) and
// for the dev host and the first-version check, which have a fixed list
// (`among`). Dependency-free: the worker ships it with the dev host.
//
// Only a member may read the list. `visitor`: somebody outside the project the
// app is shared with. Their rows hold stand-ins instead of people's ids
// (runtime/wasm/tables/src/visitors.rs), so the same call names each of those
// "Member", looking nobody up, and finds nobody otherwise. The answer is `{ people, more }`: each
// `{ id, username }` and nothing else, and `more` true when `limit` cut it
// (`search` then finds the rest).

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 200;
const MAX_SEARCH = 32;
/** What somebody outside the project reads in place of a name. */
const VISITORS_SEE = 'Member';

const refusal = (status, code, message) => ({ status, body: { error: { code, message } } });

/** `{ ids, search, limit }` of a request target, or `{ problem }`. */
function readQuery(uri) {
  const params = new URL(String(uri || '/'), 'http://app.invalid').searchParams;
  for (const key of params.keys()) {
    if (!['ids', 'search', 'limit'].includes(key)) return { problem: `people() does not take ${key.slice(0, 40)}` };
  }
  let limit = DEFAULT_LIMIT;
  let ids = null;
  if (params.has('ids')) {
    ids = [...new Set(params.get('ids').split(',').filter(Boolean).map(Number))];
    if (ids.length > MAX_LIMIT || !ids.every((id) => Number.isSafeInteger(id) && id > 0)) {
      return { problem: `ids is a list of up to ${MAX_LIMIT} people's ids` };
    }
    limit = MAX_LIMIT;
  }
  if (params.has('limit')) {
    limit = Number(params.get('limit'));
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) return { problem: `limit is a whole number from 1 to ${MAX_LIMIT}` };
  }
  return { ids, limit, search: (params.get('search') ?? '').trim().slice(0, MAX_SEARCH) };
}

/** A lookup over a fixed list of members. */
function among(members) {
  return ({ ids, limit, search }) => {
    const found = members.filter((m) => (!ids || ids.includes(m.id))
      && m.username.toLowerCase().startsWith(search.toLowerCase()));
    return { members: found.slice(0, limit), hasMore: found.length > limit };
  };
}

/**
 * `{ status, body }` for somebody with `role` asking `uri`. `lookup` finds
 * the members: ({ ids, search, limit }) → { members, hasMore }.
 */
async function answer({ role, visitor = false, uri, lookup }) {
  const member = role === 'member' || role === 'admin';
  if (!member && !visitor) {
    return role === 'guest' ? refusal(401, 'account_required', 'Sign in to see who is in this project.')
      : refusal(403, 'join_required', 'Join this project to see who is in it.');
  }
  const query = readQuery(uri);
  if (query.problem) return refusal(400, 'bad_request', query.problem);
  if (!member) {
    const people = query.search ? [] : (query.ids || []).slice(0, query.limit).map((id) => ({ id, username: VISITORS_SEE }));
    return { status: 200, body: { people, more: false } };
  }
  const { members, hasMore } = await lookup(query);
  return { status: 200, body: { people: members, more: hasMore } };
}

module.exports = { answer, among, readQuery };
