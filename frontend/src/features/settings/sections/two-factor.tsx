import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { GroupedList } from '@/components/ui/grouped-list';

import { useMessages } from '../../../lib/i18n/react';
import { t as translate } from '../../../lib/i18n/runtime';
import {
  EDITOR_ACTIONS, EDITOR_NOTE, RowAction, ROW_EDITOR, SignInRow,
} from './sign-in-row';

type TwoFactorStatus = {
  enabled: boolean;
  email: string | null;
  emailVerified: boolean;
};

/** The one-open-editor event the Account page's sign-in rows share. */
const EDITOR_EVENT = 'usernode:settings-account-editor';
const LOAD_TIMEOUT_MS = 15000;

async function api(action = '', signal?: AbortSignal) {
  const response = await fetch(`/api/me/two-factor${action}`, {
    method: action ? 'POST' : 'GET',
    credentials: 'same-origin',
    signal,
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result || typeof result !== 'object') {
    throw new Error(result?.error || translate('settings:twoFactor.requestFailed'));
  }
  return result as TwoFactorStatus;
}

/**
 * Two-factor sign-in (request #7283): a code mailed to the confirmed address
 * after the password. The row reads first, like Password above it, and its
 * form opens under it. React-owned throughout, so only this component writes
 * inside it.
 */
function TwoFactorForm() {
  const t = useMessages('settings');
  const [reload, setReload] = useState(0);
  const [status, setStatus] = useState<TwoFactorStatus | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const generation = useRef(0);
  const root = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | null = null;
    const refresh = () => {
      const seq = ++generation.current;
      if (timer) clearTimeout(timer);
      controller?.abort();
      controller = typeof AbortController === 'function' ? new AbortController() : null;
      const ours = controller;
      setStatus(null); setOpen(false); setMessage(''); setError(''); setBusy(false);
      timer = setTimeout(() => ours?.abort(), LOAD_TIMEOUT_MS);
      void api('', ours?.signal).then((value) => {
        if (seq !== generation.current) return;
        setStatus(value);
      }).catch((err: Error) => {
        if (seq !== generation.current) return;
        setError(err?.name === 'AbortError' || !err?.message ? t('settings:twoFactor.requestFailed') : err.message);
      }).finally(() => {
        if (seq === generation.current && timer) clearTimeout(timer);
      });
    };
    const onSection = (event: Event) => {
      const wrapper = root.current?.closest('[data-settings-section]');
      const shown = (event as CustomEvent).detail?.section === 'two-factor'
        || (!!wrapper && !wrapper.classList.contains('hidden'));
      if (shown) refresh();
      else { ++generation.current; setOpen(false); }
    };
    const onEditor = (event: Event) => {
      setOpen((event as CustomEvent).detail?.part === 'two-factor');
    };
    window.addEventListener('usernode:settings-section', onSection);
    window.addEventListener(EDITOR_EVENT, onEditor);
    refresh();
    return () => {
      ++generation.current;
      if (timer) clearTimeout(timer);
      controller?.abort();
      window.removeEventListener('usernode:settings-section', onSection);
      window.removeEventListener(EDITOR_EVENT, onEditor);
    };
    // `t` only words a failed read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reload]);

  const openEditor = () => {
    setMessage(''); setError('');
    setOpen(true);
    try {
      window.dispatchEvent(new CustomEvent(EDITOR_EVENT, { detail: { part: 'two-factor' } }));
    } catch { /* the form is open either way */ }
  };
  const closeEditor = () => {
    setOpen(false); setMessage(''); setError('');
  };

  const submit = async () => {
    if (!status) return;
    const seq = generation.current;
    setBusy(true); setError(''); setMessage('');
    try {
      const result = await api(status.enabled ? '/disable' : '/enable');
      if (seq !== generation.current) return;
      setStatus(result);
      setOpen(false);
      setMessage(result.enabled
        ? t('settings:twoFactor.enabledNotice', { email: result.email || '' })
        : t('settings:twoFactor.disabledNotice'));
    } catch (err) {
      if (seq === generation.current) setError((err as Error).message);
    } finally {
      if (seq === generation.current) setBusy(false);
    }
  };

  let value: string;
  if (status) {
    value = status.enabled
      ? t('settings:twoFactor.rowOn')
      : t('settings:twoFactor.rowOff');
  } else {
    value = error ? t('settings:twoFactor.rowFailed') : t('settings:twoFactor.loading');
  }

  const canEnable = !!status && status.emailVerified && !!status.email;

  return (
    <div ref={root} data-account-two-factor-form className="space-y-3">
      <GroupedList className="mx-0">
        <SignInRow
          title={t('settings:twoFactor.title')}
          value={<span role={status || error ? undefined : 'status'}>{value}</span>}
          action={status ? (
            !open ? (
              <RowAction type="button" aria-expanded="false" onClick={openEditor}>
                {status.enabled ? t('settings:twoFactor.turnOff') : t('settings:twoFactor.turnOn')}
              </RowAction>
            ) : null
          ) : error ? (
            <RowAction type="button" onClick={() => setReload((n) => n + 1)}>
              {t('core:common.tryAgain')}
            </RowAction>
          ) : null}
        />
        {status && open ? (
          <div className={ROW_EDITOR}>
            {!status.enabled && !canEnable ? (
              <p className={EDITOR_NOTE}>{t('settings:twoFactor.confirmEmailFirst')}</p>
            ) : (
              <p className={EDITOR_NOTE}>
                {status.enabled
                  ? t('settings:twoFactor.turnOffNote', { email: status.email || '' })
                  : t('settings:twoFactor.turnOnNote', { email: status.email || '' })}
              </p>
            )}
            <div className={EDITOR_ACTIONS}>
              {!status.enabled && !canEnable ? null : (
                <Button type="button" variant="pillAccent" size="pill" disabled={busy} onClick={() => void submit()}>
                  {busy
                    ? t('settings:twoFactor.working')
                    : status.enabled ? t('settings:twoFactor.turnOff') : t('settings:twoFactor.turnOn')}
                </Button>
              )}
              <Button type="button" variant="pillNeutral" size="pill" ink="neutral" disabled={busy} onClick={closeEditor}>
                {t('core:common.cancel')}
              </Button>
            </div>
          </div>
        ) : null}
      </GroupedList>
      {error && !status ? (
        <p role="alert" className="text-sm text-zinc-500 dark:text-zinc-400">
          {t('settings:twoFactor.requestFailed')}{' '}
          <button
            type="button"
            className="font-semibold underline underline-offset-2"
            onClick={() => setReload((n) => n + 1)}
          >
            {t('core:common.tryAgain')}
          </button>
        </p>
      ) : null}
      {message ? <p role="status" className="text-sm">{message}</p> : null}
      {error ? <p role="alert" className="text-sm text-red-700 dark:text-red-400">{error}</p> : null}
    </div>
  );
}

export function TwoFactorSection() {
  return (
    <div data-settings-section="two-factor" className="hidden">
      <TwoFactorForm />
    </div>
  );
}
