// #3571 — an open conversation's transcript hands itself to the native kit,
// so an iPhone keyboard does not push the message box off screen.
//
// Messages draws a conversation as one flex column (`.messages-thread-pane
// .platform-kb-column`) whose composer is pinned below a `flex-1` scroller.
// `app.css` lifts the column by the keyboard inset, so the scroller and the
// composer already make room for the keys. What they do not do is undo the
// page PAN iOS Safari makes while focusing the field: the browser scrolls the
// document to reveal the input, and with the shell fixed nothing scrolls it
// back, so the composer ends up above the part of the page being shown.
//
// The general chat, the topic thread and the dev chat all avoid that by
// handing their scroller to `PlatformUI.attachScreenFx`, which calls the kit's
// `attachKeyboardAvoidance`. Its settled pin runs about 120ms after the
// viewport stops moving and puts the page frame back with `window.scrollTo(0,
// 0)`. Messages never made that call, so this module is the same hand-off for
// a React component's own scroller.
//
// The kit ADDS `un-kb-avoid` to the element at runtime — never write it in a
// JSX class string: `.platform-kb-column .un-kb-avoid` in `app.css` zeroes the
// scroller's own inset so the column's reservation stays the only one.

import { useCallback, useEffect, useRef } from 'react';

/** The slice of `unNative` this module uses. */
export interface KeyboardAvoidanceKit {
  attachKeyboardAvoidance?: (
    el: Element,
    options?: Record<string, unknown>,
  ) => { detach?: () => void } | null | void;
}

function currentKit(): KeyboardAvoidanceKit | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as { unNative?: KeyboardAvoidanceKit }).unNative;
}

/**
 * Hand `el` to the kit's keyboard avoidance and return its teardown.
 *
 * A no-op teardown when there is no kit, no element, or the kit lacks the
 * function — and a kit that returns a handle without `detach()` is tolerated
 * too. A teardown that throws is swallowed: it runs from a ref callback, where
 * a throw would take the render down with it.
 */
export function attachKeyboardAvoidance(
  el: Element | null | undefined,
  kit?: KeyboardAvoidanceKit,
): () => void {
  const noop = () => {};
  if (!el) return noop;
  const un = kit ?? currentKit();
  if (!un || typeof un.attachKeyboardAvoidance !== 'function') return noop;
  const handle = un.attachKeyboardAvoidance(el, {});
  const detach = handle && typeof handle.detach === 'function' ? handle.detach.bind(handle) : null;
  if (!detach) return noop;
  return () => {
    try {
      detach();
    } catch {
      /* the element may already be gone; nothing to undo */
    }
  };
}

/**
 * A stable callback ref that attaches keyboard avoidance to the element it is
 * given, detaching the previous one first.
 *
 * Written as a callback ref rather than an effect so the attach follows the
 * node: the reply thread's pane renders only once a root is chosen, and the
 * same thread is mounted again on a project page's embedded #general, long
 * after its component first rendered. React calls a callback ref with `null`
 * on unmount; that (and the unmount effect, for a tree torn down without the
 * call) is the detach.
 *
 * When `target` is passed, the element is also written to it, so existing
 * effects that read `scroller.current` keep working unchanged.
 */
export function useKeyboardAvoidance<T extends Element>(
  target?: { current: T | null },
): (el: T | null) => void {
  const detachRef = useRef<(() => void) | null>(null);
  const detachNow = useCallback(() => {
    if (detachRef.current) {
      try {
        detachRef.current();
      } catch {
        /* already detached */
      }
      detachRef.current = null;
    }
  }, []);
  const setRef = useCallback(
    (el: T | null) => {
      detachNow();
      if (target) target.current = el;
      if (el) detachRef.current = attachKeyboardAvoidance(el);
    },
    [target, detachNow],
  );
  useEffect(() => detachNow, [detachNow]);
  return setRef;
}
