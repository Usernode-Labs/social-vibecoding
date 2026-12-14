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
  if (stage === 'build' || stage === 'followup') common.push(
    'In the specification quote the shared member policy above directly. Write the outsider check in its own sentence. Use "Non-members cannot read or write entries." Do not repeat lists of forbidden access modes.');
  if (stage === 'review') common.push('Flag misleading access claims as blockers. Screenshots cannot establish data isolation.');
  return common.join('\n');
}

// Defence in depth for prose. Consent is a separate positive check, even if
// the model missed a restriction or expressed it in a different language.
// Exempt only complete, affirmative statements of the supported contract
// or a display property. A second claim in the same sentence stays subject
// to the normal checks. Never discard the remainder of a mixed document.
const action = '(?:see|read|write|view|access|edit|add|create|change|update|delete|remove)';
const supported = [
  new RegExp("^(?:an? )?(?:non[ -]?members?|outsiders?) (?:cannot|can't|must not|may not) "
    + action + '(?:(?:, (?:or |and )?| or | and )' + action + '){0,10}'
    + '(?: (?:any |the |these )?(?:rows|entries|records|data|them))?$', 'i'),
  /^(?:there are )?no (?:private (?:rows|entries|records)|owner[ -]only editing|custom roles)$/i,
  /^all members can (?:read|edit|change|delete)(?: and (?:edit|change|delete))? (?:all )?(?:rows|entries|records) created by other members$/i,
  /^(?:rows|entries|records) are not private(?: between members)?$/i,
];

const displayOnly = [
  /^(?:the )?(?:[a-z]+ )?(?:title|field|label|badge|timestamp|counter) is read[ -]only(?: after (?:submission|return))?$/i,
  /^read[ -]only (?:[a-z]+ )?(?:field|label|badge|timestamp|counter)$/i,
];

const restrictions = [
  ['exclusive_role', /\b(?:(?:owners?|creators?|authors?|admins?|administrators?|users?|borrowers?|lenders?) (?:alone|only)\b|only (?:owners|creators|authors|admins|administrators|borrowers|lenders)\b)/i],
  ['outsider_grant', /\b(?:non[ -]?members?|outsiders?) (?:can|may|are allowed to) (?:see|view|read|access|add|create|write|edit|modify|change|update|delete|remove|manage)\b/i],
  ['denied_action', /\b(?:only|never|cannot|can't|must not|may not|not allowed to) (?:alter|write|see|view|read|access|modify|edit|change|update|delete|remove|manage)\b/i],
  ['ownership', /\b(?:see|view|read|access|modify|edit|change|update|delete|remove|manage)s? [^.!?]{0,40}\b(?:they (?:created|own|added)|created by|belongs? to|other people's)\b/i],
  ['exclusive_role', /\b(?:who (?:gets to|is allowed to)|just (?:me|you)|(?:just|only) (?:the|a|an|its) (?:lender|borrower|creator|author|owner|admin|user|member|person)|nothing else|no one but|except (?:the|its))\b/i],
  ['ownership', /\b(?:alter|modify|remove|write|see|read|access|edit|update|change|delete|manage|view)s? (?:only )?(?:their|your|my|his|her|its) own\b/i],
  ['visibility', /\b(?:visible|available|restricted|limited|accessible) (?:only )?to (?:me|you|owners?|creators?|admins?|authors?|the (?:owner|creator|lender|author)|their (?:owner|creator))\b/i],
  ['privacy', /\b(private|confidential|anonymous|hidden from|custom roles?|permissions?|nobody else|no one else)\b/i],
  ['exclusive_role', /\b(only (me|you|i|the owner|the creator|admins?|they|its author|the author)|(?:owner|creator|admin|author|read|view)[ -]only)\b/i],
  ['access_question', /\b(who (can|may|sees|edits)|(?:cannot|can't|can only) (see|read|access|edit|change|delete))\b/i],
  ['ownership', /\b(?:sees?|reads?|edits?|access|changes?|deletes?) only (?:their|your|my|his|her|its|own)\b/i],
  ['isolation', /\b((separate|isolated) (shelves|accounts|data)|per[ -](member|user) (privacy|isolation)|preset.{0,10}(owner|admin))\b/i],
];

function conflictReason(text) {
  if (!text) return null;
  const { stripInvisible, decodeEntities } = require('../services/spec-html');
  const blocks = String(text).replace(/<\/?(?:p|div|li|br|h[1-6])\b[^>]*>/gi, '\n\n');
  // Inline tags can split a word or separate two words. Check both readings.
  const joined = blocks.replace(/<\/?(?:b|strong|em|i|span|code)\b[^>]*>/gi, '');
  return scan(joined) || (joined !== blocks ? scan(blocks) : null);

  function scan(markup) {
    const plain = stripInvisible(decodeEntities(markup.replace(/<[^>]*>/g, ' ')))
      .normalize('NFKC').replace(/[*_`]/g, '').replace(/’/g, "'").replace(/[‑‐]/g, '-');
    const normalized = plain.split(/([.!?;]|\n\n+|\n(?= *[-•] ))/).map(part => {
      const phrase = part.trim().replace(/^[-•] +/, '').replace(/\s+/g, ' ');
      // Display wording excuses only the adjective, never a privacy claim.
      if (displayOnly.some(rule => rule.test(phrase))) return phrase.replace(/read[ -]only/i, '');
      return supported.some(rule => rule.test(phrase)) ? '.' : part;
    }).join('').replace(/\s+/g, ' ');
    return restrictions.find(([, rule]) => rule.test(normalized))?.[0] || null;
  }
}

function conflicts(...texts) {
  return texts.some(conflictReason);
}

function specConflict(stage, markdown, html) {
  for (const [source, text] of [['markdown', markdown], ['html', html]]) {
    const reason = conflictReason(text);
    if (reason) return { stage, source, reason };
  }
  return null;
}

// Only these fixed codes may cross the diagnostic boundary, even on resume.
function diagnostic(value) {
  if (!value || !['generated', 'saved', 'retry', 'revision'].includes(value.stage)
      || !['markdown', 'html'].includes(value.source)
      || !restrictions.some(([reason]) => reason === value.reason)) return null;
  const { stage, source, reason } = value;
  return { stage, source, reason };
}

module.exports = { POLICY, BLOCKED, statement, guidance, conflicts, specConflict, diagnostic, productChoice };
