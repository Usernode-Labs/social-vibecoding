/**
 * A failed shots run's own reason, folded behind Show more. The card leads
 * with one short sentence (AppView._shotsSentence); this holds the screenshot
 * agent's longer account, laid out so it can be read: one sentence per line,
 * and a "name: a, b, c" sentence as a list of its items.
 *
 * Nothing here is interpreted as markup or a link: every part is a React
 * text child, so the agent's words stay text.
 */

import { Fragment, useMemo, useState, type ReactNode } from 'react';

import { useMessages } from '../../lib/i18n/react';

/** One read part of a reason: a sentence, or a heading and its list items. */
export type ReasonPart = { text: string } | { text: string; items: string[] };

const CLOSERS = new Set(['"', "'", '”', '’']);

const isSpace = (ch: string): boolean => /\s/.test(ch);

/** Whether a character after whitespace starts a new sentence rather than continuing this one. */
function startsSentence(ch: string): boolean {
  return ch === ch.toUpperCase();
}

/**
 * A sentence end outside parentheses: `.`, `!` or `?`, an optional closing
 * quote, whitespace, then a non-lowercase character. Returns the pieces with
 * their sentence punctuation kept.
 */
function splitSentences(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(') depth += 1;
    else if (ch === ')' && depth > 0) depth -= 1;
    if (depth !== 0 || (ch !== '.' && ch !== '!' && ch !== '?')) continue;
    let end = i + 1;
    if (end < text.length && CLOSERS.has(text[end])) end += 1;
    let next = end;
    while (next < text.length && isSpace(text[next])) next += 1;
    if (next === end || next >= text.length || !startsSentence(text[next])) continue;
    const part = text.slice(start, end).trim();
    if (part) out.push(part);
    start = next;
    i = next - 1;
  }
  const tail = text.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

/** The first colon outside parentheses, and the comma-separated items after it. */
function asList(sentence: string): { text: string; items: string[] } | null {
  let colon = -1;
  let depth = 0;
  for (let i = 0; i < sentence.length; i += 1) {
    const ch = sentence[i];
    if (ch === '(') depth += 1;
    else if (ch === ')' && depth > 0) depth -= 1;
    else if (ch === ':' && depth === 0) { colon = i; break; }
  }
  if (colon < 0) return null;
  const head = sentence.slice(0, colon + 1).trim();
  const rest = sentence.slice(colon + 1).trim().replace(/[.\s]+$/, '');
  const items: string[] = [];
  let start = 0;
  depth = 0;
  for (let i = 0; i < rest.length; i += 1) {
    const ch = rest[i];
    if (ch === '(') depth += 1;
    else if (ch === ')' && depth > 0) depth -= 1;
    else if (ch === ',' && depth === 0) {
      const item = rest.slice(start, i).trim();
      if (item) items.push(item);
      start = i + 1;
    }
  }
  const last = rest.slice(start).trim();
  if (last) items.push(last);
  return items.length >= 2 ? { text: head, items } : null;
}

/** A failed run's reason as readable parts. Pure, for the tests. */
export function reasonParts(text: string | null | undefined): ReasonPart[] {
  const value = typeof text === 'string' ? text.trim() : '';
  if (!value) return [];
  return splitSentences(value).map((sentence) => asList(sentence) || { text: sentence });
}

/** Show more / Show less over a run's own reason. Folded until pressed. */
export function ShotsReason({ text }: { text?: string | null }): ReactNode {
  const t = useMessages('changes');
  const [open, setOpen] = useState(false);
  const parts = useMemo(() => reasonParts(text), [text]);
  if (!parts.length) return null;
  return (
    <>
      {open ? (
        <div className="dev-shots-reason">
          {parts.map((part, index) => ('items' in part ? (
            <Fragment key={index}>
              <p>{part.text}</p>
              <ul>
                {part.items.map((item, itemIndex) => <li key={itemIndex}>{item}</li>)}
              </ul>
            </Fragment>
          ) : (
            <p key={index}>{part.text}</p>
          )))}
        </div>
      ) : null}
      <button
        type="button"
        className="dev-shots-reason-toggle"
        aria-expanded={open}
        data-shots-reason-toggle=""
        onClick={() => setOpen((was) => !was)}
      >
        {open ? t('changes:shots.reason.showLess') : t('changes:shots.reason.showMore')}
      </button>
    </>
  );
}
