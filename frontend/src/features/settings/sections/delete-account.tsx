import { useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { SectionHeading } from '@/components/ui/field';
import { DeleteAccount } from '../delete-account';
import { useMessages } from '../../../lib/i18n/react';

/** The filename the server put on the download, or a safe fallback. */
function filenameFrom(response: Response): string {
  const disposition = response.headers.get('Content-Disposition') || '';
  const match = /filename="([^"]+)"/.exec(disposition);
  return match && match[1] ? match[1] : 'homeroom-data.json';
}

/** #7283: "Download my data", one JSON file of the account's own record. Sits
 * above Delete account at the foot of the Account page, as the mutation-free
 * neighbour of the one control that cannot be undone. */
function ExportData() {
  const t = useMessages('settings');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const pending = useRef(false);

  async function download() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true); setMessage(''); setError('');
    try {
      const response = await fetch('/api/me/export', { credentials: 'same-origin' });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || t('settings:export.failed'));
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filenameFrom(response);
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 0);
      setMessage(t('settings:export.saved'));
    } catch (err: any) {
      setError(err?.message || t('settings:export.connectionError'));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return (
    <div>
      <SectionHeading title={t('settings:export.title')}>
        {t('settings:export.intro')}
      </SectionHeading>
      <Button
        type="button"
        variant="pillNeutral"
        ink="neutral"
        className="mt-2"
        disabled={busy}
        onClick={() => void download()}
      >
        {busy ? t('settings:export.busy') : t('settings:export.download')}
      </Button>
      {message ? <p role="status" className="mt-2 text-sm">{message}</p> : null}
      {error ? (
        <p role="alert" className="mt-2 text-sm text-zinc-500 dark:text-zinc-400">
          {error}{' '}
          <button
            type="button"
            className="font-semibold underline underline-offset-2"
            onClick={() => void download()}
          >
            {t('core:common.tryAgain')}
          </button>
        </p>
      ) : null}
    </div>
  );
}

export function DeleteAccountSection() {
  const t = useMessages('settings');
  // The Settings router owns only this static wrapper's visibility. The
  // export row and the confirmation form beneath it are entirely React-owned.
  return (
    <div data-settings-section="delete-account" className="hidden">
      <div className="mb-6">
        <ExportData />
      </div>
      <SectionHeading title={t('settings:deleteAccount.title')}>
        {t('settings:deleteAccount.intro')}
      </SectionHeading>
      <DeleteAccount />
    </div>
  );
}
