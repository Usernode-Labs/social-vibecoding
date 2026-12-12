'use strict';

const { randomUUID } = require('node:crypto');
const { guidance, conflicts, POLICY, statement, productChoice } = require('./access');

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
  if (!context || !parsed) return parsed;
  if (parsed.action === 'ask') {
    const { question, answers } = clarification([{ question: parsed.reply }]);
    return { ...parsed, reply: question, answers };
  }
  if (!conflicts(parsed.reply, parsed.summary, parsed.title)) return parsed;
  return { ...parsed, reply: POLICY, summary: null, title: null };
}

function prepare(context, plan) {
  if (!context || !plan) return plan;
  const clean = text => !conflicts(text);
  const bullets = plan.bullets.filter(clean);
  const product = plan.questions.map(q => productChoice(q.question)).filter(Boolean).slice(0, 1);
  // The first slot is a required decision, outside the model's answer
  // vocabulary. Only a fresh, positive tap sends this revision's identifier.
  const solo = context.audience === 'solo';
  const question = {
    accessId: 'members:' + randomUUID(),
    solo,
    question: statement(solo),
    answers: ['Change my request', 'Use shared data'],
  };
  return {
    ...plan,
    bullets: bullets.length ? bullets : ['Build the requested features with shared entries.'],
    questions: [question, ...product],
    assumptions: (plan.assumptions || []).filter(clean),
    buildNote: (plan.buildNote || '').split('\n').filter(clean).join('\n') || 'Build the agreed features with shared data.',
  };
}

function verdict(context, parsed) {
  if (!context) return parsed;
  if (parsed.verdict === 'question') {
    // Both the thread renderer and the DM prefer the nested pair over the
    // top-level question. Emit a single canonical representation for both.
    const q = clarification(parsed.plan?.questions || [parsed]);
    return { ...parsed, plan: null, question: q.question, questionDefault: null, questionAnswers: q.answers };
  }
  if (parsed.verdict !== 'ready') return parsed;
  const plan = prepare(context, { bullets: parsed.plan?.bullets || parsed.assumptions || [],
    questions: parsed.plan?.questions || [], buildNote: parsed.buildNote, assumptions: parsed.assumptions });
  return { ...parsed, plan, buildNote: plan.buildNote, assumptions: plan.assumptions };
}

function accepts(questions, answers) {
  const id = questions?.[0]?.accessId;
  return typeof id === 'string' && /^members:[a-f0-9-]{36}$/.test(id) && answers?.[0] === id
    && questions[0].question === statement(questions[0].solo)
    && questions[0].answers?.[1] === 'Use shared data'
    && Array.isArray(answers) && answers.length <= questions.length && questions.length <= 2
    && questions.slice(1).every((q, i) => {
      const safe = productChoice(q.question);
      return safe && Array.isArray(q.answers) && safe.answers.length === q.answers.length && safe.answers.every((a, j) => q.answers[j] === a)
        && (!answers[i + 1] || safe.answers.includes(answers[i + 1]));
    });
}

function approved(plan) {
  return !!plan?.accessDecision && accepts(plan.questions, [plan.accessDecision]);
}

module.exports = { prepare, verdict, accepts, approved, guidance, followup };
