import { useCallback, useEffect, useRef, useState } from 'react';
import { Switch } from '@/components/ui/switch';
import { useMessages } from '../../lib/i18n/react';
import { useWindowEvent } from '../../lib/legacy-dom';

/**
 * Settings › Experimental: "Short, simple answers from Homeroom bot"
 * (10 Dec 2026). On by default for everyone; on, Homeroom bot answers this
 * account in one short line and the next step; off, its longer answers
 * (src/services/homeroom-bot-style.js).
 *
 * Shown to every account. GET /api/me/bot-style answers this account's
 * stored style, and this control draws nothing until then. It is kept on the
 * ACCOUNT, not the device, because the bot's words are written on the server.
 *
 * Stateful and owned entirely by React; settings.js never binds inside it.
 * The initial render is empty (the prerender cannot know the account), and
 * the read happens in an effect: on mount and whenever Experimental opens.
 */

type Style = 'detailed' | 'simple';

const ENDPOINT = '/api/me/bot-style';

function parse(value: unknown): Style | null {
  if (!value || typeof value !== 'object') return null;
  const style = (value as Record<string, unknown>).style;
  return style === 'simple' || style === 'detailed' ? style : null;
}

export function BotStyleControl() {
  const t = useMessages('settings');
  const [style, setStyle] = useState<Style | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  // A read that started before a save must not paint over the save.
  const generation = useRef(0);

  const load = useCallback(async () => {
    const seq = ++generation.current;
    try {
      const res = await fetch(ENDPOINT, { credentials: 'same-origin', cache: 'no-store' });
      if (!res.ok) {
        if (seq === generation.current) setStyle(null);
        return;
      }
      const next = parse(await res.json());
      if (seq === generation.current) setStyle(next);
    } catch {
      // Not shown when it cannot be read: there is nothing to switch.
    }
  }, []);

  useEffect(() => { void load(); }, [load]);
  useWindowEvent('usernode:settings-section', (event) => {
    if ((event as CustomEvent<{ section?: string }>).detail?.section === 'experimental') void load();
  });

  if (!style) return null;

  const save = async (next: Style) => {
    if (saving) return;
    const previous = style;
    const seq = ++generation.current;
    setStyle(next);
    setSaving(true);
    setFailed(false);
    try {
      const res = await fetch(ENDPOINT, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ style: next }),
      });
      if (!res.ok) throw new Error(String(res.status));
      const saved = parse(await res.json());
      if (seq === generation.current && saved) setStyle(saved);
    } catch {
      if (seq === generation.current) {
        setStyle(previous);
        setFailed(true);
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div data-bot-style={style} className="ui-card ui-swrow mt-3">
      <label className="flex items-center gap-2 cursor-pointer select-none">
        <Switch
          checked={style === 'simple'}
          disabled={saving}
          onChange={(event) => { void save(event.currentTarget.checked ? 'simple' : 'detailed'); }}
        />
        <span className="text-sm text-zinc-800 dark:text-zinc-200">
          {t('settings:experimental.botStyle.label')}
        </span>
      </label>
      <p className="text-xs text-zinc-500 dark:text-zinc-500 mt-2 leading-relaxed" aria-live="polite">
        {style === 'simple'
          ? t('settings:experimental.botStyle.simple')
          : t('settings:experimental.botStyle.detailed')}
      </p>
      <p className="text-xs text-zinc-500 dark:text-zinc-500 mt-2 leading-relaxed">
        {t('settings:experimental.botStyle.account')}
      </p>
      {failed && <p role="alert" className="text-xs text-red-600 dark:text-red-400 mt-2">
        {t('settings:experimental.botStyle.saveFailed')}
      </p>}
    </div>
  );
}
