// The item names in a model's answer (the Messages API's shape: `content`, a
// list of blocks, the text ones holding a JSON array), without the ones the
// list already has, at most five, each cut to the items table's 200
// characters.
export function titlesFrom(answer, existing) {
  const text = (answer && Array.isArray(answer.content) ? answer.content : [])
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('');
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start === -1 || end <= start) return [];
  let parsed;
  try { parsed = JSON.parse(text.slice(start, end + 1)); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  const have = new Set(existing.map((t) => t.toLowerCase()));
  const out = [];
  for (const v of parsed) {
    if (typeof v !== 'string') continue;
    const t = v.trim().slice(0, 200);
    if (!t || have.has(t.toLowerCase())) continue;
    have.add(t.toLowerCase());
    out.push(t);
    if (out.length === 5) break;
  }
  return out;
}
