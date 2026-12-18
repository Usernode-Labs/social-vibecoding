/**
 * The Dev screen's frame: the scroll host with its notices and the #dev-body
 * host the Workshop mounts into. The Board by stage is gone, so the frame no
 * longer switches between the Workshop and a kanban board.
 */

import type { ReactNode } from 'react';

import { Alert } from '@/components/ui/alert';
import { Button, buttonVariants } from '@/components/ui/button';
import { StateTag } from '@/components/ui/state-tag';

import { useMessages } from '../../lib/i18n/react';
import { useStoreState } from '../../lib/use-store-state';
import { skeletonListHtml } from './card/skeleton';
import { isChannelPlace } from './workshop/places';
import {
  mainPauseAction, mainPauseShown, mainPauseStore, mainPauseTag, mainPauseText, type MainPauseState,
} from './main-pause-store';
import { releaseStallStore, releaseStallView, type ReleaseStallState } from './release-stall-store';
import { codePauseStore, type CodePauseState } from './code-pause-store';
import { useEffect, useRef, useState } from 'react';

/** The Dev frame's props, unchanged from AppView.renderDevView's mount call. */
export interface DevBoardFrameProps {
  illustrationApp?: any;
  canManageIllustration?: boolean;
  selfHosted: boolean;
  readOnly: boolean;
  canCollaborate: boolean;
  showsMembers: boolean;
  cardCls: string;
  cardHoverCls: string;
}

const DEV_BODY_WORKSHOP_INITIAL = { __html: '<div id="dev-workshop">' + skeletonListHtml(4) + '</div>' };
const DEV_BODY_PLACE_INITIAL = { __html: '<div id="dev-workshop"></div>' };

function opensOnOwnShape(): boolean {
  try {
    const tab = (window as any).AppView?._workshopTab?.();
    return tab === 'status' || isChannelPlace(tab);
  } catch {
    return false;
  }
}

function useBodyInitial(): { __html: string } {
  const chosen = useRef<{ __html: string } | null>(null);
  if (!chosen.current) {
    chosen.current = opensOnOwnShape() ? DEV_BODY_PLACE_INITIAL : DEV_BODY_WORKSHOP_INITIAL;
  }
  return chosen.current;
}

function MainPauseNotice(): ReactNode {
  const t = useMessages('project');
  const s = useStoreState<MainPauseState>(mainPauseStore);
  const btnRef = useRef<HTMLButtonElement>(null);
  const [now, setNow] = useState(() => Date.now());
  const ticking = mainPauseShown(s) && s.step === 'building';
  useEffect(() => {
    if (!ticking) return undefined;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 60000);
    return () => window.clearInterval(id);
  }, [ticking]);
  if (!mainPauseShown(s)) return null;
  const resume = () => {
    if (!s.slug) return;
    window.AppView?.resumeMainMerges?.(s.slug, btnRef.current);
  };
  const tag = mainPauseTag(s, now);
  const action = mainPauseAction(s);
  return (
    <Alert variant="notice" density="compact" data-main-pause={s.step}>
      <div className="flex flex-col gap-2">
        <span className="min-w-0">{mainPauseText(s)}</span>
        {tag || action || s.canResume ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            {tag ? (
              <StateTag state={tag.state} data-main-pause-tag="">
                {tag.text}
              </StateTag>
            ) : null}
            {action ? (
              <a
                href={action.href}
                data-main-pause-action={action.kind}
                className={buttonVariants({ variant: 'neutral', ink: 'neutral', size: 'xs', layout: 'shrink' })}
              >
                {action.text}
              </a>
            ) : null}
            {s.canResume ? (
              <Button
                ref={btnRef}
                variant="link"
                size="link"
                ink="link"
                className="ms-auto"
                onClick={resume}
                title={t('project:pause.resumeHint')}
              >
                {t('project:pause.resume')}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </Alert>
  );
}

function ReleaseStallNotice(): ReactNode {
  const t = useMessages('project');
  const s = useStoreState<ReleaseStallState>(releaseStallStore);
  const [rerun, setRerun] = useState<'idle' | 'busy' | 'asked' | 'failed'>('idle');
  const [now, setNow] = useState(() => Date.now());
  const view = releaseStallView(s, now);
  const ticking = !!view && view.phase === 'slow';
  useEffect(() => {
    if (!ticking) return undefined;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 60000);
    return () => window.clearInterval(id);
  }, [ticking]);
  if (!view) return null;
  const askRerun = async () => {
    if (rerun === 'busy') return;
    setRerun('busy');
    try {
      const resp = await fetch('/api/admin/release-stall/rerun', { method: 'POST', headers: { 'Content-Type': 'application/json' } });
      setRerun(resp.ok ? 'asked' : 'failed');
    } catch {
      setRerun('failed');
    }
  };
  const quiet = view.tone === 'quiet';
  const body = (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <span className="min-w-0">{view.text}</span>
      {view.tag ? (
        <StateTag state={view.tag.work ? 'working' : 'plain'} data-release-stall-tag="">
          {view.tag.text}
        </StateTag>
      ) : null}
      {view.followHref ? (
        <a
          href={view.followHref}
          data-release-stall-follow=""
          className={buttonVariants({ variant: 'neutral', ink: 'neutral', size: 'xs', layout: 'shrink' })}
        >
          {t('project:releaseStall.followIt')}
        </a>
      ) : null}
      {view.rerun === 'button' && rerun !== 'asked' ? (
        <Button
          variant="neutral"
          ink="neutral"
          size="xs"
          layout="shrink"
          data-release-stall-rerun="button"
          disabled={rerun === 'busy'}
          onClick={askRerun}
        >
          {rerun === 'busy' ? t('project:releaseStall.rerunning') : t('project:releaseStall.rerun')}
        </Button>
      ) : null}
      {view.rerun === 'quiet' && rerun !== 'asked' ? (
        <Button
          variant="link"
          size="link"
          ink="link"
          data-release-stall-rerun="quiet"
          disabled={rerun === 'busy'}
          onClick={askRerun}
        >
          {rerun === 'busy' ? t('project:releaseStall.rerunning') : t('project:releaseStall.rerun')}
        </Button>
      ) : null}
      {view.runUrl ? (
        <a
          href={view.runUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="underline underline-offset-2"
        >
          {t('project:releaseStall.openRun')}
        </a>
      ) : null}
      {rerun === 'asked' || rerun === 'failed' ? (
        <span role="status" className="min-w-0">
          {rerun === 'asked' ? t('project:releaseStall.rerunAsked') : t('project:releaseStall.rerunFailed')}
        </span>
      ) : null}
    </div>
  );
  if (quiet) {
    return (
      <div
        data-release-stall={view.phase}
        data-release-stall-kind={s.kind || 'unknown'}
        title={view.detail || undefined}
        className="rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm text-zinc-600 dark:border-zinc-800 dark:bg-zinc-900/40 dark:text-zinc-400"
      >
        {body}
      </div>
    );
  }
  return (
    <Alert
      variant="notice"
      density="compact"
      data-release-stall={view.phase}
      data-release-stall-kind={s.kind || 'unknown'}
      title={view.detail || undefined}
    >
      {body}
    </Alert>
  );
}

function CodePauseNotice(): ReactNode {
  const t = useMessages('project');
  const s = useStoreState<CodePauseState>(codePauseStore);
  if (!s.paused) return null;
  return (
    <Alert variant="notice" density="compact" data-code-pause="github" title={t('project:codePause.notice')}>
      <span>{t('project:codePause.notice')}</span>
    </Alert>
  );
}

export function DevBoardFrame(_props: DevBoardFrameProps) {
  const mainPaused = mainPauseShown(useStoreState<MainPauseState>(mainPauseStore));
  const releaseStalled = !!releaseStallView(useStoreState<ReleaseStallState>(releaseStallStore));
  const codePaused = useStoreState<CodePauseState>(codePauseStore).paused;
  const bodyInitial = useBodyInitial();
  return (
    <div className="flex flex-col h-full min-h-0 dc-lift dc-lift-strip">
      <div
        id="dev-forum-scroll"
        className="flex-1 min-h-0 overflow-y-auto overscroll-contain platform-safe-scroll"
      >
        <div id="dev-main-pause-notice" className={mainPaused ? 'px-3 pt-2' : 'px-3 pt-2 hidden'}>
          <MainPauseNotice />
        </div>
        <div id="dev-release-stall-notice" className={releaseStalled ? 'px-3 pt-2' : 'px-3 pt-2 hidden'}>
          <ReleaseStallNotice />
        </div>
        <div id="dev-code-pause-notice" className={codePaused ? 'px-3 pt-2' : 'px-3 pt-2 hidden'}>
          <CodePauseNotice />
        </div>
        <div
          id="dev-body"
          className="px-3 py-2"
          dangerouslySetInnerHTML={bodyInitial}
        />
      </div>
    </div>
  );
}
