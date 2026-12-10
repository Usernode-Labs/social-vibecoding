/**
 * NEW MESSAGE (10 Dec 2026, MESSAGES IS THE WORKSHOP'S CARD, option A).
 * Where nothing is open, the pane beside the list is a new message, as a
 * project's Workshop stands New chat beside its List
 * (../dev-board/list/beside-chat.tsx): it replaced "Your messages", the
 * guide whose Direct message and Group chat rows opened the create dialog.
 *
 *   ‹ (Back, only where it stands over the list)
 *
 *          Who do you want to talk to?
 *   [ To  @ada ×  A name, or several for a group ]
 *   ( ◉ ada ) ( ◉ lin ) ( ◉ jo )            ← suggested people
 *   Looking for a project's chat? Each community's Discussion is on its own page.
 *
 *   [ Write your first message               ↑ ]   ← the reply box, at the foot
 *
 * ONE TO FIELD COVERS BOTH KINDS: one person is a direct message, several
 * make a group (named after them until its owner renames it, from the
 * group's ⋯). Nothing is made until the send, which is the create dialog's
 * own two calls and then the first message (./store.ts startConversation),
 * so there is no new endpoint and the server's consent rules answer as
 * before. The people are found as the dialog finds them
 * (`/api/users/search?scope=messages`), and suggested from the people of
 * the conversations already in the list, which are in memory: the people
 * you talk to, most recent first. The bot is never one of them: it is not
 * drawn on Messages.
 *
 * The create dialog (./create-dialog.tsx) stays, for its blocked people,
 * which the quiet line at the foot of the question opens.
 *
 * Where it stands: beside the list from 768px wherever the Workshop would
 * stand its chat beside its List (../dev-board/workshop/side-room.ts),
 * otherwise over the list as the whole card, opened by New message and
 * closed by Back; on a phone it is the drawer's second level, as a
 * conversation is (./phone-drawer.tsx), and the header's arrow is its Back.
 * Whether it is open over the list is this module's store, not an address:
 * `#messages` keeps meaning the list.
 *
 * Its first render reads nothing: the store is closed and the list is not
 * read yet, so the prerendered document and the first client render agree.
 */

import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';

import { ChatComposerBar } from '@/components/ui/chat';
import { ArrowUpIcon, XIcon } from '@/components/ui/icons';

import { RichMessage, useMessages } from '../../lib/i18n/react';
import { plainErrorText } from '../../lib/error-text';
import { enterSends, useEnterSends } from '../../lib/enter-sends';
import { useAutoGrow } from '../../lib/use-auto-grow';
import { InlineError } from '../apps/load-error';
import { PageBackButton } from '../dev-board/workshop/page-back';
import * as api from './api';
import { senderName, UserAvatar } from './format';
import { useNewMessage } from './new-message-store';
import { startConversation, useMessagesSnapshot } from './store';
import type { ConversationSummary, ConversationUser } from './types';

/** How many people the pane suggests. */
export const SUGGESTED_PEOPLE = 5;
/** A group's name is the server's 80 characters at most (services/conversations.js normalizeTitle). */
const GROUP_TITLE_MAX = 80;

/**
 * The people to suggest: the others in the conversations listed, in the
 * list's order (newest first), each once, up to `limit`. A person who has
 * not joined yet, the viewer, a bot and whoever is chosen already are left
 * out. Pure, for the tests.
 */
export function suggestedPeople(
  conversations: readonly Pick<ConversationSummary, 'kind' | 'members' | 'membershipStatus' | 'homeroomBot' | 'peer'>[],
  viewerId: number,
  chosen: readonly { id: number }[] = [],
  limit = SUGGESTED_PEOPLE,
): ConversationUser[] {
  const seen = new Set<number>([viewerId, ...chosen.map((person) => person.id)]);
  const out: ConversationUser[] = [];
  for (const conversation of conversations) {
    if (conversation.kind === 'channel' || conversation.homeroomBot || conversation.membershipStatus !== 'member') continue;
    const people = [
      ...(conversation.peer ? [conversation.peer] : []),
      ...conversation.members.filter((member) => member.status === 'member'),
    ];
    for (const person of people) {
      const id = Number(person.id);
      if (!id || person.bot || person.unnamed || seen.has(id)) continue;
      seen.add(id);
      out.push(person);
      if (out.length >= limit) return out;
    }
  }
  return out;
}

/** A new group's name: the people in it, cut to the server's length. Pure, for the tests. */
export function groupTitleFor(people: readonly Pick<ConversationUser, 'username'>[]): string {
  const names = people.map((person) => person.username).filter(Boolean).join(', ');
  if (names.length <= GROUP_TITLE_MAX) return names;
  return `${names.slice(0, GROUP_TITLE_MAX - 1).trimEnd()}…`;
}

function useUserSearch(query: string) {
  const [users, setUsers] = useState<ConversationUser[]>([]);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    const q = query.trim();
    if (!q) { setUsers([]); setLoading(false); return undefined; }
    let alive = true;
    const timer = window.setTimeout(async () => {
      setLoading(true);
      try {
        const result = await api.searchUsers(q);
        if (alive) setUsers(result);
      } catch { if (alive) setUsers([]); }
      finally { if (alive) setLoading(false); }
    }, 180);
    return () => { alive = false; window.clearTimeout(timer); };
  }, [query]);
  return { users, loading };
}

function openBlockedPeople(): void {
  window.UsernodeReact?.dialogs?.messagesCreate?.open('blocked');
}

export function NewMessagePane({ onBack }: { onBack: () => void }): ReactNode {
  const t = useMessages('messages');
  const snap = useMessagesSnapshot();
  const { nonce } = useNewMessage();
  const [people, setPeople] = useState<ConversationUser[]>([]);
  const [query, setQuery] = useState('');
  const [words, setWords] = useState('');
  const [active, setActive] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const toRef = useRef<HTMLInputElement>(null);
  const boxRef = useRef<HTMLTextAreaElement>(null);
  const listId = useId();
  const enterKey = useEnterSends();
  useAutoGrow(boxRef, words);
  const search = useUserSearch(query);
  const viewerId = typeof window !== 'undefined' ? Number(window.App?.user?.id) || 0 : 0;
  const results = useMemo(
    () => search.users.filter((user) => !user.bot && user.id !== viewerId && !people.some((person) => person.id === user.id)).slice(0, 8),
    [search.users, people, viewerId],
  );
  const suggestions = useMemo(
    () => suggestedPeople(snap.conversations, viewerId, people),
    [snap.conversations, viewerId, people],
  );
  // New message pressed: the cursor goes to To, where the conversation starts.
  useEffect(() => {
    if (nonce) toRef.current?.focus({ preventScroll: true });
  }, [nonce]);
  useEffect(() => { setActive(0); }, [query, results.length]);

  const add = (person: ConversationUser) => {
    setPeople((current) => (current.some((item) => item.id === person.id) ? current : [...current, person].slice(0, 99)));
    setQuery('');
    setError('');
    toRef.current?.focus({ preventScroll: true });
  };
  const remove = (id: number) => {
    setPeople((current) => current.filter((person) => person.id !== id));
    toRef.current?.focus({ preventScroll: true });
  };
  const listOpen = !!query.trim();
  const onToKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' && results.length) { event.preventDefault(); setActive((i) => (i + 1) % results.length); return; }
    if (event.key === 'ArrowUp' && results.length) { event.preventDefault(); setActive((i) => (i - 1 + results.length) % results.length); return; }
    if (event.key === 'Enter') {
      event.preventDefault();
      if (results[active]) add(results[active]);
      else if (!query.trim() && people.length) boxRef.current?.focus();
      return;
    }
    if (event.key === 'Escape' && query) { event.preventDefault(); setQuery(''); return; }
    if (event.key === 'Backspace' && !query && people.length) setPeople((current) => current.slice(0, -1));
  };

  const ready = people.length > 0 && !!words.trim() && !busy;
  async function send(event?: FormEvent) {
    event?.preventDefault();
    if (!ready) return;
    setBusy(true); setError('');
    try {
      const { sent } = await startConversation(people, words, groupTitleFor(people));
      setPeople([]); setWords(''); setQuery('');
      if (!sent) window.PlatformUI?.toast?.(t('messages:newMessage.notSent'));
    } catch (err) {
      setError(plainErrorText(err, people.length > 1 ? t('messages:create.error.group') : t('messages:create.error.direct')));
    } finally { setBusy(false); }
  }

  const placeholder = !people.length
    ? t('messages:newMessage.box.placeholder')
    : people.length === 1
      ? t('messages:newMessage.box.toPerson', { username: people[0].username })
      : t('messages:newMessage.box.toGroup');

  return (
    <section className="flex messages-thread-pane messages-no-selection messages-new-pane" data-messages-new="" aria-label={t('messages:inbox.new.button')}>
      <div className="messages-new-top">
        <PageBackButton label={t('core:header.drawer.messages')} onBack={onBack} data-messages-back="" />
      </div>
      <div className="messages-new-body">
        <div className="messages-new-ask">
          <h2 className="messages-new-q">{t('messages:newMessage.question')}</h2>
          <div className="messages-new-to-wrap">
            <label className="messages-new-to" data-messages-new-to="">
              <span className="messages-new-to-word">{t('messages:newMessage.to')}</span>
              {people.map((person) => (
                <button
                  key={person.id}
                  type="button"
                  className="messages-new-person"
                  data-messages-new-person={person.id}
                  aria-label={t('messages:newMessage.remove', { name: senderName(person) })}
                  title={t('messages:newMessage.remove', { name: senderName(person) })}
                  onClick={(e) => { e.preventDefault(); remove(person.id); }}
                >
                  <UserAvatar user={person} title={person.username} size="sm" />
                  <span className="messages-new-person-name">{person.username}</span>
                  <XIcon className="messages-new-person-x" aria-hidden="true" />
                </button>
              ))}
              <input
                ref={toRef}
                type="text"
                className="messages-new-to-input"
                value={query}
                placeholder={people.length ? '' : t('messages:newMessage.toPlaceholder')}
                aria-label={t('messages:newMessage.toLabel')}
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={listOpen && results.length > 0}
                aria-controls={listOpen && results.length ? listId : undefined}
                aria-activedescendant={listOpen && results[active] ? `${listId}-${results[active].id}` : undefined}
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                onChange={(e) => setQuery(e.currentTarget.value)}
                onKeyDown={onToKey}
              />
            </label>
            {listOpen ? (
              <div className="messages-new-results" data-messages-new-results="">
                {results.length ? (
                  <ul id={listId} role="listbox" aria-label={t('messages:newMessage.toLabel')}>
                    {results.map((user, index) => (
                      <li
                        key={user.id}
                        id={`${listId}-${user.id}`}
                        role="option"
                        aria-selected={index === active}
                        className="messages-new-result"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => add(user)}
                      >
                        <UserAvatar user={user} title={user.username} size="sm" />
                        <span className="messages-new-result-name">@{user.username}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="messages-new-results-state" role="status">{search.loading ? t('messages:create.searching') : t('messages:create.noMatches')}</p>
                )}
              </div>
            ) : null}
          </div>
          {suggestions.length ? (
            <div className="messages-new-suggest" role="group" aria-label={t('messages:newMessage.suggested')} data-messages-new-suggest="">
              {suggestions.map((person) => (
                <button key={person.id} type="button" className="messages-new-suggestion" data-messages-new-suggestion={person.id} onClick={() => add(person)}>
                  <UserAvatar user={person} title={person.username} size="sm" />
                  <span>{person.username}</span>
                </button>
              ))}
            </div>
          ) : null}
          <p className="messages-new-note" data-messages-new-note="">
            <span><RichMessage id="messages:newMessage.channels" components={[<a href="#communities" data-guide-channels="" />]} /></span>
            <button type="button" className="messages-new-blocked" onClick={openBlockedPeople}>{t('messages:create.blockedPeople')}</button>
          </p>
        </div>
      </div>
      <ChatComposerBar as="form" className="messages-composer messages-composer-thread messages-new-composer" onSubmit={(e) => { void send(e); }}>
        <div className="messages-composer-card">
          <div className="messages-composer-row flex items-end gap-1.5">
            <textarea
              ref={boxRef}
              dir="auto"
              className="messages-composer-input"
              value={words}
              rows={1}
              maxLength={8000}
              placeholder={placeholder}
              aria-label={placeholder}
              onChange={(e) => setWords(e.currentTarget.value)}
              onKeyDown={(e) => {
                // Enter sends where there is a keyboard, as in every message box (lib/enter-sends.ts).
                if (enterSends(e.nativeEvent)) { e.preventDefault(); void send(); }
              }}
            />
            <button
              type="submit"
              className="messages-send"
              onMouseDown={(event) => event.preventDefault()}
              disabled={!ready}
              aria-label={t('messages:composer.send')}
              title={enterKey ? t('messages:composer.sendShortcut') : undefined}
              data-messages-new-send=""
            >
              <ArrowUpIcon aria-hidden="true" />
            </button>
          </div>
          {error ? <InlineError className="mt-1 px-2 text-xs" message={error} /> : null}
        </div>
      </ChatComposerBar>
    </section>
  );
}
