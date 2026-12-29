/**
 * What a change does to who can see and change an app's data, for the people
 * who decide on it: drawn right under the change's name on the voting card
 * (../../review-flow/review-flow.tsx), on its own page
 * (../topic/change-head.tsx) and in its section on a request's page
 * (../topic/thread-changes.tsx), so the three cannot differ.
 *
 * The server works it out from the version up for the vote
 * (src/framework2-platform/change-access.js) and sends codes; the words are
 * here. What opens or removes something comes first and is never folded away.
 * One that changes nothing says so in one line, and a change of an app whose
 * rules Homeroom does not hold draws nothing. It informs: nothing here is
 * pressed to approve.
 */
import { useState, type ReactNode } from 'react';

import { ArrowRightIcon } from '@/components/ui/icons';
import { StateTag } from '@/components/ui/state-tag';
import { useMessages } from '../../../lib/i18n/react';
import { listText } from '../../../lib/i18n/runtime';

type Right = 'read' | 'add' | 'edit' | 'remove';
/** Who holds something (src/framework2/access-changes.js says what `to` may hold). */
interface Holders { to: string[]; via: string[] }
type AccessRow =
  | { rights: string[]; before: Holders | null; after: Holders; more?: boolean }
  | { use: true; before: Holders | null; after: Holders }
  | { table: string; before: Right[] | null; after: Right[] };
export type AccessEffect = 'wider' | 'changed' | 'gone' | 'code' | 'narrower' | 'new';
export interface AccessItem {
  kind: 'list' | 'function';
  name: string;
  title: string;
  effect: AccessEffect;
  rows: AccessRow[];
  /** The list whose rows this one's go with. */
  of?: string;
  code?: 'changed' | 'maybe' | null;
  /** Set when all that changes is whether previews hold a copy of its rows. */
  previews?: 'empty' | 'copied';
}
export interface ChangeAccess {
  state: 'changes' | 'same' | 'unknown';
  /** The app's first version: everything in it is new. */
  first: boolean;
  items: AccessItem[];
}

/** The server's answer, or null when this build cannot draw it. Pure. */
export function readAccess(value: unknown): ChangeAccess | null {
  const v = value as ChangeAccess | null | undefined;
  if (!v || typeof v !== 'object' || !['changes', 'same', 'unknown'].includes(v.state)) return null;
  return { state: v.state, first: !!v.first, items: Array.isArray(v.items) ? v.items : [] };
}

/** How many are drawn before the rest folds, where room is short. */
const FEW = 2;

/** Never folded away: what opens, removes, or may do something else to data that was there. */
const LOUD: ReadonlySet<AccessEffect> = new Set(['wider', 'changed', 'gone', 'code']);

/** What is drawn at rest: everything loud, which the server sends first, then others up to a few. Pure. */
export function atRest(items: AccessItem[], few: number = FEW): AccessItem[] {
  const loud = items.filter((i) => LOUD.has(i.effect)).length;
  const shown = Math.max(loud, few);
  // Folding one away saves nothing: its line would take the same room.
  return items.length - shown <= 1 ? items : items.slice(0, shown);
}

const TAG: ReadonlyMap<AccessEffect, string> = new Map([
  ['wider', 'changes:access.tag.wider'],
  ['changed', 'changes:access.tag.changed'],
  ['new', 'changes:access.tag.new'],
  ['narrower', 'changes:access.tag.narrower'],
  ['gone', 'changes:access.tag.gone'],
  ['code', 'changes:access.tag.code'],
]);

/** Each set of rights is a message of its own: no language joins verbs the way another does. */
const RIGHTS: ReadonlyMap<string, string> = new Map([
  ['read', 'changes:access.can.read'],
  ['add', 'changes:access.can.add'],
  ['edit', 'changes:access.can.edit'],
  ['remove', 'changes:access.can.remove'],
  ['read,add', 'changes:access.can.readAdd'],
  ['read,edit', 'changes:access.can.readEdit'],
  ['read,remove', 'changes:access.can.readRemove'],
  ['add,edit', 'changes:access.can.addEdit'],
  ['add,remove', 'changes:access.can.addRemove'],
  ['edit,remove', 'changes:access.can.editRemove'],
  ['read,add,edit', 'changes:access.can.readAddEdit'],
  ['read,add,remove', 'changes:access.can.readAddRemove'],
  ['read,edit,remove', 'changes:access.can.readEditRemove'],
  ['add,edit,remove', 'changes:access.can.addEditRemove'],
  ['read,add,edit,remove', 'changes:access.can.all'],
]);

const WHO: ReadonlyMap<string, string> = new Map([
  ['anyone', 'changes:access.who.anyone'],
  ['members', 'changes:access.who.members'],
  ['admins', 'changes:access.who.admins'],
  ['author', 'changes:access.who.author'],
  ['people', 'changes:access.who.people'],
  ['owner', 'changes:access.who.owner'],
  ['self', 'changes:access.who.self'],
  ['nobody', 'changes:access.who.nobody'],
]);

type Say = ReturnType<typeof useMessages>;

function whoText(word: string, t: Say): string {
  if (word.startsWith('own:')) return t('changes:access.who.own', { who: whoText(word.slice(4), t) });
  if (word.startsWith('role:')) return word.slice(5);
  const id = WHO.get(word);
  return id ? t(id) : word;
}

function holdersText(h: Holders, t: Say): string {
  if (h.to.includes('functions')) return t('changes:access.who.functions', { names: listText(h.via) });
  return listText(h.to.map((w) => whoText(w, t)));
}

const ORDER = ['read', 'add', 'edit', 'remove'];

/** A list row's rights as lines of their own: seeing and changing in one, the rest one each. */
function rightLines(rights: string[], t: Say): string[] {
  const id = RIGHTS.get(ORDER.filter((r) => rights.includes(r)).join(','));
  return [
    ...(id ? [t(id)] : []),
    ...(rights.includes('named') ? [t('changes:access.can.named')] : []),
    ...rights.filter((r) => r.startsWith('give:')).map((r) => t('changes:access.can.give', { role: r.slice(5) })),
  ];
}

const canText = (rights: Right[], t: Say): string => {
  const id = RIGHTS.get(ORDER.filter((r) => rights.includes(r as Right)).join(','));
  return id ? t(id) : t('changes:access.can.nothing');
};

/** One fact: what, then who before and who now. A fact with no before is new. */
function Fact({ what, before, after }: { what: string; before: string | null; after: string }): ReactNode {
  const t = useMessages('changes');
  return (
    <div className="access-fact">
      <dt>{what}</dt>
      <dd>
        {before ? (
          <>
            <span className="sr-only">{t('changes:access.before')}</span>
            <span className="access-was">{before}</span>
            <ArrowRightIcon className="access-arrow" aria-hidden="true" />
            <span className="sr-only">{t('changes:access.now')}</span>
          </>
        ) : null}
        <span className="access-now">{after}</span>
      </dd>
    </div>
  );
}

function rowFacts(row: AccessRow, t: Say): { what: string; before: string | null; after: string }[] {
  if ('table' in row) {
    return [{ what: t('changes:access.can.inList', { list: row.table }), before: row.before ? canText(row.before, t) : null, after: canText(row.after, t) }];
  }
  const before = row.before ? holdersText(row.before, t) : null;
  const after = holdersText(row.after, t);
  return ('use' in row ? [t('changes:access.can.use')] : rightLines(row.rights, t)).map((what) => ({ what, before, after }));
}

/** Whether somebody can now see, change or delete what was in a list before the change. Pure. */
export function opensEarlier(item: AccessItem): boolean {
  return item.kind === 'list' && item.effect === 'wider'
    && item.rows.some((row) => 'rights' in row && !!row.more && row.rights.some((r) => r === 'read' || r === 'edit' || r === 'remove'));
}

/** What an item is, under its name, where the name alone does not say. */
function note(item: AccessItem, t: Say): string | null {
  if (item.effect === 'gone') return item.kind === 'list' ? t('changes:access.note.listGone') : null;
  if (item.kind === 'function' && item.effect !== 'code') return t('changes:access.note.action');
  if (item.previews) return t(item.previews === 'empty' ? 'changes:access.note.previewsEmpty' : 'changes:access.note.previewsCopied');
  if (item.of) return t('changes:access.note.of', { list: item.of });
  return null;
}

function Item({ item, first }: { item: AccessItem; first: boolean }): ReactNode {
  const t = useMessages('changes');
  const said = note(item, t);
  const facts = item.rows.flatMap((row) => rowFacts(row, t));
  const tag = TAG.get(item.effect);
  return (
    <li className="access-item" data-access-item={item.name} data-access-effect={item.effect}>
      <p className="access-name">
        <span>{item.title}</span>
        {tag && !(first && item.effect === 'new') ? <StateTag state={item.effect === 'wider' ? 'needs' : 'plain'}>{t(tag)}</StateTag> : null}
      </p>
      {said ? <p className="access-note">{said}</p> : null}
      {opensEarlier(item) ? <p className="access-note">{t('changes:access.note.earlier')}</p> : null}
      {facts.length ? <dl className="access-facts">{facts.map((f) => <Fact key={f.what} {...f} />)}</dl> : null}
      {item.code ? <p className="access-note">{t(item.code === 'changed' ? 'changes:access.note.code' : 'changes:access.note.codeMaybe')}</p> : null}
      {item.effect === 'changed' && !item.previews ? <p className="access-note">{t('changes:access.note.unsaid')}</p> : null}
    </li>
  );
}

/** `short`: where room is short, what opens nothing folds past the first few. */
export function AccessChanges({ value, short = false }: { value: unknown; short?: boolean }): ReactNode {
  const t = useMessages('changes');
  const [all, setAll] = useState(false);
  const access = readAccess(value);
  if (!access) return null;
  if (access.state !== 'changes' || !access.items.length) {
    return (
      <p className="access-quiet" data-access={access.state}>
        {t(access.state === 'unknown' ? 'changes:access.unknown' : access.first ? 'changes:access.none' : 'changes:access.same')}
      </p>
    );
  }
  const shown = short && !all ? atRest(access.items) : access.items;
  const rest = access.items.length - shown.length;
  return (
    <section className="access" data-access="changes" aria-label={t('changes:access.title')}>
      <h3 className="access-title">{t('changes:access.title')}</h3>
      <ul className="access-items">{shown.map((item) => <Item key={`${item.kind}:${item.name}`} item={item} first={access.first} />)}</ul>
      {rest ? (
        <button type="button" className="access-more" data-access-more="" onClick={() => setAll(true)}>
          {t('changes:access.more', { count: rest })}
        </button>
      ) : null}
    </section>
  );
}
