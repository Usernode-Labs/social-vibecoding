/**
 * "COULDN'T OPEN THIS THREAD", in the thread's place (12 Dec 2026, stage 5
 * of one thread host, in All workshop threads' column; 14 Dec 2026, every
 * view's thread host too, ./read-failure.ts).
 *
 * What happened, and what can be done about it:
 *
 *   - `gone`: it may have been removed, or it is in a project the viewer
 *     cannot see. Nothing to try again; the way back, where the view has one.
 *   - `offline`: it was not read at all. Try again, and the block asks again
 *     by itself until it opens (`useAskAgain`). The line says to check the
 *     connection while the shell is offline, and otherwise that Homeroom did
 *     not answer and the thread opens here when it does.
 *
 * The block and its words are the ones a failed load draws on Home and
 * Discover (../apps/load-error.tsx). `back` is the view's way back to its
 * list: All workshop threads' column draws it; the Workshop's panel has its
 * own (its bar's ✕, the list beside it).
 */

import type { ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import { AppsLoadError } from '../apps/load-error';
import { useMessages } from '../../lib/i18n/react';
import { useAskAgain, type ThreadFailure } from './read-failure';

export interface ThreadFailedBack {
  label: string;
  onBack: () => void;
}

export function ThreadFailed({ failure, onRetry, back = null, className }: {
  failure: ThreadFailure;
  /** Read it again: Try again, and the block's own asking. */
  onRetry: () => void;
  back?: ThreadFailedBack | null;
  className: string;
}): ReactNode {
  const t = useMessages('agent');
  const gone = failure === 'gone';
  const offlineNow = useAskAgain(gone ? null : onRetry);
  const detail = gone
    ? t('agent:sidePanel.thread.failed.gone')
    : offlineNow ? t('agent:sidePanel.thread.failed.offline') : t('agent:sidePanel.thread.failed.noAnswer');
  return (
    <div className={className} data-thread-failed={failure}>
      <AppsLoadError
        title={t('agent:sidePanel.thread.failed.title')}
        detail={detail}
        onRetry={gone ? back?.onBack : onRetry}
        retryLabel={gone ? back?.label : undefined}
        retryAttrs={gone ? { 'data-thread-failed-back': '' } : { 'data-thread-failed-retry': '' }}
      />
      {gone || !back ? null : (
        <Button type="button" variant="link" size="link" ink="link" className="self-center" onClick={back.onBack} data-thread-failed-back="">
          {back.label}
        </Button>
      )}
    </div>
  );
}
