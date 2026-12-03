/**
 * The app list could not be loaded (#1899).
 *
 * Home's grid and the directory screen used to say so in one red line —
 * "Failed to load apps" — with nothing to do about it but reload the whole
 * page. This is the one error state both draw: what happened in plain words,
 * the likely cause, and a Retry that re-runs the same load. Offline is NOT
 * this state: Home says "You're offline" in its own muted notice, because
 * that one is not a failure and retrying cannot fix it.
 *
 * Rendered only after a failed fetch, never in the first paint, so it never
 * takes part in the shell's prerender.
 */

import { Button } from '@/components/ui/button';
import { WarningTriangleIcon } from '@/components/ui/icons';

import { useMessages } from '../../lib/i18n/react';

/** The message id of the line under the title: what happened and what to try. */
export const APPS_LOAD_ERROR_DETAIL = 'discover:loadError.detail';

/**
 * The warning LINE, for an action that did not go through (#7399).
 *
 * The same amber warning icon as the block above, at text size, one plain
 * sentence, and Try again only where trying the same thing again can help.
 * An action whose own button (Send, Save, Propose close) already does the
 * same thing again leaves the line without a button.
 */
export function InlineError({ message, onRetry, retryAttrs, rootAttrs, className = '' }: {
  message: string;
  onRetry?: () => void;
  retryAttrs?: Record<string, string>;
  rootAttrs?: Record<string, string>;
  className?: string;
}) {
  const t = useMessages('core');
  return (
    <p
      {...rootAttrs}
      role="alert"
      className={`flex items-start gap-2 text-sm text-zinc-700 dark:text-zinc-300 ${className}`}
    >
      <WarningTriangleIcon className="h-4 w-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" aria-hidden="true" />
      <span>
        {message}
        {onRetry ? (
          <button
            type="button"
            className="ms-1 font-semibold text-violet-700 hover:underline dark:text-violet-400"
            onClick={onRetry}
            {...retryAttrs}
          >
            {t('core:common.tryAgain')}
          </button>
        ) : null}
      </span>
    </p>
  );
}

export function AppsLoadError({ title, onRetry, detail, retryLabel, retryAttrs, rootAttrs, className = '' }: {
  title: string;
  /** Omit it where there is nothing to try again: the block then draws no button. */
  onRetry?: () => void;
  /** Overrides the line under the title; defaults to the directory's own. */
  detail?: string;
  /** Overrides the button's words; defaults to "Try again". */
  retryLabel?: string;
  /** Hooks a caller's declared checks find on the retry button. */
  retryAttrs?: Record<string, string>;
  /** Hooks a caller's declared checks find on the block. */
  rootAttrs?: Record<string, string>;
  className?: string;
}) {
  const t = useMessages('discover');
  return (
    <div
      {...rootAttrs}
      role="alert"
      data-apps-load-error=""
      className={`apps-load-error flex flex-col items-center gap-2 px-6 py-8 text-center ${className}`}
    >
      <WarningTriangleIcon className="h-8 w-8 text-amber-600 dark:text-amber-400" aria-hidden="true" />
      <p className="text-[15px] font-semibold text-zinc-900 dark:text-zinc-100">{title}</p>
      <p className="max-w-xs text-sm text-zinc-500 dark:text-zinc-400">{detail == null ? t(APPS_LOAD_ERROR_DETAIL) : detail}</p>
      {onRetry ? (
        <Button type="button" variant="pillAccent" size="pill" className="mt-1" onClick={onRetry} {...retryAttrs}>
          {retryLabel == null ? t('core:common.tryAgain') : retryLabel}
        </Button>
      ) : null}
    </div>
  );
}
