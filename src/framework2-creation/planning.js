'use strict';

const { randomUUID } = require('node:crypto');
const { guidance, conflicts, POLICY } = require('./access');

function prepare(context, plan) {
  if (!context || !plan) return plan;
  const clean = text => !conflicts(text);
  const bullets = plan.bullets.filter(clean);
  const product = plan.questions.filter(q => clean(q.question) && q.answers.every(clean)).slice(0, 1);
  // The first slot is a required decision, outside the model's answer
  // vocabulary. Only a fresh, positive tap sends this revision's identifier.
  const solo = context.audience === 'solo';
  const question = {
    accessId: 'members:' + randomUUID(),
    solo,
    question: (solo ? "You're the only member today. " : '') + POLICY,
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
  if (parsed.verdict === 'question' && conflicts(parsed.question, parsed.questionAnswers, parsed.questionDefault)) {
    return { ...parsed, question: 'What should the app do with entries that every member can read and change?',
      questionDefault: null, questionAnswers: [] };
  }
  if (parsed.verdict !== 'ready') return parsed;
  const plan = prepare(context, { bullets: parsed.plan?.bullets || parsed.assumptions || [],
    questions: parsed.plan?.questions || [], buildNote: parsed.buildNote, assumptions: parsed.assumptions });
  return { ...parsed, plan, buildNote: plan.buildNote, assumptions: plan.assumptions };
}

function accepts(questions, answers) {
  const id = questions?.[0]?.accessId;
  return typeof id === 'string' && /^members:[a-f0-9-]{36}$/.test(id) && answers?.[0] === id
    && questions.slice(1).every((q, i) => !answers[i + 1] || q.answers.includes(answers[i + 1]));
}

function approved(plan) {
  return !!plan?.accessDecision && accepts(plan.questions, [plan.accessDecision]);
}

module.exports = { prepare, verdict, accepts, approved, guidance };
