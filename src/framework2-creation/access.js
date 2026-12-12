'use strict';

const { TABLE_POLICY } = require('../framework2/tables-only');

const POLICY = 'All current and future community members can read, add, change and delete all entries, including older entries. Filtering to my entries changes the view only.';
const BLOCKED = 'This plan conflicts with shared member access. Change the request before building.';

function guidance(stage) {
  if (TABLE_POLICY.read !== 'members' || TABLE_POLICY.write !== 'members') throw new Error('Unknown creation policy');
  const common = [
    'Homeroom tables access (takes precedence over sketches, original requests and earlier suggestions).',
    POLICY,
    'Use the members preset. Project approval, visibility, invitations and row ownership do not confer separate table rights.',
    'Never promise private rows, owner restrictions, read-only members or custom roles. Never use mine, hidden controls or client checks as authorization.',
  ];
  if (stage === 'plan') common.push(
    'Homeroom asks about data access separately. Leave it out of questions, answers, assumptions, bullets and build notes, in every language.',
    'Ask at most one product question. Do not translate a privacy request into a personal view.');
  else common.push(
    'The creator accepted shared data. Use mine only for a requested personal view. Explain that other members retain access.',
    'Check an unfiltered read and a cross-member edit with two members, and verify outsider denial.');
  if (stage === 'review') common.push('Flag misleading access claims as blockers. Screenshots cannot establish data isolation.');
  return common.join('\n');
}

// Defence in depth for prose. Consent is a separate positive check, even if
// the model missed a restriction or expressed it in a different language.
const restrictions = [
  /\b(private|confidential|anonymous|hidden from|custom roles?|permissions?|nobody else|no one else)\b/i,
  /\b(only (me|you|i|the owner|the creator|admins?|they|its author|the author)|(?:owner|creator|admin|author|read|view)[ -]only)\b/i,
  /\b(who (can|may|sees|edits)|(?:cannot|can't|can only) (see|read|access|edit|change|delete))\b/i,
  /\b(?:sees?|reads?|edits?|access|changes?|deletes?) only (?:their|your|my|his|her|its|own)\b/i,
  /\b((separate|isolated) (shelves|accounts|data)|per[ -](member|user) (privacy|isolation)|preset.{0,10}(owner|admin))\b/i,
];

function conflicts(...texts) {
  return texts.some(text => {
    const normalized = String(text || '').normalize('NFKC').replace(/[*_`]/g, '').replace(/’/g, "'").replace(/\s+/g, ' ');
    return restrictions.some(rule => rule.test(normalized));
  });
}

module.exports = { POLICY, BLOCKED, guidance, conflicts };
