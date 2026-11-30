import { useCallback, useState } from 'react';
import { Switch } from '@/components/ui/switch';
import { useMessages } from '../../lib/i18n/react';
import { useIsomorphicLayoutEffect, useWindowEvent } from '../../lib/legacy-dom';
import { NEW_WORKSHOP_EVENT, NEW_WORKSHOP_KEY, newWorkshopOn, saveNewWorkshop } from '../../lib/new-workshop';

/**
 * Experimental: New Workshop (30 Nov 2026, ../../lib/new-workshop.ts), a
 * switch kept on the DEVICE, as Advanced mode is (./interface-mode-control.tsx),
 * and drawn the same way. Off by default. This subtree is owned entirely by
 * React; settings.js never binds inside it.
 */
export function NewWorkshopControl() {
  const t = useMessages('settings');
  const [on, setOn] = useState(false);
  const [failed, setFailed] = useState(false);
  const sync = useCallback(() => {
    setOn(newWorkshopOn());
    setFailed(false);
  }, []);
  useIsomorphicLayoutEffect(sync, [sync]);
  useWindowEvent('storage', (event) => {
    const { key } = event as StorageEvent;
    if (key === NEW_WORKSHOP_KEY || key === null) sync();
  });
  useWindowEvent(NEW_WORKSHOP_EVENT, sync);
  useWindowEvent('usernode:settings-section', sync);

  return (
    <div className="ui-swrow" data-new-workshop={on ? 'on' : 'off'}>
      <label className="flex items-center gap-2 cursor-pointer select-none">
        <Switch
          checked={on}
          onChange={(event) => {
            const next = event.currentTarget.checked;
            const saved = saveNewWorkshop(next);
            setFailed(!saved);
            if (saved) setOn(next);
          }}
          data-new-workshop-switch=""
        />
        <span className="text-sm text-zinc-800 dark:text-zinc-200">
          {t('settings:experimental.newWorkshop.label')}
        </span>
      </label>
      <p className="text-xs text-zinc-500 dark:text-zinc-500 mt-2 leading-relaxed" aria-live="polite">
        {on ? t('settings:experimental.newWorkshop.on') : t('settings:experimental.newWorkshop.off')}
      </p>
      <p className="text-xs text-zinc-500 dark:text-zinc-500 mt-2 leading-relaxed">
        {t('settings:experimental.interfaceMode.device')}
      </p>
      {failed && <p role="alert" className="text-xs text-red-600 dark:text-red-400 mt-2">
        {t('settings:experimental.interfaceMode.saveFailed')}
      </p>}
    </div>
  );
}
