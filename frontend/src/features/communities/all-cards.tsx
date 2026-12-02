/**
 * ALL COMMUNITIES (1 Dec 2026): the top of the Communities page, above
 * Pinned. Two cards that sum up every community you are in, side by side
 * from 768px and stacked on a phone (app.css `#communities-all-cards`):
 *
 *   ┌──────────────────────────────┐ ┌──────────────────────────────┐
 *   │ 18  👤 Needs you          ›  │ │ 42  🤖 All workshop threads › │
 *   │     • 1 vote • 17 more …     │ │     • 3 need you • 5 running │
 *   │     ▬ ▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬       │ │     ▬▬ ▬▬▬ ▬▬▬▬▬ ▬▬▬▬▬▬       │
 *   └──────────────────────────────┘ └──────────────────────────────┘
 *
 * Each is the task lists' own card (../dev-board/list/list-card.tsx
 * ListCard) shut, as a door (`href`): its number, its icon and name, its
 * facts with their dots, the bar, and the deck of its first pictures.
 *
 *   Needs you             opens `#needs` (../workshop/index.tsx), and says
 *                         what that page lists: its feed (readNeedsFeed),
 *                         counted as the task lists count a feed row
 *                         (../ai/tally.ts needsTally): N votes · N more to
 *                         look at. That page lists the decisions owed to you
 *                         (votes, the bot's questions); All workshop
 *                         threads' own Needs you also holds your own work
 *                         nobody started, plans and replies, which #needs
 *                         does not, so the two numbers can differ.
 *   All workshop threads  opens `#homeroom-bot` (../ai/), and says what its
 *                         cards hold, from its own two reads and rules
 *                         (../ai/tally.ts threadsTally): N need you · N
 *                         running · N waiting · N done this week.
 *
 * A zero says so plainly ("Nothing needs you"), as the List's own cards do,
 * and a read that failed says the card's page will read it again.
 *
 * THE ISLAND RULES. The first render is the shipped markup: the section is
 * hidden until the page has read who you are (`ready`, after mount), and
 * both cards' numbers are still to come. They are read in effects, each time
 * the page is shown and again when the shell says who is signed in.
 */

import { useEffect, useState, type ReactNode } from 'react';

import { HomeroomBotIcon, UserIcon } from '@/components/ui/icons';

import { useMessages } from '../../lib/i18n/react';
import { keepCopy, keptCopy } from '../../lib/kept-copies';
import { FRESH } from '../../lib/live-reads';
import { SectionHeading } from '../home/panels/ui';
import { BOT_TAB } from '../ai/door';
import type { AiWork, NeedItem } from '../ai/model';
import { needsTally, threadListPaths, threadsTally, type NeedsTally, type ThreadsTally } from '../ai/tally';
import { ListCard, type CardFact } from '../dev-board/list/list-card';
import { joinFacts } from '../dev-board/list/task-cards';
import { factsOf } from '../dev-board/list/task-model';
import { readNeedsFeed } from '../workshop/index';

/** The Needs you page (`#needs`): Home's Needs you, which this card opens. */
export const NEEDS_PAGE = '#needs';

type Read<T> = T | 'failed' | null;

function demoOn(): boolean {
  if (typeof window === 'undefined') return false;
  try { return new URLSearchParams(window.location.search).get('demo') === '1'; } catch { return false; }
}

async function readJson<T>(path: string): Promise<T | null> {
  try {
    const res = await fetch(path, { ...FRESH, credentials: 'same-origin' });
    return res.ok ? ((await res.json()) as T) : null;
  } catch {
    return null;
  }
}

/** All workshop threads' two lists, as its page reads them, else the copies it kept on this device. */
async function readThreads(): Promise<ThreadsTally | null> {
  const paths = threadListPaths(demoOn());
  const [work, needs] = await Promise.all([
    readJson<AiWork>(paths.work),
    readJson<{ items?: NeedItem[] }>(paths.needs),
  ]);
  if (work) keepCopy('ai:work', work);
  const items = needs ? (Array.isArray(needs.items) ? needs.items : []) : null;
  if (items) keepCopy('ai:needs', items);
  const w = work || keptCopy<AiWork>('ai:work');
  const n = items || keptCopy<NeedItem[]>('ai:needs');
  return w && Array.isArray(n) ? threadsTally(w, n) : null;
}

export function AllCommunitiesCards({ shown, ready }: { shown: boolean; ready: boolean }): ReactNode {
  const t = useMessages('communities');
  const tp = useMessages('project');
  const [needs, setNeeds] = useState<Read<NeedsTally>>(null);
  const [threads, setThreads] = useState<Read<ThreadsTally>>(null);
  // `sv:session` (app.js): the shell says who is signed in, so a read made
  // before it knew is made again.
  const [session, setSession] = useState(0);
  useEffect(() => {
    const again = () => setSession((n) => n + 1);
    document.addEventListener('sv:session', again);
    return () => document.removeEventListener('sv:session', again);
  }, []);
  useEffect(() => {
    if (!shown || !ready || typeof window === 'undefined' || !(window as any).App?.user) return undefined;
    let live = true;
    void readNeedsFeed().then((read) => {
      if (live) setNeeds(read ? needsTally(read.feed as unknown as NeedItem[]) : 'failed');
    });
    void readThreads().then((tally) => {
      if (live) setThreads(tally || 'failed');
    });
    return () => { live = false; };
  }, [shown, ready, session]);

  const sentence = (facts: readonly CardFact[]) => joinFacts(facts.map((f) => f.text), tp);

  const needFacts: CardFact[] = needs && needs !== 'failed'
    ? factsOf('needs', needs.facts).map((f) => ({ text: tp(f.id, f.values), n: f.n }))
    : [];
  const threadFacts: CardFact[] = threads && threads !== 'failed'
    ? [
      { text: t('communities:page.all.threads.needs', { count: threads.needs }), n: threads.needs },
      { text: tp('project:boardList.card.progress.running', { count: threads.running }), n: threads.running },
      { text: t('communities:page.all.threads.waiting', { count: threads.waiting }), n: threads.waiting },
      { text: t('communities:page.all.threads.done', { count: threads.done }), n: threads.done },
    ].filter((f) => f.n > 0)
    : [];
  const needCount = needs && needs !== 'failed' ? needs.count : null;
  const threadCount = threads && threads !== 'failed' ? threads.total : null;

  return (
    <section id="communities-overview-section" className="px-3" hidden={!ready} data-communities-overview="">
      <SectionHeading>{t('communities:page.all.title')}</SectionHeading>
      <div id="communities-all-cards">
        <ListCard
          id="needs"
          list="needs"
          name={t('communities:page.all.needs.name')}
          icon={<UserIcon />}
          count={needCount}
          line={needs === 'failed'
            ? t('communities:page.all.unreachable')
            : needCount ? sentence(needFacts) : needCount === 0 ? t('communities:page.all.needs.none') : ''}
          facts={needFacts}
          owe
          peeks={needs && needs !== 'failed' ? needs.faces : []}
          href={NEEDS_PAGE}
          label={t('communities:page.all.needs.open', { count: needCount || 0 })}
          open={false}
          some={!!needCount}
          onToggle={() => {}}
        />
        <ListCard
          id="threads"
          list="threads"
          name={t('communities:page.all.threads.name')}
          icon={<HomeroomBotIcon />}
          count={threadCount}
          line={threads === 'failed'
            ? t('communities:page.all.unreachable')
            : threadCount ? sentence(threadFacts) : threadCount === 0 ? t('communities:page.all.threads.none') : ''}
          facts={threadFacts}
          peeks={threads && threads !== 'failed' ? threads.faces : []}
          href={BOT_TAB}
          label={t('communities:page.all.threads.open', { count: threadCount || 0 })}
          open={false}
          some={!!threadCount}
          onToggle={() => {}}
        />
      </div>
    </section>
  );
}
