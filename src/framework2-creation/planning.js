'use strict';

const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { guidance, conflicts, claimsAccess, asksAccess, POLICY, statement, card, isCard, productChoice } = require('./access');

const { VERSION, priorCard } = require('./eligibility');
const limitsQuestion = require('./limits-question');

// Only the server creates an access question. Preserve the product choices
// parsed by the planner without carrying through any model-supplied metadata.
function productQuestions(questions) {
  return questions.map(({ question, answers }) => ({ question, answers }));
}

const CLARIFY = 'What should the app do with entries that every member can read and change?';

function clarification(questions) {
  const choice = questions.map(q => productChoice(q.question)).find(Boolean);
  if (choice) return choice;
  // Keep short product blockers as open questions. Never forward model
  // answers or a suggested default, even for an apparently harmless prompt.
  const short = questions.find(q => !conflicts(q.question)
    && /^(?:which|what) [a-z-]{2,32}\?$/i.test(q.question)
    && !/access|role|member|owner|user|people|person|privacy|admin|visibility|audience/i.test(q.question));
  return { question: short?.question || CLARIFY, answers: [] };
}

function followup(context, parsed) {
  if (!context || !parsed || context.version === VERSION) return parsed;
  if (parsed.action === 'ask') {
    const { question, answers } = clarification([{ question: parsed.reply }]);
    return { ...parsed, reply: question, answers };
  }
  if (!conflicts(parsed.reply, parsed.summary, parsed.title)) return parsed;
  return { ...parsed, reply: POLICY, summary: null, title: null };
}

// `agreed` is who sees and changes each kind of data (rules-question.js),
// null where nobody asks: a project made from a design, and the demo cards.
// `limits` are the request's own (limits-question.js), under the plan's lines.
function prepare(context, plan, agreed = null, limits = []) {
  if (!context || !plan) return plan;
  const structured = context.version === VERSION;
  // The card says who sees and changes what. A line or a question of the
  // plan's own about it, which the planner still writes at times, would be a
  // second answer beside it.
  const clean = text => !(structured ? claimsAccess(text) : conflicts(text));
  const bullets = (structured ? limitsQuestion.under(plan.bullets, limits) : plan.bullets).filter(clean);
  const product = structured ? productQuestions(plan.questions).filter(q => !asksAccess(q)) : plan.questions.map(q => productChoice(q.question)).filter(Boolean).slice(0, 1);
  // The first slot is a required decision, outside the model's answer
  // vocabulary. Only a fresh, positive tap sends this revision's identifier.
  const { preset, ...asked } = card(context.audience === 'solo', structured ? agreed : null);
  const question = {
    ...(structured ? { contractVersion: VERSION, preset } : {}),
    accessId: 'members:' + randomUUID(),
    ...asked,
  };
  return {
    ...plan,
    bullets: bullets.length ? bullets : [structured ? 'Build the features you described.' : 'Build the requested features with shared entries.'],
    questions: [question, ...product],
    assumptions: (plan.assumptions || []).filter(clean),
    buildNote: structured ? plan.buildNote : (plan.buildNote || '').split('\n').filter(clean).join('\n') || 'Build the agreed features with shared data.',
  };
}

function verdict(context, parsed, agreed = null, limits = []) {
  if (!context) return parsed;
  if (parsed.verdict === 'question') {
    if (context.version === VERSION) return parsed;
    // Both the thread renderer and the DM prefer the nested pair over the
    // top-level question. Emit a single canonical representation for both.
    const q = clarification(parsed.plan?.questions || [parsed]);
    return { ...parsed, plan: null, question: q.question, questionDefault: null, questionAnswers: q.answers };
  }
  if (parsed.verdict !== 'ready') return parsed;
  const plan = prepare(context, { bullets: parsed.plan?.bullets || parsed.assumptions || [],
    questions: parsed.plan?.questions || [], buildNote: parsed.buildNote, assumptions: parsed.assumptions }, agreed, limits);
  if (context.version === VERSION) Object.assign(plan, require('./main-action').property(parsed.plan?.mainAction));
  return { ...parsed, plan, buildNote: plan.buildNote, assumptions: plan.assumptions };
}

// The transport allows one consent token in addition to two product
// choices. Only accepts() and the stored plan can authorize a build.
function planAnswers(answers) {
  if (!Array.isArray(answers)) return [];
  return answers.slice(0, /^members:[a-f0-9-]{36}$/.test(answers[0]) ? 3 : 2);
}

function accepts(questions, answers) {
  const id = questions?.[0]?.accessId;
  const structured = questions?.[0]?.contractVersion === VERSION;
  return typeof id === 'string' && /^members:[a-f0-9-]{36}$/.test(id) && answers?.[0] === id
    && (structured ? isCard(questions[0])
      : questions[0].question === statement(questions[0].solo) && questions[0].answers?.[1] === 'Use shared data')
    && Array.isArray(answers) && answers.length <= questions.length && questions.length <= (structured ? 3 : 2)
    && questions.slice(1).every((q, i) => {
      if (structured) return !q.accessId && !q.preset && !q.contractVersion
        && Array.isArray(q.answers) && q.answers.length >= 2
        && (!answers[i + 1] || q.answers.includes(answers[i + 1]));
      const safe = productChoice(q.question);
      return safe && Array.isArray(q.answers) && safe.answers.length === q.answers.length && safe.answers.every((a, j) => q.answers[j] === a)
        && (!answers[i + 1] || safe.answers.includes(answers[i + 1]));
    });
}

function approved(plan, context) {
  if (!plan?.accessDecision || !accepts(plan.questions, [plan.accessDecision])) return false;
  if (context?.version !== VERSION) return true;
  const question = plan.questions[0];
  if (Object.hasOwn(plan, 'access')) {
    return question.contractVersion === VERSION && plan.access?.version === VERSION && plan.access.preset === question.preset
      && isDeepStrictEqual(plan.access.data, question.data);
  }
  // The preceding worker could approve either generation of card, but only
  // with its original product vocabulary. Require the complete stored tap.
  if (question.preset === 'rules' || (question.contractVersion !== VERSION && !priorCard(question))) return false;
  if (!Array.isArray(plan.chosen) || plan.chosen.length !== plan.questions.length) return false;
  const [choice, product] = plan.chosen;
  if (choice?.question !== question.question || choice.answer !== question.answers[1] || choice.suggested !== false) return false;
  const [, ...products] = plan.questions;
  if (products.length === 0) return true;
  const safe = productChoice(products[0].question);
  return products.length === 1 && !!safe && product?.question === safe.question
    && safe.answers.includes(product.answer) && safe.answers.length === products[0].answers.length
    && safe.answers.every((answer, i) => answer === products[0].answers[i]);
}

module.exports = { prepare, verdict, planAnswers, accepts, approved, guidance, followup };
