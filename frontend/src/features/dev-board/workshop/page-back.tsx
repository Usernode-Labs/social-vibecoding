/**
 * THE WAY BACK UP TO A PROJECT'S HUB, drawn inside the page rather than in
 * the header. The header's slot is the project's own (App._backSlotFor); a
 * page under the hub (the Workshop, Needs you, All items) and the project's
 * channel (#3407) are a level inside it, so each leads with this disc.
 *
 * `PageBackButton` is the disc alone, for a row that already names what is
 * open (the channel's header: its tile, name and line). `PageBack` is the
 * disc with the page's name under where it goes back to ("Homeroom" over
 * "Workshop"), the name being the page's one heading. Both draw from
 * `.dev-ws-page-back*` in app.css, so the two cannot drift apart.
 *
 * `BackChip` (Dec 2026) is a thread page's way back, drawn over its head
 * (`.dev-topic-back`): the chevron and where it goes, in words ("‹ Workshop",
 * "‹ Back"). A public thread's is a link (../topic/topic-back.tsx, which
 * works out where it goes) and a private thread's a button (Messages'
 * ReplyThreadPanel). They were two copies of the same chip; this module draws
 * every way back now.
 */

import { type AnchorHTMLAttributes, type ButtonHTMLAttributes, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';

import { ChevronLeftIcon } from '@/components/ui/icons';

import { useMessages } from '../../../lib/i18n/react';

type BackButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className' | 'type' | 'children'> & {
  /** Where it goes, as the reader knows it: "Back to <label>". */
  label: string;
  onBack: () => void;
};

export function PageBackButton({ label, onBack, ...rest }: BackButtonProps): ReactNode {
  const t = useMessages('project');
  const name = t('project:pageBack.backTo', { place: label });
  return (
    <button
      type="button"
      className="dev-ws-page-back un-touch-target"
      {...rest}
      aria-label={name}
      title={name}
      onClick={onBack}
    >
      <ChevronLeftIcon className="dev-ws-page-back-glyph" aria-hidden="true" />
    </button>
  );
}

export function PageBack({ label, title, onBack, eyebrow = true }: {
  label: string;
  title: string;
  onBack: () => void;
  /**
   * The name of where it goes, over the title. All items' one-row header
   * (#4486) leaves it out: the lit Workshop tab right above it says so, and
   * the row is one line.
   */
  eyebrow?: boolean;
}): ReactNode {
  return (
    <div className="dev-ws-pagehead" data-ws-pagehead="">
      <PageBackButton label={label} onBack={onBack} data-ws-page-back="" />
      <div className="dev-ws-pagehead-text">
        {eyebrow ? <span className="dev-ws-pagehead-over">{label}</span> : null}
        <h2 className="dev-ws-pagehead-title">{title}</h2>
      </div>
    </div>
  );
}

type ChipProps = {
  /** Where it goes, in words, beside the chevron. */
  label: ReactNode;
  /** Its accessible name, when the words alone do not say it ("Back to Workshop"). */
  name?: string;
  title?: string;
} & (
  | ({ href: string; onBack?: (event: ReactMouseEvent<HTMLAnchorElement>) => void } & Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'className' | 'href' | 'onClick' | 'children' | 'title'>)
  | ({ href?: undefined; onBack: () => void } & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className' | 'type' | 'onClick' | 'children' | 'title'>)
);

/** A thread page's way back: the chevron and where it goes. A link with `href`, else a button. */
export function BackChip(props: ChipProps): ReactNode {
  const glyph = <ChevronLeftIcon className="dev-topic-back-icon" aria-hidden="true" />;
  if (props.href !== undefined) {
    const { label, name, title, href, onBack, ...rest } = props;
    return (
      <a className="dev-topic-back un-touch-target" href={href} {...rest} aria-label={name} title={title} onClick={onBack}>
        {glyph}
        <span className="dev-topic-back-words">{label}</span>
      </a>
    );
  }
  const { label, name, title, onBack, href: _none, ...rest } = props;
  return (
    <button type="button" className="dev-topic-back un-touch-target" {...rest} aria-label={name} title={title} onClick={() => onBack()}>
      {glyph}
      <span className="dev-topic-back-words">{label}</span>
    </button>
  );
}
