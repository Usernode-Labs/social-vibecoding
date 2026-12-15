import { Suspense, lazy, useEffect, useRef, useState } from 'react';

import { useMessages } from '../../lib/i18n/react';
import {
  askOs,
  askTelemetry,
  claimAsk,
  planAsk,
  recordAsk,
  type StoreLink,
} from './ask-state';
import type { AskPlan } from './decide';

/*
 * The one-line form of the notification ask for the first session's build
 * screen (../first-session/made.tsx MadeStatus), on both surfaces:
 *
 *   app   "Notify me": the phone's own permission prompt behind the tap.
 *   web   "We'll email you when it's live." with "Get the app" where an email
 *         will go out, else the link alone. A phone opens the store link; a
 *         computer opens the Get the app sheet.
 *
 * No Not now: an untouched line records nothing, and once answered the line
 * goes. Renders nothing until planAsk is read, so the prerender stays empty.
 */

const GetAppSheet = lazy(() => import('./get-app-sheet').then((m) => ({ default: m.GetAppSheet })));

type Phase = 'hidden' | 'app' | 'web' | 'asking';

/** What the line shows for a plan: Notify me, the email line and Get the app, the link alone, or nothing. Pure. */
export type NotifyLineKind = 'app' | 'email' | 'web' | null;
export function notifyLineOf(plan: AskPlan): NotifyLineKind {
  if (plan.show === 'app') return 'app';
  if (plan.show === 'web') return plan.email ? 'email' : 'web';
  return null;
}

export function NotifyLine() {
  const t = useMessages('notifications');
  const [phase, setPhase] = useState<Phase>('hidden');
  const [email, setEmail] = useState(false);
  const [links, setLinks] = useState<StoreLink[]>([]);
  const [phone, setPhone] = useState(false);
  const [sheet, setSheet] = useState(false);
  const release = useRef<(() => void) | null>(null);

  useEffect(() => {
    let live = true;
    const letGo = claimAsk('app_building');
    if (!letGo) return undefined;
    release.current = letGo;
    void planAsk('app_building').then((ctx) => {
      if (!live) return;
      const { plan } = ctx;
      const kind = notifyLineOf(plan);
      if (kind === 'app') {
        setPhase('app');
        return;
      }
      if (kind === 'web' || kind === 'email') {
        setEmail(kind === 'email');
        setLinks(ctx.links);
        setPhone(ctx.os !== null);
        setPhase('web');
        return;
      }
      setPhase('hidden');
      letGo();
      release.current = null;
    });
    return () => {
      live = false;
      letGo();
      release.current = null;
    };
  }, []);

  if (phase === 'hidden') return null;

  const hide = () => {
    setPhase('hidden');
    release.current?.();
    release.current = null;
  };

  const notifyMe = async () => {
    if (phase !== 'app') return;
    setPhase('asking');
    const telemetry = askTelemetry();
    const answer = await askOs();
    if (answer.outcome !== 'no-app') {
      void recordAsk('app', 'app_building', 'yes');
    }
    if (answer.outcome === 'granted') telemetry.done('success');
    else if (answer.outcome === 'denied') telemetry.done('failure', { errorCode: 'access_denied' });
    else telemetry.done('failure', { errorCode: 'unknown' });
    hide();
  };

  const gotApp = () => {
    askTelemetry().done('success');
    void recordAsk('web', 'app_building', 'yes');
  };

  const linkClass = 'font-semibold text-violet-700 dark:text-violet-300';

  return (
    <>
    <p data-notify-line={phase === 'app' || phase === 'asking' ? 'app' : email ? 'email' : 'web'} className="mt-1 text-[13px] leading-[18px] text-zinc-500 dark:text-zinc-400">
      {phase === 'app' || phase === 'asking' ? (
        <button
          type="button"
          disabled={phase === 'asking'}
          onClick={() => { void notifyMe(); }}
          className={linkClass}
        >
          {t('notifications:ask.notifyMe')}
        </button>
      ) : email ? (
        <>
          {`${t('notifications:ask.line.emailLive')} `}
          {phone && links[0] ? (
            <a
              href={links[0].url}
              target="_blank"
              rel="noopener noreferrer"
              data-notify-line-yes=""
              onClick={() => { gotApp(); hide(); }}
              className={linkClass}
            >
              {t('notifications:ask.web.getApp')}
            </a>
          ) : (
            <button type="button" data-notify-line-yes="" onClick={() => { gotApp(); setSheet(true); }} className={linkClass}>
              {t('notifications:ask.web.getApp')}
            </button>
          )}
        </>
      ) : phone && links[0] ? (
        <a
          href={links[0].url}
          target="_blank"
          rel="noopener noreferrer"
          data-notify-line-yes=""
          onClick={() => { gotApp(); hide(); }}
          className={linkClass}
        >
          {t('notifications:ask.web.title.app_building')}
        </a>
      ) : (
        <button type="button" data-notify-line-yes="" onClick={() => { gotApp(); setSheet(true); }} className={linkClass}>
          {t('notifications:ask.web.title.app_building')}
        </button>
      )}
    </p>
    {sheet ? (
      <Suspense fallback={null}>
        <GetAppSheet links={links} onClose={() => { setSheet(false); hide(); }} />
      </Suspense>
    ) : null}
    </>
  );
}
