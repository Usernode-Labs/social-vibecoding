// suggest: up to five things this list may still need.
//
// With the platform's AI (ctx.ai, in production only), it asks the model,
// naming the list and what is on it. Without it (a preview, `app dev`,
// `app test`), or when the model's answer has nothing usable, it suggests
// what the community adds most often to its other lists and this one does
// not have yet, spelled as it was last added. Each suggestion is kept in `suggestions`, a table only
// functions reach: the call writes, so a repeat of it (the page's retry)
// gets this answer again and never asks the AI twice.
import { titlesFrom } from './_lib/titles.js';

const MODEL = 'claude-haiku-4.5';

export default async function suggest({ list }, { db, ai, fail }) {
  const { rows: [found] } = await db.query('SELECT name FROM lists WHERE id = $1', [list]);
  if (!found) fail(404, 'no_list', 'This list is gone.', 'list');
  const { rows: have } = await db.query(
    'SELECT title FROM items WHERE list = $1 ORDER BY created_at LIMIT 100', [list]);

  let titles = [];
  let source = 'history';
  if (ai) {
    const answer = await ai.messages({
      model: MODEL,
      max_tokens: 200,
      messages: [{
        role: 'user',
        content: `A shared grocery list called "${found.name}" has: ${have.map((r) => r.title).join(', ') || 'nothing yet'}. `
          + 'Suggest up to five other things to buy. Answer with a JSON array of short item names and nothing else.',
      }],
    });
    titles = titlesFrom(answer, have.map((r) => r.title));
    if (titles.length) source = 'ai';
  }
  if (!titles.length) {
    const { rows } = await db.query(
      `SELECT (array_agg(title ORDER BY created_at DESC, id DESC))[1] AS title
         FROM items
        WHERE list <> $1
          AND lower(title) NOT IN (SELECT lower(title) FROM items WHERE list = $1)
        GROUP BY lower(title)
        ORDER BY count(*) DESC, lower(title)
        LIMIT 5`,
      [list]);
    titles = rows.map((r) => r.title);
  }
  await db.query(
    'INSERT INTO suggestions (list, titles, source) VALUES ($1, $2::jsonb, $3)',
    [list, JSON.stringify(titles), source]);
  return { source, titles };
}
