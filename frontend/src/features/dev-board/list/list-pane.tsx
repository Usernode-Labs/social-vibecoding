/**
 * THE WORKSHOP'S LIST PANE, ONE FOR EVERY SCOPE (10 Dec 2026). A project's
 * Workshop (../workshop/workshop.tsx) and All workshop threads, the same
 * page with every project (../../ai/index.tsx), draw their list in this one
 * pane, so a change to the Workshop's list reaches both:
 *
 *   ┌ [▣] Homeroom ⌄                      ← Back to Hub ┐  the title line
 *   │ [              + New chat              ]          │  (ListHeadHero)
 *   │ [ 🔍 Search requests, changes…         ]          │  the controls
 *   │ Yours only        [Board | List]  ⚙              │
 *   ├────────────────────────────────────────────────────┤
 *   │ NEEDS YOU · 2 …                                    │  the body
 *
 * The ⚙ is All workshop threads' alone (one project picked), not a project
 * Workshop's (16 Dec 2026: its List stopped drawing the gear; Settings &
 * rules is reached there from the hub's ⋯).
 *
 * What a scope puts in it is its own: a project's Workshop its switch, its
 * board filters and its Board/List views; All workshop threads its project
 * picker, its search and its kinds. Where each stands, the classes app.css
 * draws them by, and the ids and `data-*` the declared checks find them by
 * are this pane's. The page around it (`.dev-ws[data-ws-tab="all"]
 * [data-ws-view="list"]`, its root) is the caller's, because a project's
 * Workshop draws its places around it.
 */

import type { ReactNode } from 'react';

import { NewChatButton } from '../../ai/new-chat-button';

export function ListPane({ hero = null, bar, afterBar = null, children, ...marks }: {
  /** The title line (../workshop/workshop-head.tsx ListHeadHero), over the controls; it scrolls away and they pin. */
  hero?: ReactNode;
  /** The controls, each the bar's own item, placed by app.css's `order`. */
  bar: ReactNode;
  /** What pins with the bar under it (the Board's steps). */
  afterBar?: ReactNode;
  /** The pane's body: the list, or what stands in its place. */
  children: ReactNode;
  /** The scope's own marks on the pane (`data-*`), which its checks find it by. */
  [mark: `data-${string}`]: string | undefined;
}): ReactNode {
  return (
    <section className="dev-ws-pane" data-ws-pane="" {...marks}>
      {hero}
      <div className="dev-ws-pane-head">
        <div className="dev-ws-allbar" data-ws-allbar="">{bar}</div>
        {afterBar}
      </div>
      <div className="dev-ws-pane-body">{children}</div>
    </section>
  );
}

/** New chat, across the pane under the title line (app.css `.dev-ws-newchat`). */
export function NewChatLine({ onOpen }: { onOpen: () => void }): ReactNode {
  return (
    <span className="dev-ws-newchat" data-ws-new-chat="">
      <NewChatButton onOpen={onOpen} />
    </span>
  );
}
