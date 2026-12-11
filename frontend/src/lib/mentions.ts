/**
 * What `@name` in written text names: the ONE definition the browser reads a
 * mention by. The server's twin is src/services/mentions.js, and
 * tests/mention-grammar.test.js holds the two to the same table of cases.
 *
 * THE GRAMMAR. An `@` that no letter, digit or underscore (in any script)
 * comes straight before, so `ada@example.com` names nobody, then a name:
 * letters, digits and underscores, with hyphens and dots allowed INSIDE it.
 * A name starts and ends with a letter, digit or underscore, so punctuation
 * after it is not part of it: "@usernode-capture." "@usernode-capture," and
 * "@usernode-capture-" at a line end all name usernode-capture. Hyphens and
 * dots because the names people already hold have them (the platform's own
 * accounts such as usernode-capture, dotted legacy names); a name chosen
 * today has neither (src/services/usernames.js).
 *
 * WHICH PERSON. The server resolves a name with a hyphen or a dot in it to
 * the longest name somebody holds ("@evan-thanks" notifies evan when nobody
 * holds evan-thanks). Drawing a message, the browser has no user table, so a
 * mention is linked as the whole name that was written.
 *
 * "@Homeroom bot", the bot's display name as the composer writes it, is one
 * mention.
 *
 * Imported for its side effect by main.tsx: public/js/group-chat.js is a
 * classic script that cannot import from this bundle, so the definition is
 * also published on `window.UsernodeReact.mentions`.
 */

/** The characters a name starts and ends with. */
export const WORD_CHARS = 'A-Za-z0-9_';
/** The characters a name may also hold inside it. */
export const JOINER_CHARS = '.-';
/** users.username is VARCHAR(255). */
export const MAX_NAME_LEN = 255;

// A name is WORD (JOINER* WORD)*, at most MAX_NAME_LEN long; one that runs on
// past that is no name (the lookahead), rather than its first 255 characters.
const NAME_SOURCE = `[${WORD_CHARS}](?:[${WORD_CHARS}${JOINER_CHARS}]{0,${MAX_NAME_LEN - 2}}[${WORD_CHARS}])?(?![${WORD_CHARS}])`;
export const MENTION_SOURCE = `(?<![\\p{L}\\p{N}_])@(${NAME_SOURCE}(?:(?<=homeroom) bot(?![\\p{L}\\p{N}_]))?)`;

export function mentionRegex(): RegExp {
  return new RegExp(MENTION_SOURCE, 'giu');
}

export interface MentionToken {
  /** The name as written, without its `@`. */
  name: string;
  /** Where its `@` is. */
  index: number;
  /** Just past the name. */
  end: number;
}

/** Every mention in `text`, in order. */
export function mentionTokens(text: string): MentionToken[] {
  if (!text || typeof text !== 'string') return [];
  const out: MentionToken[] = [];
  const re = mentionRegex();
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    out.push({ name: m[1], index: m.index, end: m.index + m[0].length });
  }
  return out;
}

/** `text` with every mention, `@` and name, replaced by `by(token)`. */
export function replaceMentions(text: string, by: (token: MentionToken) => string): string {
  let out = '';
  let pos = 0;
  for (const token of mentionTokens(text)) {
    out += text.slice(pos, token.index) + by(token);
    pos = token.end;
  }
  return out + String(text || '').slice(pos);
}

try {
  const host = window as any;
  host.UsernodeReact = host.UsernodeReact || {};
  host.UsernodeReact.mentions = { mentionTokens, replaceMentions };
} catch { /* no window (Node, the prerender pass) */ }
