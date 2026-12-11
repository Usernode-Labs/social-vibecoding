/**
 * A PHONE'S WIDTH (under 768px), read where a part draws differently there:
 * the project picker as a sheet (./lists.tsx), a thread's head over the list
 * (../dev-board/list/beside-chat.tsx), a preview the whole screen
 * (./index.tsx). All workshop threads draws no drawer of its own since 10 Dec
 * 2026: it is the Workshop's page with every project in it, and its chat
 * stands over the list on a phone as the Workshop's does.
 */
import { useEffect, useState } from 'react';
import { PHONE_QUERY } from '../../lib/layout';

export { PHONE_QUERY };

/** Whether this is a phone's width. False on the first render, as the prerender is. */
export function usePhone(): boolean {
  const [phone, setPhone] = useState(false);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const mq = window.matchMedia(PHONE_QUERY);
    const apply = () => setPhone(mq.matches);
    apply();
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, []);
  return phone;
}
