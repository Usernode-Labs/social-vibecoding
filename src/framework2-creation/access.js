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
// A denial must cover the whole list. Never strip a leading "no" and
// assume that it also negates a later clause or an exception.
const features = '(?:private (?:rows|entries|records)|custom roles|(?:custom|per[ -](?:member|user|row)) permissions)';
const feature = '(?:' + features + '|owner[ -]only editing)';
const supported = [
  new RegExp("^(?:an? )?(?:non[ -]?members?|outsiders?) (?:cannot|can't|must not|may not) "
    + action + '(?:(?:, (?:or |and )?| or | and )' + action + '){0,10}'
    + '(?: (?:any |the |these )?(?:rows|entries|records|data|them))?$', 'i'),
  new RegExp('^(?:there are )?no ' + feature + '(?:(?:, (?:or )?| or )' + feature + '){0,5}$', 'i'),
  new RegExp('^' + features + ' are (?:not supported|unsupported)$', 'i'),
  /^owner[ -]only editing is (?:not supported|unsupported)$/i,
  /^(?:members|users) cannot (?:add|create) (?:an empty|a blank|a duplicate) (?:row|record|entry)$/i,
  /^all members have (?:the same|equal) permissions$/i,
  /^all members can (?:read|edit|change|delete)(?: and (?:edit|change|delete))? (?:all )?(?:rows|entries|records) created by other members$/i,
  /^(?:rows|entries|records) are not private(?: between members)?$/i,
];

// A permission heading can introduce an implicit role matrix. Only accept
// understood member policy statements in that section, even without a verb.
const memberStatements = new Set(POLICY.toLowerCase().split('. ').map(s => s.replace(/\.$/, '')));
const memberRights = new RegExp('^all members can ' + action + '(?:(?:, | and |, and )' + action
  + '){0,6} (?:all )?(?:entries|rows|records)$', 'i');

const displayOnly = [
  /^(?:the )?(?:[a-z]+ )?(?:title|field|label|badge|timestamp|counter) is read[ -]only(?: after (?:submission|return))?$/i,
  /^read[ -]only (?:[a-z]+ )?(?:field|label|badge|timestamp|counter)$/i,
];

const restrictions = [
  ['exclusive_role', /\b(?:only (?:staff|members who)|(?:owners?|admins?|staff)\s*:\s*(?:full|read|write|edit|view|manage))\b/i],
  ['exclusive_role', /\b(?:(?:owners?|creators?|authors?|admins?|administrators?|users?|borrowers?|lenders?) (?:alone|only)\b|only (?:owners|creators|authors|admins|administrators|borrowers|lenders)\b)/i],
  ['outsider_grant', /\b(?:non[ -]?members?|outsiders?|guests?|visitors?|anyone|everyone on the internet) (?:can|may|are allowed to) (?:see|view|read|access|add|create|write|edit|modify|change|update|delete|remove|manage)\b/i],
  ['outsider_grant', /\b(?:entries|rows|records|data) (?:are|is) (?:public|publicly accessible)\b/i],
  ['denied_action', /\b(?:members?|users?) (?:cannot|can't|must not|may not) (?:add|create)\b/i],
  ['denied_action', /\b(?:only|never|cannot|can't|must not|may not|not allowed to) (?:alter|write|see|view|read|access|modify|edit|change|update|delete|remove|manage)\b/i],
  ['ownership', /\b(?:see|view|read|access|modify|edit|change|update|delete|remove|manage)s? [^.!?]{0,40}\b(?:they (?:created|own|added)|created by|belongs? to|other people's)\b/i],
  ['exclusive_role', /\b(?:who (?:gets to|is allowed to)|just (?:me|you)|(?:just|only) (?:the|a|an|its) (?:lender|borrower|creator|author|owner|admin|user|member|person)|nothing else|no one but|except (?:the|its))\b/i],
  ['ownership', /\b(?:alter|modify|remove|write|see|read|access|edit|update|change|delete|manage|view)s? (?:only )?(?:their|your|my|his|her|its) own\b/i],
  ['visibility', /\b(?:visible|available|restricted|limited|accessible) (?:only )?to (?:me|you|owners?|creators?|admins?|authors?|the (?:owner|creator|lender|author)|their (?:owner|creator))\b/i],
  ['private_data', /\bprivate\b/i],
  ['confidentiality', /\bconfidential\b/i],
  ['anonymity', /\banonymous\b/i],
  ['concealment', /\b(?:hidden from|nobody else|no one else)\b/i],
  ['custom_role', /\bcustom roles?\b/i],
  ['permission_policy', /\bpermissions?\b/i],
  ['exclusive_role', /\b(only (me|you|i|the owner|the creator|admins?|they|its author|the author)|(?:owner|creator|admin|author|read|view)[ -]only)\b/i],
  ['access_question', /\b(who (can|may|sees|edits)|(?:cannot|can't|can only) (see|read|access|edit|change|delete))\b/i],
  ['ownership', /\b(?:sees?|reads?|edits?|access|changes?|deletes?) only (?:their|your|my|his|her|its|own)\b/i],
  ['isolation', /\b((separate|isolated) (shelves|accounts|data)|per[ -](member|user) (privacy|isolation)|preset.{0,10}(owner|admin))\b/i],
];

function conflictReason(text) {
  if (!text) return null;
  const { stripInvisible, decodeEntities } = require('../services/spec-html');
  const blocks = String(text)
    .replace(/<h([1-6])\b[^>]*>/gi, (_, level) => '\n\n' + '#'.repeat(Number(level)) + ' ')
    .replace(/<\/?(?:p|div|li|br|h[1-6])\b[^>]*>/gi, '\n\n');
  // Inline tags can split a word or separate two words. Check both readings.
  const joined = blocks.replace(/<\/?(?:b|strong|em|i|span|code)\b[^>]*>/gi, '');
  return scan(joined) || (joined !== blocks ? scan(blocks) : null);

  function scan(markup) {
    const plain = stripInvisible(decodeEntities(markup.replace(/<[^>]*>/g, ' ')))
      .normalize('NFKC').replace(/[*_`]/g, '').replace(/’/g, "'").replace(/[‑‐]/g, '-').replace(/\r\n?/g, '\n');
    let permissionLevel = 0;
    let ambiguous = false;
    let afterSafeguard = false;
    const normalized = plain.split(/(?=^[ \t]*#{1,6}[ \t]+)/m).map(section => {
      const heading = /^[ \t]*(#{1,6})[ \t]+([^\n]*)/.exec(section);
      if (heading) {
        const level = heading[1].length;
        const neutral = /^(?:(?:access|roles) and )?permissions$/i.test(heading[2].trim());
        // Subheadings can be role names. Only a peer or ancestor ends the section.
        if (level <= permissionLevel) permissionLevel = 0;
        if (neutral && !permissionLevel) permissionLevel = level;
        section = (neutral ? '' : heading[2]) + '\n\n' + section.slice(heading[0].length);
      }
      return section.split(/([.!?;]|\n\n+|\n(?= *[-•] ))/).map((part, i, parts) => {
        if (i % 2) return part;
        const phrase = part.trim().replace(/^[-•] +/, '').replace(/\s+/g, ' ');
        if (!phrase) return part;
        if (afterSafeguard && /^(?:except|unless|apart from|other than)\b/i.test(phrase)) ambiguous = true;
        afterSafeguard = parts[i + 1] !== '?' && (supported.some(rule => rule.test(phrase))
          || (permissionLevel > 0 && (memberStatements.has(phrase.toLowerCase()) || memberRights.test(phrase))));
        if (afterSafeguard) return '.';
        if (permissionLevel) ambiguous = true;
        // Display wording excuses only the adjective, never a privacy claim.
        if (displayOnly.some(rule => rule.test(phrase))) return phrase.replace(/read[ -]only/i, '');
        return part;
      }).join('');
    }).join('\n').replace(/\s+/g, ' ');
    return restrictions.find(([, rule]) => rule.test(normalized))?.[0] || (ambiguous ? 'permission_policy' : null);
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
      // Existing receipts used one privacy code before the rule was split.
      || (value.reason !== 'privacy' && !restrictions.some(([reason]) => reason === value.reason))) return null;
  const { stage, source, reason } = value;
  return { stage, source, reason };
}

module.exports = { POLICY, BLOCKED, statement, guidance, conflicts, specConflict, diagnostic, productChoice };
