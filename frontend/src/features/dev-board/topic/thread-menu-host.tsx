/**
 * A THREAD'S ⋯, ONE MODULE FOR EVERY HEAD (Dec 2026).
 *
 * Every conversation's head ends in a ⋯ (`.messages-thread-action`). There
 * were three of them, each written out where it was drawn:
 *
 *   - a Messages conversation's (rename, members, block, report, refresh) and
 *     a private thread's with Homeroom bot (Rename, Mark done or Reopen):
 *     the same round button and the same `.messages-thread-menu` panel under
 *     it, hung off it by lib/menu.ts, each with its own copy of the open flag,
 *     the refs and the focus going back to the ⋯ before a row acts;
 *   - a request's, a change's and a decision's (the card menu): the same
 *     round button carrying `data-card-menu`, whose rows are the card menu's
 *     (public/js/app-view.js `_cardMenuItems`, with the rows a head publishes
 *     through ./thread-menu.ts) and which the card menu opens itself.
 *
 * `ThreadMenu` is the first: the button and its panel, with the rows a place
 * passes in. A row closes it with `leave()` (`useThreadMenu`), which gives the
 * focus back to the ⋯ first, as each copy did. `CardMenuButton` is the second:
 * the same button, for the card menu to open. That menu's rows are closures
 * the legacy card menu builds and draws in the kit's own menu; it stays its
 * host until those rows move to React.
 */

import { useRef, useState, type HTMLAttributes, type MouseEvent as ReactMouseEvent, type ReactNode, type RefObject } from 'react';

import { EllipsisHorizontalIcon } from '@/components/ui/icons';

import { useMenu } from '../../../lib/menu';

export interface ThreadMenuState {
  open: boolean;
  /** Open it, or close it: the ⋯'s own press. */
  toggle: () => void;
  /** Close it where it stands (a way out lib/menu.ts saw: Escape, a press outside, Back). */
  close: () => void;
  /** A row's press: the focus goes back to the ⋯, then the menu goes. */
  leave: () => void;
  button: RefObject<HTMLButtonElement | null>;
}

/** The ⋯'s open flag and its button, for a place whose rows close it. */
export function useThreadMenu(): ThreadMenuState {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement | null>(null);
  return {
    open,
    toggle: () => setOpen((shown) => !shown),
    close: () => setOpen(false),
    leave: () => {
      button.current?.focus({ preventScroll: true });
      setOpen(false);
    },
    button,
  };
}

/** The ⋯ and its rows. */
export function ThreadMenu({ menu, label, titled = false, stopPropagation = false, className = '', attrs, children }: {
  menu: ThreadMenuState;
  /** The ⋯'s name, which the panel shares. */
  label: string;
  /** Whether the ⋯ also carries its name as a tooltip. */
  titled?: boolean;
  /** Whether the ⋯'s press stops there (a private thread's row in a list must not open the row). */
  stopPropagation?: boolean;
  /** More on the wrapper, after `relative`. */
  className?: string;
  attrs?: HTMLAttributes<HTMLDivElement> & Record<`data-${string}`, string | undefined>;
  /** The rows: `role="menuitem"` buttons, each calling `menu.leave()` (or `menu.close()`). */
  children: ReactNode;
}): ReactNode {
  const panel = useRef<HTMLDivElement>(null);
  // The Menu (lib/menu.ts): a press outside, Escape, Back, the rows' keys,
  // and focus in and back to the ⋯.
  const { panelProps } = useMenu(menu.open, { trigger: menu.button, panel, onClose: menu.close });
  const press = (e: ReactMouseEvent<HTMLButtonElement>) => {
    if (stopPropagation) e.stopPropagation();
    menu.toggle();
  };
  return (
    <div {...attrs} className={className ? `relative ${className}` : 'relative'}>
      <button
        ref={menu.button}
        type="button"
        className="messages-thread-action"
        aria-label={label}
        title={titled ? label : undefined}
        aria-haspopup="menu"
        aria-expanded={menu.open}
        onClick={press}
      >
        <EllipsisHorizontalIcon aria-hidden="true" />
      </button>
      {menu.open ? (
        <div ref={panel} className="messages-thread-menu" role="menu" aria-label={label} {...panelProps}>
          {children}
        </div>
      ) : null}
    </div>
  );
}

/** A request's, a change's or a decision's ⋯: the card menu opens it from `data-card-menu`. */
export function CardMenuButton({ menuKey, label }: { menuKey: string; label: string }): ReactNode {
  return (
    <button
      type="button"
      className="messages-thread-action dev-card-menu-btn"
      data-card-menu={menuKey}
      aria-haspopup="true"
      aria-label={label}
      title={label}
    >
      <EllipsisHorizontalIcon aria-hidden="true" />
    </button>
  );
}
