/**
 * Get started: the first steps on Home, in two groups of equal standing.
 *
 * ── Why two groups, side by side ───────────────────────────────────────
 *
 * Home used to open on "First challenges" and, once those were done, "Next
 * challenges". One list and then the next told everybody that the second
 * (making an app, most often) is what comes after the first, and it is not:
 * somebody who only ever tries, votes and suggests is taking part in full,
 * and so is somebody who arrives with an idea and builds it first. So the
 * introduction is two cards, neither before the other:
 *
 *   Explore & contribute — try an app, join a community, vote on a change,
 *                          suggest an improvement.
 *   Build & collaborate  — start an app, make a first improvement, invite
 *                          someone.
 *
 * Nothing adds the seven together, and nothing is locked behind anything.
 * HomePanels.startedView decides every word here; what counts as a step
 * done is the server's (src/services/get-started.js).
 *
 * ── What is drawn ──────────────────────────────────────────────────────
 *
 *   cards — a card a group, in the kit's poster (../wip-kit.tsx, app.css
 *           "STANDARD (WIP)"): a picture tile, the group's name, the step to
 *           do next, and a count and a meter once something in it is done.
 *           Pressing a card opens the group's checklist
 *           (./get-started-sheet.tsx). Once a group is finished the
 *           heading offers a ✕.
 *   line  — a finished start, as one card with a tick, a sentence that
 *           points at where the same thing carries on, and a ✕.
 *
 * ── `hidden` and the prerender ─────────────────────────────────────────
 *
 * A member who closed it does not see this section, and the document cannot
 * know who that is. So unlike Challenges it ships hidden and empty, with no
 * skeleton, and stays that way until HomePanels' first paint brings a view.
 * The prerender and the first client render are both the null view, so they
 * agree. Nothing but closing it takes it away: a start finished long ago
 * still draws its line.
 */

import { CheckIcon, CompassIcon, PencilSparklesIcon, XIcon } from '@/components/ui/icons';

import { RichMessage, useMessages } from '../../../lib/i18n/react';
import { useStoreState } from '../../../lib/use-store-state';
import {
  panelsStore, type HomePanelsState, type StartedGroupView, type StartedLineView,
} from '../panels-store';
import { WIP_CARD } from '../wip-kit';
import { openStartedChecklist } from './get-started-sheet';
import { SectionHeading, panels } from './ui';

/** The ✕: on the heading beside the cards, on the card of the one line. */
function CloseStarted() {
  const t = useMessages('home');
  return (
    <button
      type="button"
      data-started-close=""
      className="home-started-close un-touch-target"
      aria-label={t('home:started.close')}
      title={t('home:started.close')}
      onClick={() => panels()?.closeStarted?.()}
    >
      <XIcon className="h-3.5 w-3.5" strokeWidth="2.4" aria-hidden="true" />
    </button>
  );
}

function GroupCard({ group }: { group: StartedGroupView }) {
  const explore = group.key === 'explore';
  const Glyph = explore ? CompassIcon : PencilSparklesIcon;
  const pct = Math.round((group.doneCount / Math.max(group.total, 1)) * 100);
  return (
    <button
      type="button"
      className={`${WIP_CARD} wip-poster`}
      data-started-group={group.key}
      data-state={group.state}
      aria-haspopup="dialog"
      onClick={() => openStartedChecklist(group.key)}
    >
      <span className={`wip-poster-art ${explore ? 'home-tone-blue' : 'home-tone-yellow'}`} aria-hidden="true">
        <Glyph className="home-started-glyph" />
      </span>
      <span className="wip-item-text">
        <b className="wip-item-title">{group.title}</b>
        <span className="wip-poster-facts">
          <span className="wip-item-meta">{group.stateLabel}</span>
          {group.count ? <span className="home-started-count">{group.count}</span> : null}
        </span>
        <span className="wip-meter" aria-hidden="true"><span style={{ width: `${pct}%` }} /></span>
      </span>
    </button>
  );
}

function StartedLine({ line }: { line: StartedLineView }) {
  // The sentence's links, in the order its numbered tags name them: a page's
  // address, or one of the steps' own destinations (HomePanels.startedGo).
  const links = line.links.map((link, i) => (link.step ? (
    <button key={i} type="button" className="home-started-link" onClick={() => panels()?.startedGo?.(link.step)} />
  ) : (
    <a
      key={i}
      className="home-started-link"
      href={link.href}
      onClick={link.hub ? () => {
        // The project's page opens on its hub, not on the tab it remembers.
        try { (window as any).AppView?._landOnHub?.(link.hub); } catch { /* the page as it opens */ }
      } : undefined}
    />
  )));
  return (
    <div className={`${WIP_CARD} home-started-line`} data-started-line={line.kind}>
      <CheckIcon className="home-started-line-mark" strokeWidth="2.6" aria-hidden="true" />
      <div className="home-started-line-text">
        <p className="home-started-line-title">{line.title}</p>
        <p className="home-started-line-body"><RichMessage id={line.textId} components={links} /></p>
      </div>
      <CloseStarted />
    </div>
  );
}

/**
 * The section as a pure function of the store's state, split from the
 * store-connected component for the reason ./sections.tsx gives: a test
 * renders what `HomePanels.render()` pushed in a sandbox.
 */
export function StartedSectionView({ painted, started }: HomePanelsState) {
  const view = painted ? started : null;
  return (
    <section
      id="home-started-section"
      data-panel-slot="started"
      // "none" once Home has painted with no Get started to draw (closed, or
      // its read failed): what tells a check the empty section is the page's
      // answer and not the prerender still waiting for one.
      data-started-mode={view ? view.mode : painted ? 'none' : undefined}
      className={view ? 'px-3 pb-3' : 'hidden px-3 pb-3'}
    >
      {view ? (
        <>
          <SectionHeading action={view.mode === 'cards' && view.closable ? <CloseStarted /> : undefined}>
            {view.heading}
          </SectionHeading>
          {view.line ? <StartedLine line={view.line} /> : (
            <div className="home-started-cards" data-started-cards="">
              {view.groups.map((group) => <GroupCard key={group.key} group={group} />)}
            </div>
          )}
        </>
      ) : null}
    </section>
  );
}

export function StartedSection() {
  return <StartedSectionView {...useStoreState(panelsStore)} />;
}
