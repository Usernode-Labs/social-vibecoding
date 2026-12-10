import { useEffect, useMemo, useState } from 'react';

import { Button } from '@/components/ui/button';
import { DialogCard, DialogRoot } from '@/components/ui/dialog';
import { XIcon } from '@/components/ui/icons';
import { Input } from '@/components/ui/input';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useMessages } from '../../lib/i18n/react';
import { InlineError } from '../apps/load-error';
import { plainErrorText } from '../../lib/error-text';
import { useDialog } from '../dialogs/use-dialog';
import * as api from './api';
import { createDirect, createGroup, setUserBlocked } from './store';
import type { ConversationUser } from './types';
import { UserAvatar } from './format';

/** A new message's two kinds, in the order the strip draws them. */
const MESSAGE_KINDS = ['direct', 'group'] as const;

function useUserSearch(query: string) {
  const [users, setUsers] = useState<ConversationUser[]>([]);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    const q = query.trim();
    if (!q) { setUsers([]); setLoading(false); return; }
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

export function CreateConversationDialog() {
  const t = useMessages('messages');
  const [mode, setMode] = useState<'direct' | 'group'>('direct');
  const [query, setQuery] = useState('');
  const [title, setTitle] = useState('');
  // #3228: the optional note the invited people read on their invitation.
  const [note, setNote] = useState('');
  const [selected, setSelected] = useState<ConversationUser[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [blocked, setBlocked] = useState<ConversationUser[]>([]);
  const [showBlocked, setShowBlocked] = useState(false);
  const search = useUserSearch(query);
  // #2778: the "+" popover opened this on the tab that was chosen — `group`
  // for Group chat, and Direct for anything else (every older caller passes
  // nothing and keeps the tab it always opened on). 10 Dec 2026: New message
  // is a pane beside the list now (./new-message.tsx), and its quiet line
  // opens this on the people you blocked (`blocked`), the one place they are
  // listed and let back.
  const dialog = useDialog<'direct' | 'group' | 'blocked'>('messagesCreate', {
    onOpen: (tab) => {
      setMode(tab === 'group' ? 'group' : 'direct'); setQuery(''); setTitle(''); setNote(''); setSelected([]); setError(''); setShowBlocked(false);
      if (tab === 'blocked') void loadBlocked();
    },
  });

  const results = useMemo(
    () => search.users.filter((user) => !selected.some((item) => item.id === user.id)),
    [search.users, selected],
  );

  async function choose(user: ConversationUser) {
    if (mode === 'group') {
      setSelected((current) => [...current, user].slice(0, 99));
      setQuery('');
      return;
    }
    setSubmitting(true); setError('');
    try { await createDirect(user.id); dialog.close(); }
    catch (err) { setError(plainErrorText(err, t('messages:create.error.direct'))); }
    finally { setSubmitting(false); }
  }

  async function submitGroup() {
    if (!title.trim() || !selected.length) return;
    setSubmitting(true); setError('');
    try { await createGroup(title.trim(), selected.map((user) => user.id), note.trim() || undefined); dialog.close(); }
    catch (err) { setError(plainErrorText(err, t('messages:create.error.group'))); }
    finally { setSubmitting(false); }
  }

  async function loadBlocked() {
    setShowBlocked(true);
    try { setBlocked(await api.listBlocks()); } catch { setBlocked([]); }
  }

  async function unblock(user: ConversationUser) {
    try {
      await setUserBlocked(user.id, false);
      setBlocked((current) => current.filter((item) => item.id !== user.id));
    } catch (err) { setError(plainErrorText(err, t('messages:create.error.unblock'))); }
  }

  return (
    <DialogRoot id="messages-create-dialog" layout="scroll" ref={dialog.rootRef} {...dialog.backdropProps}>
      <DialogCard size="md" data-new-message="">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-lg font-bold">{t('messages:create.title')}</h2>
          <button type="button" onClick={dialog.close} className="text-zinc-500 hover:text-zinc-700 dark:hover:text-zinc-200 dark:text-zinc-400" aria-label={t('core:common.close')}><XIcon className="w-5 h-5" /></button>
        </div>
        <Tabs kind="tabs" look="segment" size="md" fill values={MESSAGE_KINDS} value={mode} onValueChange={(next) => { setMode(next === 'group' ? 'group' : 'direct'); setQuery(''); setNote(''); setSelected([]); setError(''); }}>
          <TabsList className="mb-4" aria-label={t('messages:create.typeTabs')}>
            <TabsTrigger value="direct">{t('messages:create.tab.direct')}</TabsTrigger>
            <TabsTrigger value="group">{t('messages:create.tab.group')}</TabsTrigger>
          </TabsList>
        </Tabs>
        {mode === 'group' ? (
          <label className="block mb-3">
            <span className="block text-xs font-medium text-zinc-500 dark:text-zinc-400 mb-1">{t('messages:create.groupName')}</span>
            <Input value={title} onChange={(event) => setTitle(event.target.value.slice(0, 80))} placeholder={t('messages:create.groupNamePlaceholder')} maxLength={80} autoComplete="off" />
          </label>
        ) : null}
        {mode === 'group' ? (
          <label className="block mb-3">
            <span className="block text-xs font-medium text-zinc-500 dark:text-zinc-400 mb-1">{t('messages:create.inviteNote')}</span>
            <Input value={note} onChange={(event) => setNote(event.target.value.slice(0, 140))} placeholder={t('messages:create.inviteNotePlaceholder')} maxLength={140} autoComplete="off" />
          </label>
        ) : null}
        {selected.length ? (
          <div className="flex flex-wrap gap-1.5 mb-3" aria-label={t('messages:create.selectedMembers')}>
            {selected.map((user) => (
              <button key={user.id} type="button" onClick={() => setSelected((current) => current.filter((item) => item.id !== user.id))} className="inline-flex items-center gap-1 rounded-full bg-violet-100 dark:bg-violet-950 text-violet-700 dark:text-violet-300 px-2 py-1 text-xs">
                @{user.username} <span aria-hidden="true">×</span>
              </button>
            ))}
          </div>
        ) : null}
        <label className="block">
          <span className="block text-xs font-medium text-zinc-500 dark:text-zinc-400 mb-1">{mode === 'direct' ? t('messages:create.findPerson') : t('messages:create.invitePeople')}</span>
          {/* Phone review #124 (23 Nov 2026): a username, not a word. With no
              hints iOS capitalised its first letter and offered "An" for "sn". */}
          <Input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t('messages:create.searchPlaceholder')} autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} autoFocus />
        </label>
        <div className="mt-2 min-h-12 max-h-52 overflow-y-auto divide-y divide-zinc-100 dark:divide-zinc-800">
          {loadingRow(t, search.loading, query, results.length)}
          {results.map((user) => (
            <div key={user.id} className="flex items-center gap-1 rounded-lg hover:bg-zinc-50 dark:hover:bg-zinc-800">
              <button type="button" disabled={submitting} onClick={() => void choose(user)} className="min-w-0 flex-1 flex items-center gap-3 px-2 py-2 text-start disabled:opacity-50">
                <UserAvatar user={user} size="sm" />
                <span className="text-sm font-medium truncate">@{user.username}</span>
                <span className="ms-auto text-xs text-violet-700 dark:text-violet-400">{mode === 'group' ? t('messages:create.result.add') : t('messages:create.result.message')}</span>
              </button>
              {/* Audit D09 (2 Nov 2026): no Block here. A picker is for choosing
                  someone, and a red Block beside each Message was a mis-tap
                  away; blocking is on the conversation's ⋯, a message's menu
                  and the profile. Blocked people, below, still unblocks. */}
            </div>
          ))}
        </div>
        {error ? <InlineError className="mt-3 text-xs" message={error} /> : null}
        <div className="mt-4 pt-4 border-t border-zinc-200 dark:border-zinc-800 flex items-center gap-2">
          <button type="button" onClick={() => void loadBlocked()} className="text-xs text-zinc-500 dark:text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-200">{t('messages:create.blockedPeople')}</button>
          {/* #124: one way to close, the X in the head; a Cancel here said it twice. */}
          <div className="ms-auto flex gap-2">
            {mode === 'group' ? <Button type="button" disabled={submitting || !title.trim() || !selected.length} onClick={() => void submitGroup()}>{submitting ? t('messages:create.creating') : t('messages:create.createGroup')}</Button> : null}
          </div>
        </div>
        {showBlocked ? (
          <div className="mt-3 rounded-lg border border-zinc-200 dark:border-zinc-800 p-2">
            <div className="text-xs font-semibold mb-1">{t('messages:create.blockedPeople')}</div>
            {!blocked.length ? <p className="text-xs text-zinc-500 dark:text-zinc-400 py-2">{t('messages:create.nobodyBlocked')}</p> : blocked.map((user) => (
              <div key={user.id} className="flex items-center gap-2 py-1.5"><UserAvatar user={user} size="sm" /><span className="text-sm truncate">@{user.username}</span><button type="button" onClick={() => void unblock(user)} className="ms-auto text-xs text-violet-700 dark:text-violet-400">{t('messages:create.unblock')}</button></div>
            ))}
          </div>
        ) : null}
      </DialogCard>
    </DialogRoot>
  );
}

function loadingRow(t: ReturnType<typeof useMessages>, loading: boolean, query: string, count: number) {
  if (loading) return <p className="text-xs text-zinc-500 dark:text-zinc-400 px-2 py-3">{t('messages:create.searching')}</p>;
  if (query.trim() && !count) return <p className="text-xs text-zinc-500 dark:text-zinc-400 px-2 py-3">{t('messages:create.noMatches')}</p>;
  return null;
}
