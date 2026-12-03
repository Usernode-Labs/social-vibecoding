/**
 * Per-app notification settings (#app-notifications-modal), for #1374.
 *
 * ── Why this is here and not in App settings ──────────────────────────
 *
 * The obvious home was `./app-settings.tsx` — it is already the per-app
 * dialog. It is also gated: the tile menu only offers it to an admin, the
 * creator, or somebody whose app has other contributors. Notification
 * preferences belong to everybody who USES an app, and most of those people
 * are none of those things, so putting the switches there would have hidden
 * them from nearly everyone who wants them.
 *
 * So this is its own dialog, opened from the ungated part of the same tile
 * menu, next to "Add to Your apps" — which is the closest thing the platform
 * already had to a per-app subscription control.
 *
 * ── One switch, both places ───────────────────────────────────────────
 *
 * Each row governs the on-platform notification AND the phone push
 * together. That is not two writes kept in agreement: the preference gates
 * whether the notification is CREATED, and mobile_push_deliveries references
 * notifications(id), so a row that never exists can never be pushed. See
 * services/notification-preferences.js.
 *
 * ── `source` is why there are three states and two controls ───────────
 *
 * A category can be ON, OFF, or FOLLOWING YOUR DEFAULT, and the third is not
 * a third switch position — it is the ABSENCE of a per-app row. The switch
 * shows the resolved answer and flipping it writes an override; "Follow my
 * default" clears it again. Storing the default's current value instead
 * would freeze it, so an app set to "follow" would quietly stop following
 * the first time a default changed.
 */

import { useState, type ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import { DialogCard, DialogRoot } from '@/components/ui/dialog';

import { AppsLoadError, InlineError } from '../apps/load-error';
import { plainErrorText } from '../../lib/error-text';
import { useMessages } from '../../lib/i18n/react';
import { useDialog } from './use-dialog';

type Category = {
  key: string;
  label: string;
  description: string;
  defaultEnabled: boolean;
  enabled: boolean;
  source: 'app' | 'account' | 'default';
};

export function AppNotificationsDialog(): ReactNode {
  const t = useMessages('dialogs');
  const [appName, setAppName] = useState('');
  const [slug, setSlug] = useState('');
  const [categories, setCategories] = useState<Category[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function load(target: string) {
    setLoading(true);
    setError('');
    try {
      const res = await fetch(`/api/apps/${encodeURIComponent(target)}/notification-preferences`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || t('dialogs:appNotifications.error.load'));
      setAppName(data.app?.name || target);
      setCategories(data.categories || []);
    } catch (err) {
      setError(plainErrorText(err, t('dialogs:appNotifications.error.load')));
    } finally {
      setLoading(false);
    }
  }

  const dialog = useDialog<{ slug: string }>('appNotifications', {
    onOpen: (payload) => {
      const target = payload?.slug || '';
      setSlug(target);
      setCategories([]);
      setError('');
      if (target) void load(target);
    },
    onClose: () => {
      setCategories([]);
      setError('');
    },
  });

  // `null` CLEARS the override, which is the "follow my default" path — see
  // the header. Optimistic, then reconciled with the server's own answer,
  // because the resolved value after a clear is the account layer's and this
  // component does not know it.
  async function write(key: string, value: boolean | null) {
    if (!slug) return;
    setBusy(true);
    setError('');
    try {
      const res = await fetch(`/api/apps/${encodeURIComponent(slug)}/notification-preferences`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ preferences: { [key]: value } }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || t('dialogs:appNotifications.error.save'));
      setCategories(data.categories || []);
    } catch (err) {
      setError(plainErrorText(err, t('dialogs:appNotifications.error.save')));
    } finally {
      setBusy(false);
    }
  }

  return (
    <DialogRoot
      id="app-notifications-modal"
      ref={dialog.rootRef}
      {...dialog.backdropProps}
      layout="scroll"
    >
      <DialogCard size="md" relative>
        <h2 className="text-lg font-bold mb-1 text-zinc-900 dark:text-zinc-100">
          {t('dialogs:appNotifications.title')}
        </h2>
        <p className="text-sm text-zinc-600 dark:text-zinc-400 mb-4">
          {appName
            ? t('dialogs:appNotifications.intro.named', { app: appName })
            : t('dialogs:appNotifications.intro.unnamed')}
        </p>

        {loading ? (
          <p className="text-xs text-zinc-500 dark:text-zinc-400">{t('core:common.loading')}</p>
        ) : null}

        <div className="space-y-3">
          {categories.map((category) => (
            <div key={category.key} className="flex items-start justify-between gap-4">
              <span className="min-w-0">
                <span className="block text-sm font-medium text-zinc-800 dark:text-zinc-200">
                  {category.label}
                </span>
                <span className="block text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
                  {category.description}
                </span>
                {category.source === 'app' ? (
                  <button
                    type="button"
                    className="mt-1 text-xs text-violet-700 underline dark:text-violet-300"
                    onClick={() => { void write(category.key, null); }}
                  >
                    {t('dialogs:appNotifications.followDefault')}
                  </button>
                ) : (
                  <span className="block text-xs text-zinc-400 mt-1 dark:text-zinc-500">
                    {category.source === 'account' ? t('dialogs:appNotifications.source.account') : t('dialogs:appNotifications.source.default')}
                  </span>
                )}
              </span>
              <input
                type="checkbox"
                className="un-switch mt-0.5 shrink-0"
                data-app-notification-category={category.key}
                checked={category.enabled}
                disabled={busy}
                onChange={(event) => { void write(category.key, event.currentTarget.checked); }}
              />
            </div>
          ))}
        </div>

        {error && !loading && categories.length === 0 ? (
          <AppsLoadError
            className="mt-3"
            title={t('dialogs:appNotifications.error.loadTitle')}
            detail={error}
            onRetry={() => void load(slug)}
          />
        ) : null}

        {error && categories.length > 0 ? (
          <div id="app-notifications-error" className="mt-3">
            <InlineError message={error} />
          </div>
        ) : null}

        <p className="text-xs text-zinc-500 dark:text-zinc-500 mt-4 leading-relaxed">
          {t('dialogs:appNotifications.note')}
        </p>

        <div className="flex justify-end mt-5">
          <Button
            type="button"
            id="app-notifications-done"
            variant="neutral"
            ink="neutral"
            onClick={() => dialog.close()}
          >
            {t('core:common.done')}
          </Button>
        </div>
      </DialogCard>
    </DialogRoot>
  );
}
