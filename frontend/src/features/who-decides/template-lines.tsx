/**
 * MAKING YOUR OWN FROM A TEMPLATE: the three lines, each with Change.
 *
 * The make screen opened from a template asks one thing, the name, and says
 * the rest in up to three lines under it, drawn as "Who can change it" is on
 * the ordinary make screen (./make-rule.tsx MakeRuleLine: its inks, its icon
 * size, its inset, Change at the line's end):
 *
 *   Starts with: 8 tools, Porch look          Change
 *   Who can get in: Anyone with the link      Change
 *   Who approves: You and other organizers  (i)     Change
 *
 * The first is there when the template has options, the other two when it
 * asks them (dapp.json `template.asks`). Each Change opens its sheet
 * (./template-sheets.tsx) through a portal on <body>, as the presets sheet
 * is: the make screen's form rises on a transform, which would trap a fixed
 * overlay inside it. A pick is only the screen's until Make it sends it.
 *
 * The (i) after Who approves opens a tip saying what Make it leads to, the
 * way the rule line's does (#5266): on hovering the (i) where there is a
 * mouse, on a tap or click anywhere, and closed by Escape, a press
 * elsewhere, or Change. Closed on the first render.
 */

import { type ReactNode, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { Button } from '@/components/ui/button';
import { InfoCircleIcon, LinkIcon, ShieldCheckIcon, SquaresFourIcon } from '@/components/ui/icons';

import { RichMessage, useMessages } from '../../lib/i18n/react';
import { picksLine, type Approval, type GetIn, type Picks, type TemplateBlock } from '../first-session/template-picks';
import { APPROVAL_NAME, ApprovesSheet, GET_IN_NAME, GetInSheet, StartsWithSheet } from './template-sheets';

/** Which of the three a line, its Change and its sheet are. */
export type TemplateLineKey = 'picks' | 'getIn' | 'approval';

/** The lines a template shows, in the screen's order. Pure. */
export function templateLineKeys(block: TemplateBlock): TemplateLineKey[] {
  return [
    ...(block.options.length ? ['picks' as const] : []),
    ...(block.asks.getIn ? ['getIn' as const] : []),
    ...(block.asks.approval ? ['approval' as const] : []),
  ];
}

/** A mouse, not a finger: only there does the (i)'s tip open on hover. */
function hasHover(): boolean {
  try { return !!window.matchMedia?.('(hover: hover) and (pointer: fine)').matches; } catch { return false; }
}

const LINE = 'mt-3 flex items-center gap-2 px-1 text-[13px] leading-[1.4] text-zinc-600 dark:text-zinc-300';
const LINE_ICON = 'h-4 w-4 shrink-0 text-zinc-500 dark:text-zinc-400';
const BOLD = <b className="font-semibold text-zinc-900 dark:text-zinc-100" />;

/**
 * One line: its icon, its words, an optional (i) with its tip, and Change.
 * `changeLabel` is Change's spoken name, since the screen has three.
 */
function TemplateLine({ which, value, icon, children, tip, changeLabel, onChange }: {
  which: TemplateLineKey;
  /** The answer's key, on the line for a check to read (`data-make-template-value`). */
  value?: string;
  icon: ReactNode;
  children: ReactNode;
  tip?: ReactNode;
  changeLabel: string;
  onChange: () => void;
}) {
  const t = useMessages('onboarding');
  const [tipOpen, setTipOpen] = useState(false);
  const wrapperRef = useRef<HTMLDivElement>(null);
  // Only a tip the mouse opened closes when the pointer leaves the (i).
  const hoverOpened = useRef(false);
  useEffect(() => {
    if (!tipOpen) return undefined;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setTipOpen(false); };
    const onDown = (e: PointerEvent) => {
      if (wrapperRef.current && e.target instanceof Node && wrapperRef.current.contains(e.target)) return;
      setTipOpen(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onDown);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onDown);
    };
  }, [tipOpen]);
  return (
    <div ref={wrapperRef} className="relative">
      <p data-make-template-line={which} data-make-template-value={value} className={LINE}>
        {icon}
        {/* A long answer takes a second line: cut off, it would not say who approves. */}
        <span data-make-template-words="" className="min-w-0 text-pretty">{children}</span>
        {tip ? (
          // 44px of tap target, pulled back to the line's own height by its
          // margins, so nothing under the line moves.
          <span
            className="inline-flex shrink-0"
            onMouseEnter={() => { if (hasHover()) { hoverOpened.current = true; setTipOpen(true); } }}
            onMouseLeave={() => { if (hasHover() && hoverOpened.current) { hoverOpened.current = false; setTipOpen(false); } }}
          >
            <Button
              type="button"
              variant="unstyled"
              size="none"
              ink="none"
              data-make-template-info=""
              aria-expanded={tipOpen}
              aria-controls="make-template-tip"
              aria-label={t('onboarding:firstSession.make.next.open')}
              onClick={() => { hoverOpened.current = false; setTipOpen((was) => !was); }}
              className="-mx-2.5 -my-3.5 flex h-11 w-11 shrink-0 items-center justify-center text-zinc-500 dark:text-zinc-400"
            >
              <InfoCircleIcon className="h-4 w-4" aria-hidden="true" />
            </Button>
          </span>
        ) : null}
        <Button
          type="button"
          variant="unstyled"
          size="none"
          ink="none"
          data-make-template-change={which}
          aria-label={changeLabel}
          onClick={() => { hoverOpened.current = false; setTipOpen(false); onChange(); }}
          className="ms-auto shrink-0 font-semibold text-violet-700 dark:text-violet-400"
        >
          {t('onboarding:firstSession.template.line.change')}
        </Button>
      </p>
      {tip && tipOpen ? (
        <div
          id="make-template-tip"
          role="note"
          data-make-template-tip=""
          className="absolute bottom-full end-0 z-10 mb-1.5 w-[min(20rem,calc(var(--platform-float-w)-2rem))] rounded-2xl bg-white px-3.5 py-3 text-start shadow-[inset_0_0_0_1px_var(--app-sheet-line),0_8px_24px_rgba(0,0,0,0.14)] dark:bg-zinc-900"
        >
          {tip}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The template's lines and the sheet one of them has open. `name` is the
 * template's own name (null until it is known), `who` the maker. The three
 * answers are the make screen's; each `on…` hands back a new one.
 */
export function TemplateLines({ block, name, who, picks, fromDemo, getIn, approval, onPicks, onGetIn, onApproval }: {
  block: TemplateBlock;
  name: string | null;
  who: string;
  picks: Picks;
  /** The picks came from the template's demo (the Starts with sheet says so). */
  fromDemo: boolean;
  getIn: GetIn;
  approval: Approval;
  onPicks: (picks: Picks) => void;
  onGetIn: (key: GetIn) => void;
  onApproval: (key: Approval) => void;
}) {
  const t = useMessages('onboarding');
  const [open, setOpen] = useState<TemplateLineKey | null>(null);
  const shown = templateLineKeys(block);
  const gone = () => setOpen(null);
  const sheet = open === 'picks' ? <StartsWithSheet block={block} now={picks} fromDemo={fromDemo} onPick={onPicks} onGone={gone} />
    : open === 'getIn' ? <GetInSheet now={getIn} onPick={onGetIn} onGone={gone} />
      : open === 'approval' ? <ApprovesSheet now={approval} who={who} name={name} onPick={onApproval} onGone={gone} />
        : null;
  return (
    <>
      {shown.includes('picks') ? (
        <TemplateLine
          which="picks"
          icon={<SquaresFourIcon className={LINE_ICON} aria-hidden="true" />}
          changeLabel={t('onboarding:firstSession.template.line.changePicks')}
          onChange={() => setOpen('picks')}
        >
          <RichMessage id="onboarding:firstSession.template.line.picks" values={{ picks: picksLine(block, picks) }} components={[BOLD]} />
        </TemplateLine>
      ) : null}
      {shown.includes('getIn') ? (
        <TemplateLine
          which="getIn"
          value={getIn}
          icon={<LinkIcon className={LINE_ICON} aria-hidden="true" />}
          changeLabel={t('onboarding:firstSession.template.line.changeGetIn')}
          onChange={() => setOpen('getIn')}
        >
          <RichMessage id="onboarding:firstSession.template.line.getIn" values={{ choice: t(GET_IN_NAME[getIn]) }} components={[BOLD]} />
        </TemplateLine>
      ) : null}
      {shown.includes('approval') ? (
        <TemplateLine
          which="approval"
          value={approval}
          icon={<ShieldCheckIcon className={LINE_ICON} aria-hidden="true" />}
          changeLabel={t('onboarding:firstSession.template.line.changeApproval')}
          onChange={() => setOpen('approval')}
          tip={(
            <>
              <p className="text-[15px] font-[650] text-zinc-900 dark:text-zinc-100">{t('onboarding:firstSession.make.next.title')}</p>
              <ul className="mt-1.5 list-disc ps-4 text-[13px] leading-[1.4] text-zinc-600 dark:text-zinc-300">
                <li className="mt-1"><RichMessage id="onboarding:firstSession.template.next.make" components={[BOLD]} /></li>
                <li className="mt-1"><RichMessage id="onboarding:firstSession.template.next.invite" components={[BOLD]} /></li>
                <li className="mt-1">
                  {approval === 'group'
                    ? <RichMessage id="onboarding:firstSession.template.next.changesGroup" components={[BOLD]} />
                    : <RichMessage id="onboarding:firstSession.template.next.changesOrganizers" components={[BOLD]} />}
                </li>
              </ul>
            </>
          )}
        >
          <RichMessage id="onboarding:firstSession.template.line.approval" values={{ choice: t(APPROVAL_NAME[approval]) }} components={[BOLD]} />
        </TemplateLine>
      ) : null}
      {sheet && typeof document !== 'undefined' ? createPortal(sheet, document.body) : null}
    </>
  );
}
