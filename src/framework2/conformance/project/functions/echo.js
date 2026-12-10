// The input as the function received it, who called, and what the engine
// gives a function: no fetch, and no internationalization API, since no
// function of this project names it (a comment naming it would count).
// The probe's name is made at run time: the runner's bundler (esbuild's
// --minify-syntax) folds a concatenation of literals, and even
// String.fromCharCode of numbers, into the name itself, which would count.
const INTL_NAME = ['I', 'n', 't', 'l'].join('');

export default async function echo(input, ctx) {
  let fetchRefused = false;
  try { await fetch('https://example.invalid/'); } catch { fetchRefused = true; }
  const intl = typeof globalThis[INTL_NAME] !== 'undefined';
  return { input, user: ctx.user, role: ctx.role, fetchRefused, intl, hasAi: !!ctx.ai, now: ctx.now instanceof Date };
}
