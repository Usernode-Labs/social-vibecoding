/**
 * THE THREAD'S FIRST POST, ONE FOR EVERY THREAD PAGE (Dec 2026).
 *
 * A request's page, a change's, a decision's and a private thread with
 * Homeroom bot open on the post the thread hangs off: who started it, and
 * what they asked, proposed or put to the vote, as the card the replies run
 * on under (app.css "ONE DISCUSSION CARD"). Each head wrote its own
 * `<article class="messages-message dev-request-root …">` with the asker's
 * face and a column for its words; they render this now.
 *
 * The classes and attributes are the ones the stylesheet and the declared
 * checks read: `.dev-request-root` always, `.messages-message` on a public
 * thread's post (a private thread's is a plain block holding the bot's own
 * row), and each kind's own (`.dev-thread-card`, `.dev-change-root`,
 * `data-request-root`, `data-change-root`, `data-gov-root`,
 * `data-thread-card`), passed in `className` and `attrs`.
 */

import type { ElementType, HTMLAttributes, ReactNode } from 'react';

import { PersonAvatar } from '@/components/ui/feed';

export function ThreadRootPost({ as = 'article', message = true, className = '', attrs, author, bodyProps, children }: {
  /** The post's element: a public thread's is an article. */
  as?: ElementType;
  /** A public thread's post is a message (`.messages-message`); a private thread's is not. */
  message?: boolean;
  /** The kind's own classes: `dev-thread-card`, `dev-change-root`. */
  className?: string;
  attrs?: Omit<HTMLAttributes<HTMLElement>, 'className'> & Record<`data-${string}`, string | number | undefined>;
  /**
   * Whose post it is: their face leads it and the words stand in a column
   * beside it. Without one the post holds its children alone (a private
   * thread's, whose row draws its own face).
   */
  author?: string;
  /** More on the words' column: an image viewer's scope. */
  bodyProps?: HTMLAttributes<HTMLDivElement> & Record<`data-${string}`, string | undefined>;
  children?: ReactNode;
}): ReactNode {
  const Root = as;
  const cls = `${message ? 'messages-message ' : ''}dev-request-root${className ? ` ${className}` : ''}`;
  // The class first, then the kind's own attributes, in the order each
  // head wrote them.
  if (author === undefined) return <Root className={cls} {...attrs}>{children}</Root>;
  return (
    <Root className={cls} {...attrs}>
      <PersonAvatar name={author} size={36} aria-hidden="true" />
      <div className="min-w-0 flex-1" {...bodyProps}>{children}</div>
    </Root>
  );
}
