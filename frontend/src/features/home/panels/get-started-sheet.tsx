/**
 * A Get started group's checklist: what a group's card on Home opens.
 *
 * The card says where the viewer stands in one line. This says what each
 * step is: its name, a sentence on what it asks for and why, and a button
 * that goes to where it is done (HomePanels.startedGo). A step that is done
 * keeps its place with a tick and no button; the first one that is not wears
 * the filled button, and the rest a quiet one, so the list has one thing it
 * suggests and nothing it forbids: the steps can be done in any order.
 *
 * ── Who presents it ────────────────────────────────────────────────────
 *
 * The seam is ../add-apps-sheet.tsx's: the kit owns the overlay (its focus
 * trap, Escape, the backdrop, the drag), React owns what is in it, through a
 * legacy portal mounted on open and dropped on dismiss. Under 640px it is
 * the kit's bottom sheet; from there on, its centred card, which is what a
 * pointer expects of something opened from the middle of a page.
 *
 * ── What it reads ──────────────────────────────────────────────────────
 *
 * The panels store, live: a refetch that lands while the checklist is open
 * (a step done in another tab) ticks its row. The group handed to `open` is
 * the fallback for a store that has since dropped the section.
 *
 * A step's button closes the checklist first and then goes: every
 * destination is a screen or a dialog of its own, and none belongs under an
 * open overlay.
 */

import { Button } from '@/components/ui/button';
import { CheckIcon, XIcon } from '@/components/ui/icons';

import { useMessages } from '../../../lib/i18n/react';
import { t as message } from '../../../lib/i18n/runtime';
import { mountLegacyPortal, unmountLegacyPortal } from '../../../lib/legacy-portals';
import { NARROW_QUERY } from '../../../lib/layout';
import { useStoreState } from '../../../lib/use-store-state';
import { panelsStore, type StartedGroupKey, type StartedGroupView } from '../panels-store';
import { panels } from './ui';

export function StartedChecklist({ group, onGo, onClose }: {
  group: StartedGroupView;
  onGo: (stepId: string) => void;
  onClose: () => void;
}) {
  const t = useMessages('home');
  const pct = Math.round((group.doneCount / Math.max(group.total, 1)) * 100);
  return (
    <div data-started-sheet={group.key} data-state={group.state} className="home-started-sheet">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1 pt-1">
          <h2 className="text-[1.0625rem] font-[650] leading-snug text-zinc-900 dark:text-zinc-100">
            {group.title}
          </h2>
          <p className="mt-0.5 text-[0.8125rem] leading-[1.45] text-zinc-500 dark:text-zinc-400">
            {group.text}
          </p>
        </div>
        <button
          type="button"
          data-started-sheet-close=""
          className="-me-2 flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-zinc-500 hover:bg-zinc-500/10 dark:text-zinc-400 un-touch-target"
          aria-label={t('home:started.sheet.close')}
          title={t('home:started.sheet.close')}
          onClick={onClose}
        >
          <XIcon className="h-5 w-5" aria-hidden="true" />
        </button>
      </div>
      <div className="home-started-sheet-progress">
        <span className="wip-meter" aria-hidden="true"><span style={{ width: `${pct}%` }} /></span>
        <span className="home-started-count">{group.progress}</span>
      </div>
      <ol className="home-started-steps" data-started-steps="">
        {group.steps.map((step) => (
          <li key={step.id} data-started-step={step.id} data-done={step.done ? 'true' : 'false'}>
            {/* The mark says the step's state to a screen reader too: an
                image named "Done" or "Not done", read before the name. */}
            <span
              className="home-started-tick"
              role="img"
              aria-label={step.done ? t('home:started.sheet.done') : t('home:started.sheet.notDone')}
            >
              {step.done ? <CheckIcon className="h-3.5 w-3.5" strokeWidth="3" aria-hidden="true" /> : null}
            </span>
            <div className="min-w-0 flex-1">
              <p className="home-started-step-name">{step.name}</p>
              <p className="home-started-step-text">{step.text}</p>
              {step.done ? null : (
                <Button
                  type="button"
                  variant={step.id === group.nextId ? 'pillAccent' : 'pillNeutral'}
                  ink={step.id === group.nextId ? undefined : 'neutral'}
                  size="sm"
                  className="mt-2 un-touch-target"
                  data-started-go={step.id}
                  onClick={() => onGo(step.id)}
                >
                  {step.action}
                </Button>
              )}
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
}

/** The checklist over the live store, falling back to the group it was opened with. */
function LiveChecklist({ opened, onGo, onClose }: {
  opened: StartedGroupView;
  onGo: (stepId: string) => void;
  onClose: () => void;
}) {
  const { started } = useStoreState(panelsStore);
  const group = started?.groups.find((g) => g.key === opened.key) || opened;
  return <StartedChecklist group={group} onGo={onGo} onClose={onClose} />;
}

type Overlay = { dismiss: () => void; el?: HTMLElement } | null;
type OverlayKit = {
  sheet?: (opts: { contentEl: HTMLElement; onDismiss?: () => void }) => Overlay;
  modal?: (opts: { contentEl: HTMLElement; onDismiss?: () => void }) => Overlay;
};

let openOnce: (() => void) | null = null;

function narrow(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try { return window.matchMedia(NARROW_QUERY).matches; } catch { return false; }
}

/** Open a group's checklist, one at a time: a second press while one is up is a no-op. */
export function openStartedChecklist(key: StartedGroupKey): void {
  if (openOnce || typeof document === 'undefined') return;
  const group = panelsStore.get().started?.groups.find((g) => g.key === key);
  const kit = ((window as unknown as { PlatformUI?: OverlayKit }).PlatformUI) || null;
  if (!group || !kit) return;
  const panel = document.createElement('div');
  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    openOnce = null;
    unmountLegacyPortal(panel);
  };
  openOnce = finish;
  const opts = { contentEl: panel, onDismiss: finish };
  // A sheet from the bottom on a phone, a card in the middle from there on;
  // whichever the kit has, when it has only one.
  const present = narrow()
    ? [kit.sheet, kit.modal]
    : [kit.modal, kit.sheet];
  let handle: Overlay = null;
  for (const open of present) {
    if (typeof open !== 'function') continue;
    handle = open.call(kit, opts);
    if (handle) break;
  }
  if (!handle) { finish(); return; }
  // The kit's card is a dialog with no name of its own.
  try {
    handle.el?.setAttribute('aria-label', message('home:started.sheet.label', { group: group.title }));
  } catch { /* the title inside still names it */ }
  const leave = () => { finish(); handle?.dismiss(); };
  mountLegacyPortal(panel, (
    <LiveChecklist
      opened={group}
      onClose={leave}
      onGo={(stepId) => {
        leave();
        panels()?.startedGo?.(stepId);
      }}
    />
  ));
}
