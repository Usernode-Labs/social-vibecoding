/**
 * THE THREAD'S HEAD CARD, ONE FOR EVERY THREAD PAGE (20 Nov 2026).
 *
 * A request's page, a change's page and a private thread with Homeroom bot
 * all lead with the same card (app.css "THE THREAD'S HEAD IS A CARD"): a
 * tile, a small line over the title in two lines at most, then the head's
 * own buttons (⋯, the one disc) and, in a column, its ways out after a thin
 * line. Scrolled, it tightens (./thread-head-fit.ts).
 *
 * The private thread drew a copy of it from its own markup and its own rules
 * (#6863, #6877), and the copy drifted: a 446px strip, its Preview forced
 * into the round button. Now every head is this component and every page
 * the shared page around it (../../group-chat/thread-page.tsx), so the
 * stylesheet has one head to draw.
 *
 * The nodes keep the order and the classes the head card's rules and the
 * declared checks read: the tile, then `.dev-thread-bar-text` holding the
 * small line (`line`), the title (`title`) and the project and topic
 * (`sub`), then `menu` and `exits`.
 */

import { useRef, type ElementType, type HTMLAttributes, type ReactNode, type Ref } from 'react';

import { useThreadHeadFit } from './thread-head-fit';

export function ThreadHeadCard({ lead = null, tile, line = null, title, sub = null, menu = null, exits = null, below = null, attrs }: {
  /** A button before the tile, where a phone draws its back arrow. */
  lead?: ReactNode;
  /** The project's tile, or the other member's round face. */
  tile: ReactNode;
  /** The small line over the title: what the thread is, and where it stands. */
  line?: ReactNode;
  /** The title, a `.messages-thread-name`. */
  title: ReactNode;
  /** The project and the topic, which the small line lays out (`.messages-thread-sub`). */
  sub?: ReactNode;
  /** The head's own buttons: Preview, then ⋯. */
  menu?: ReactNode;
  /** The ways out of a column, after a thin line (`.dev-thread-exits`). */
  exits?: ReactNode;
  /**
   * 8 Dec 2026: a row the whole width of the card under everything else: a
   * request's five steps (./request-steps.ts). app.css wraps the head onto
   * it.
   */
  below?: ReactNode;
  /** The header's own attributes (a private thread's `data-reply-head`, which its checks find it by). */
  attrs?: HTMLAttributes<HTMLElement> & Record<`data-${string}`, string | undefined>;
}): ReactNode {
  // Measured, and tightened as the thread scrolls (./thread-head-fit.ts).
  const head = useRef<HTMLElement>(null);
  useThreadHeadFit(head, true);
  return (
    <ThreadHeader
      headRef={head}
      attrs={attrs}
      lead={lead}
      tile={tile}
      textClassName="min-w-0 flex-1 dev-thread-bar-text"
      text={<>{line}{title}{sub}</>}
      actions={<>{menu}{exits}{below}</>}
    />
  );
}

/**
 * THE THREAD'S HEADER, ONE FRAME FOR EVERY CONVERSATION'S HEAD (Dec 2026).
 *
 * Every conversation leads with the same row, `.messages-thread-header`: what
 * comes first (a way back, the list's button), the picture (a project's tile,
 * a person's face, a channel's #), a column of words (the name over its small
 * line) and then the head's own buttons (⋯, Preview, ✕, the column's ways
 * out). It was written out by hand in seven places: a Messages conversation,
 * a channel in Messages, a reply thread, an app's reply thread, New chat, a
 * decision's page, and the head card above, each a copy of the row with its
 * own children. They render this now, so the row has one owner.
 *
 * The words' column keeps each place's own element and classes (`textAs`,
 * `textClassName`, `textProps`): a conversation's is a button that opens its
 * members, a channel's a span, and the head card's carries the class its
 * grid is drawn from. The header's own attributes (`attrs`) carry what a
 * place's checks find it by.
 */
export function ThreadHeader({
  lead = null, tile = null, text, textAs = 'div', textClassName = 'min-w-0 flex-1', textProps, actions = null, attrs, headRef,
}: {
  /** What comes before the picture: a way back, the list's button. */
  lead?: ReactNode;
  /** The picture: a tile, a face, a channel's #. */
  tile?: ReactNode;
  /** The words: the name over its small line (`.messages-thread-name`, `.messages-thread-sub`). */
  text: ReactNode;
  /** The words' element: a div, or a span, or a button that opens the conversation's members. */
  textAs?: ElementType;
  textClassName?: string;
  textProps?: Record<string, unknown>;
  /** The head's own buttons, after the words. */
  actions?: ReactNode;
  attrs?: HTMLAttributes<HTMLElement> & Record<`data-${string}`, string | undefined>;
  headRef?: Ref<HTMLElement>;
}): ReactNode {
  const Text = textAs;
  return (
    <header {...attrs} ref={headRef} className="messages-thread-header">
      {lead}
      {tile}
      <Text {...textProps} className={textClassName}>{text}</Text>
      {actions}
    </header>
  );
}
