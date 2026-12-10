import { useEffect, useState, type RefObject } from 'react';
import { reducedMotion } from '../../lib/reduced-motion';
import { JumpToLatestButton } from '@/components/ui/chat';
import { useMessages } from '../../lib/i18n/react';
import { isNearBottom, type ScrollBox } from './stick-to-bottom';

export function showsToEnd(box: ScrollBox): boolean {
  return box.clientHeight > 0 && box.scrollHeight > box.clientHeight && !isNearBottom(box);
}

/**
 * The inbox's own foot, independent of the conversation's newest line.
 *
 * The same control as Jump to latest in every chat (@/components/ui/chat
 * JumpToLatestButton): the white pill with the down chevron and no words,
 * its name and tooltip saying where it goes (10 Dec 2026, the owner's call;
 * it said "Jump to bottom" in words before). No dot: the list's end is its
 * oldest chats, not anything new.
 */
export function InboxToEnd({ scroller }: { scroller: RefObject<HTMLDivElement | null> }) {
  const t = useMessages('messages');
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return undefined;
    const read = () => setShown(showsToEnd(el));
    const resize = new ResizeObserver(read);
    const changes = new MutationObserver(read);
    el.addEventListener('scroll', read, { passive: true });
    resize.observe(el);
    changes.observe(el, { childList: true, subtree: true });
    read();
    return () => { el.removeEventListener('scroll', read); resize.disconnect(); changes.disconnect(); };
  }, [scroller]);
  const name = t('messages:inbox.toEnd.name');
  return (
    <div className="relative z-10 shrink-0" data-inbox-to-end="">
      {/* 12px over the tab bar, in the lane the list leaves for it (app.css,
          "OLDEST CHATS HAS A LANE OF ITS OWN"); on the keys while they are
          up, when the bar is gone and the list ends there. */}
      <div className="pointer-events-none absolute inset-x-0 flex justify-center" style={{ bottom: 'calc(var(--platform-tabs-h, 0px) + var(--un-kb-inset, 0px) + 12px)' }}>
        <JumpToLatestButton
          shown={shown} aria-label={name} title={name}
          onClick={() => scroller.current?.scrollTo({ top: scroller.current.scrollHeight,
            behavior: reducedMotion() ? 'auto' : 'smooth' })}
        />
      </div>
    </div>
  );
}
