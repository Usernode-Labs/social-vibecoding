'use strict';

const { TABLE_POLICY } = require('../framework2/tables-only');

const POLICY = 'All current and future community members can read, add, change and delete all entries, including older entries. Filtering changes what you see. Other members retain access.';
// A card can stay open across an invitation. Never assert the membership
// count at the time of the tap. Consent covers the same policy in either case.
function statement(solo) {
  return (solo ? "While you're the only member, you have sole access. " : '') + POLICY;
}

const BLOCKED = 'This plan conflicts with shared member access. Change the request before building.';

// The model may select a product question, never invent an access choice.
// Reconstruct the entire pair so answers and defaults cannot change its meaning.
const PRODUCT = [
  { question: 'How should entries be displayed?', answers: ['List', 'Grid'] },
  { question: 'Which entries should appear first?', answers: ['Newest first', 'Oldest first'] },
  { question: 'Which entries should be shown initially?', answers: ['Open entries', 'All entries'] },
];

function productChoice(question) {
  const match = PRODUCT.find(q => q.question === question);
  return match ? { question: match.question, answers: [...match.answers] } : null;
}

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
    'Ask at most one applicable product question. Do not translate a privacy request into a personal view.');
  if (stage === 'plan' || stage === 'followup') common.push(
    'For optional choices use one of these exact pairs only when relevant and supported. Otherwise omit suggestions.',
    JSON.stringify(PRODUCT));
  if (stage !== 'plan') common.push(
    'The creator accepted shared data. Use mine only for a requested personal view. Explain that other members retain access.',
    'Check an unfiltered read and a cross-member edit with two members, and verify outsider denial.');
  if (stage === 'review') common.push('Flag misleading access claims as blockers. Screenshots cannot establish data isolation.');
  return common.join('\n');
}

// Defence in depth for prose. Consent is a separate positive check, even if
// the model missed a restriction or expressed it in a different language.
const restrictions = [
  /\b(?:only|never|cannot|can't|must not|may not|not allowed to) (?:see|view|read|access|modify|edit|change|update|delete|remove|manage)\b/i,
  /\b(?:see|view|read|access|modify|edit|change|update|delete|remove|manage)s? [^.!?]{0,40}\b(?:they (?:created|own|added)|created by|belongs? to|other people's)\b/i,
  /\b(?:who (?:gets to|is allowed to)|just (?:me|you)|(?:just|only) (?:the|a|an|its) (?:lender|borrower|creator|author|owner|admin|user|member|person)|nothing else|no one but|except (?:the|its))\b/i,
  /\b(?:see|read|access|edit|update|change|delete|manage|view)s? (?:their|your|my|his|her|its) own\b/i,
  /\b(?:visible|available|restricted|limited|accessible) (?:only )?to (?:me|you|the (?:owner|creator|lender|author)|their (?:owner|creator))\b/i,
  /\b(private|confidential|anonymous|hidden from|custom roles?|permissions?|nobody else|no one else)\b/i,
  /\b(only (me|you|i|the owner|the creator|admins?|they|its author|the author)|(?:owner|creator|admin|author|read|view)[ -]only)\b/i,
  /\b(who (can|may|sees|edits)|(?:cannot|can't|can only) (see|read|access|edit|change|delete))\b/i,
  /\b(?:sees?|reads?|edits?|access|changes?|deletes?) only (?:their|your|my|his|her|its|own)\b/i,
  /\b((separate|isolated) (shelves|accounts|data)|per[ -](member|user) (privacy|isolation)|preset.{0,10}(owner|admin))\b/i,
];

function conflicts(...texts) {
  return texts.some(text => {
    const normalized = String(text || '').normalize('NFKC').replace(/<[^>]*>/g, ' ').replace(/&nbsp;|&#160;/gi, ' ').replace(/[*_`]/g, '').replace(/’/g, "'").replace(/\s+/g, ' ');
    return restrictions.some(rule => rule.test(normalized));
  });
}

module.exports = { POLICY, BLOCKED, statement, guidance, conflicts, productChoice };
