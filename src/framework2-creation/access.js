'use strict';

const { TABLE_POLICY, MEMBER_NOTICE: POLICY } = require('../framework2/tables-only');
const agreedRules = require('../framework2/agreed-rules');

// A card can stay open across an invitation. Never assert the membership
// count at the time of the tap. Consent covers the same policy in either case.
// `agreed` is the rules of an app whose data is not all shared
// (framework2/agreed-rules.js), null for one that shares everything.
function statement(solo, agreed = null) {
  if (agreed) return agreedRules.statement(agreed);
  return (solo ? "While you're the only member, you have sole access. " : '') + POLICY;
}

// The access card, which only the server writes: its fields, its sentences
// and its two answers.
function card(solo, agreed = null) {
  const rules = agreed && !agreedRules.allShared(agreed) ? agreed : null;
  return {
    preset: rules ? 'rules' : 'members',
    ...(rules ? { data: rules } : {}),
    solo,
    question: statement(solo, rules),
    answers: ['Change my request', rules ? 'This is right' : 'Use shared data'],
  };
}

/** The rules a card holds, null for one that shares everything, undefined for one Homeroom did not write. */
function cardRules(question) {
  if (!question || question.preset === 'members') return question && !Object.hasOwn(question, 'data') ? null : undefined;
  return question.preset === 'rules' && agreedRules.valid(question.data) ? question.data : undefined;
}

/** Whether a tagged card is exactly one the server writes. */
function isCard(question) {
  const rules = cardRules(question);
  if (rules === undefined || typeof question.solo !== 'boolean') return false;
  const mine = card(question.solo, rules);
  return question.question === mine.question && Array.isArray(question.answers)
    && question.answers.length === 2 && question.answers.every((a, i) => a === mine.answers[i]);
}

/** The rules a card asks its creator to agree to, null when it asks about shared data. */
const agreedOfCard = (question) => cardRules(question) || null;

/** The rules an approved plan was agreed with (homeroom-bot.js goAhead), null when its data is shared. */
function agreedOf(plan) {
  return plan?.access?.preset === 'rules' && agreedRules.valid(plan.access.data) ? plan.access.data : null;
}

const BLOCKED = 'This plan conflicts with shared member access. Change the request before building.';

// The model may select a product question, never invent an access choice.
// Reconstruct the entire pair so answers and defaults cannot change its meaning.
// (Contract 1 only. A current plan's own questions are kept, less any that
// speak of access: planning.js.)
const PRODUCT = [
  { question: 'How should entries be displayed?', answers: ['List', 'Grid'] },
  { question: 'Which entries should appear first?', answers: ['Newest first', 'Oldest first'] },
  { question: 'Which entries should be shown initially?', answers: ['Open entries', 'All entries'] },
];

function productChoice(question) {
  const match = PRODUCT.find(q => q.question === question);
  return match ? { question: match.question, answers: [...match.answers] } : null;
}

// What each turn on a first version whose creator agreed to rules is told.
function rulesGuidance(stage, agreed) {
  const head = 'Who may see and change the data was agreed with the creator (takes precedence over sketches, the original request and earlier suggestions).';
  if (stage === 'review') {
    return [head, agreedRules.statement(agreed),
      'Homeroom has compared the tables with this, so a table rule that says the same is right, whatever the request or the spec says: never ask for it to be changed. A server function that shows or changes more than this is a blocker.',
      'Flag as a blocker a screen whose words say something else about who sees or changes the data, and a screen that offers a change its viewer may not make.'].join('\n');
  }
  const rules = agreedRules.instructions(agreed);
  const byApp = agreedRules.byFunctions(agreed).map((d) => `"${d.what}"`).join(', ');
  if (stage === 'spec') {
    return [head, ...rules,
      'Homeroom adds the agreed sentences to the spec itself. Leave claims about who may see or change data out of "User-facing changes", drawings and labels.',
      ...(byApp ? [`The exception is ${byApp}: say in "User-facing changes" who sees and changes what there, as the request has it.`] : []),
      'In "Technical implementation" give the rules of every table, those you add included, in one JSON code block: `{ "tables": { "<name>": { "preset": ... } } }`, with the preset, its sharing keys, `viaFunctions` and `anonymous` only and no columns. The build copies it.',
      'The one thing to check is that nothing agreed above is too open. If the request clearly asks that some data be seen or changed by fewer people, do not write a spec: reply with a single line that starts with "BLOCKED:" and says which data. If it does not say, go on with what was agreed.',
    ].join('\n');
  }
  return [head, agreedRules.statement(agreed), ...rules,
    'Homeroom enforces these rules, so outside a server function write no permission checks of your own. Never use mine, hidden controls or client checks as authorization. Show a control only to people who may use it.',
    'Test each rule in tests/project.test.js with two members: what the second one must see, must not see and must not change, and that somebody who is not a member is refused.',
    ...(stage === 'followup' ? ['Homeroom supplies the agreed sentences in an updated plan. Leave claims about access out of it. Do not copy those sentences from an earlier plan.'] : []),
  ].join('\n');
}

function guidance(stage, structured = false, agreed = null) {
  if (TABLE_POLICY.read !== 'members' || TABLE_POLICY.write !== 'members') throw new Error('Unknown creation policy');
  if (stage === 'plan' && structured) return PLAN;
  if (agreed) return rulesGuidance(stage, agreed);
  const writer = 'Homeroom supplies the accepted access paragraph. Write only product behavior, design and implementation. A limit, a closing time or a turn the request asks for is behavior: write it. Omit access policy, ownership rules and permission claims from the specification, including summaries, drawings and labels. Do not copy the access paragraph from an earlier plan.';
  if (stage === 'spec') return 'The creator accepted shared data. Use the members preset. This takes precedence over earlier suggestions. ' + writer;
  const common = [
    'Homeroom tables access (takes precedence over sketches, original requests and earlier suggestions).',
    POLICY,
    'Use the members preset. Project approval, visibility, invitations and row ownership do not confer separate table rights.',
    'Never promise private rows, owner restrictions, read-only members or custom roles. Never use mine, hidden controls or client checks as authorization.',
  ];
  if (stage === 'plan') common.push(
    'Homeroom asks about data access separately. Leave it out of questions, answers, assumptions, bullets and build notes, in every language.',
    'Ask at most one applicable product question. Do not translate a privacy request into a personal view.');
  if (structured && stage === 'followup') common.push(
    'Ask about product behavior only. The shared access decision is separate. If the request needs restricted data, explain the mismatch and ask how to change the feature. Never offer a privacy setting.');
  else if (stage === 'plan' || stage === 'followup') common.push(
    'For optional choices use one of these exact pairs only when relevant and supported. Otherwise omit suggestions.',
    JSON.stringify(PRODUCT));
  if (stage !== 'plan') common.push(
    'The creator accepted shared data. Use mine only for a requested personal view. Explain that other members retain access.',
    'Check an unfiltered read and a cross-member edit with two members, and verify outsider denial.');
  if (stage === 'followup') common.push(writer);
  if (stage === 'review') common.push('Flag misleading access claims as blockers. Screenshots cannot establish data isolation.');
  return common.join('\n');
}

// A current plan. Somebody else decides access from the same words, and the
// creator reads that beside this plan: a line about it here could say
// something else.
const PLAN = [
  'Homeroom decides separately, from the same description, who can see and change each kind of data, and shows that to the creator beside your plan.',
  'So leave access out of plan lines, questions, answers, assumptions and build notes, in every language: never say that something is private, shared, hidden, or only for some people, and never ask about it.',
  'Homeroom also lists the limits the description gives (how many, how often, until when, whose turn) and shows them right under your plan lines. Leave them out of the lines and never add one: with "at most three people per shift", the line is "Sign up for a shift".',
  'Plan what the app does with the data. Ask at most two product questions, only where they apply.',
].join('\n');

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

// Require the entire statement to grant the same action on other members'
// entries. A matching prefix never licenses an exception or a second claim.
function crossMemberGrant(phrase) {
  const grant = /^(?:all )?members can (?:read|view|edit|change|update|delete|modify) (.+)$/i.exec(phrase);
  if (!grant) return false;
  const object = grant[1].toLowerCase();
  const shared = /^(?:all )?(\w+) (?:created|added) by (?:anyone|other members|any member)$/.exec(object)
    || /^all (\w+), including \1 (?:created|added) by (?:anyone|other members|any member)$/.exec(object)
    || /^their own (\w+) and (?:everyone else's|other members') \1$/.exec(object);
  return !!shared && /^(?:entries|rows|records|items|events|loans|tasks|notes|posts)$/.test(shared[1]);
}

const restrictions = [
  ['ownership', /\b(?:limited|restricted|confined) to (?:only )?(?:their|your|my|his|her|its) own\b/i],
  ['isolation', /\b(?:each|every) (?:member|user) (?:gets|has) (?:a separate|their own (?:separate|isolated)) (?:collection|account|database|data|storage|table|records|entries)\b/i],
  ['denied_action', /\b(?:other members|other users) (?:cannot|can't|may not|must not) open\b/i],
  ['exclusive_role', /\b(?:only (?:staff|members who)|(?:owners?|admins?|staff)\s*:\s*(?:full|read|write|edit|view|manage))\b/i],
  ['exclusive_role', /\b(?:(?:owners?|creators?|authors?|admins?|administrators?|users?|borrowers?|lenders?) (?:alone|only)\b|only (?:owners|creators|authors|admins|administrators|borrowers|lenders)\b)/i],
  ['outsider_grant', /\b(?:non[ -]?members?|outsiders?|guests?|visitors?|anyone|everyone on the internet) (?:can|may|are allowed to) (?:see|view|read|access|add|create|write|edit|modify|change|update|delete|remove|manage)\b/i],
  ['outsider_grant', /\b(?:entries|rows|records|data) (?:are|is) (?:public|publicly accessible)\b/i],
  ['denied_action', /\b(?:members?|users?) (?:cannot|can't|must not|may not) (?:add|create)\b/i],
  ['denied_action', /\b(?:only|never|cannot|can't|must not|may not|not allowed to) (?:alter|write|see|view|read|access|modify|edit|change|update|delete|remove|manage)\b/i],
  ['ownership', /\b(?:see|view|read|access|modify|edit|change|update|delete|remove|manage)s? [^.!?]{0,40}\b(?:they (?:created|own|added)|(?:created|added) by|belongs? to|other people's)\b/i],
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

// Attributes do not survive the prose projection. Inspect them separately,
// including labels inside the raw screen templates kept by the tokenizer.
function labelConflict(text) {
  const { tokenize } = require('../services/spec-html');
  const tokens = tokenize(text);
  for (const token of tokens) {
    if (token.type === 'raw') {
      for (const child of tokenize(token.raw)) tokens.push(child);
    }
    if (!token.attrs) continue;
    for (const key of ['aria-label', 'aria-description', 'title', 'alt', 'placeholder', 'value', 'data-steps']) {
      const reason = token.attrs[key] && conflictReason(token.attrs[key], false);
      if (reason) return reason;
    }
  }
  return null;
}

function conflictReason(text, labels = true) {
  if (!text) return null;
  const { stripInvisible, decodeEntities } = require('../services/spec-html');
  const blocks = String(text)
    .replace(/<h([1-6])\b[^>]*>/gi, (_, level) => '\n\n' + '#'.repeat(Number(level)) + ' ')
    .replace(/<\/?(?:p|div|li|br|h[1-6])\b[^>]*>/gi, '\n\n');
  // Inline tags can split a word or separate two words. Check both readings.
  const joined = blocks.replace(/<\/?(?:b|strong|em|i|span|code)\b[^>]*>/gi, '');
  return scan(joined) || (joined !== blocks ? scan(blocks) : null)
    || (labels && /<[a-z]/i.test(text) ? labelConflict(text) : null);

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
        afterSafeguard = parts[i + 1] !== '?' && (supported.some(rule => rule.test(phrase)) || crossMemberGrant(phrase)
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
  return texts.some(text => conflictReason(text));
}

// A current plan's own line or question that says who may see or change data,
// which the card beside it decides. Narrower than `conflicts`, which also
// reads "Edit your own review later" as a claim: in the 128 plans of the
// 23 December 2026 test it matched 15 lines and questions that say nothing
// about who may see or change what.
// Lines about adding stay, since every member may add everywhere.
const TOUCH = '(?:sees?|views?|reads?|opens?|edits?|changes?|updates?|deletes?|removes?|manages?)';
// So does one that says until when, or how many: "Nobody can change a vote
// after it closes" is a limit, which the plan names (PLAN).
const LIMIT = /\b(?:after|until|till|once|when|while|unless|if|before|at most|up to|no more than)\b/i;
const EVERYBODY = new RegExp("\\b(?:every ?one|every member|(?:all|any|other) (?:the )?(?:members?|people|users)|any ?one(?: else)?|others|no ?body(?: else)?|no one(?: else)?)\\b[^.;,]{0,30}\\bcan(?:not|'t)?\\b[^.;]{0,20}\\b" + TOUCH + '\\b', 'i');
const CLAIMS = [
  /\bprivate(?:ly)?\b|\bprivacy\b|\bread[ -]only\b/i,
  new RegExp('\\bonly (?:i|you|your|they|the|its|their|his|her|that|each|people|\\w+ members|members?|admins?|authors?|owners?|whoever)\\b[^.;]{0,60}\\b(?:adds?|' + TOUCH + ')\\b', 'i'),
  /\bonly (?:by )?(?:me|you)$/i,
  EVERYBODY,
  /\b(?:visible|hidden|shared) (?:only )?(?:to|from|with) (?:only )?(?:you|every|all|any|other|the (?:group|club|household|members|people|person|whole)|their person|members|people|no ?(?:body|one))/i,
];
const claimsAccess = (...texts) => texts.some((text) => {
  const said = String(text || '').replace(/’/g, "'").trim();
  return CLAIMS.some((rule) => rule.test(said) && !(rule === EVERYBODY && LIMIT.test(said)));
});

/** The same for a question: one that opens with "who" asks about it too. */
const asksAccess = ({ question, answers }) => /^who\b/i.test(String(question).trim()) || claimsAccess(question, ...answers);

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
      || (!['privacy', 'contract_shape'].includes(value.reason) && !restrictions.some(([reason]) => reason === value.reason))) return null;
  const { stage, source, reason } = value;
  return { stage, source, reason };
}

module.exports = { POLICY, BLOCKED, statement, card, cardRules, isCard, agreedOf, agreedOfCard, guidance, conflicts, claimsAccess, asksAccess, specConflict, diagnostic, productChoice };
