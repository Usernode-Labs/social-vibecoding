/**
 * EDITING A MESSAGE IN PLACE, ONE BOX FOR EVERY CHAT (Dec 2026).
 *
 * Your own message, edited where it stands: its words in a box that grows with
 * them, Save and Cancel under it. There were two: Messages' own (a
 * conversation, its reply threads), drawn by its row, and the group chat's (a
 * project's channel, a topic, a request's or a change's page), which the
 * legacy module built by hand and INSERTED into a row React draws
 * (`GroupChat._startEdit`, public/js/group-chat.js), hiding the row's body
 * with an inline style beside it. They behaved differently in small ways:
 * one closed without sending when nothing had changed and one sent anyway;
 * one put the caret at the end of the words and one at the start.
 *
 * This is the one box, with one behaviour:
 *   - it opens on the message's words, focused, the caret at their end;
 *   - it grows with them (lib/use-auto-grow.ts), up to its stylesheet's
 *     ceiling or `maxHeight`;
 *   - Escape cancels; Enter saves by the message boxes' own rule
 *     (lib/enter-sends.ts);
 *   - an empty box, or one whose words did not change, closes without
 *     sending: editing is not a way to delete, and an unchanged edit would
 *     only mark the message "edited";
 *   - what went wrong is said where each chat says it: the group chat's in
 *     the box (`notice`), Messages' on the row's own line.
 *
 * Each chat keeps its own look (`look`), so nothing on screen moves: Messages'
 * `.messages-edit`, the group chat's `.gc-edit` (whose class the module's
 * tap-to-quote also reads, to leave a tap inside the box alone).
 */

import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

import { useMessages } from '../../lib/i18n/react';
import { enterSends } from '../../lib/enter-sends';
import { fitToContent } from '../../lib/use-auto-grow';

/** The most a message holds (the message boxes' own limit). */
export const EDIT_MAX_CHARS = 8000;

export function MessageEditBox({ initial, look, busy = false, notice = null, maxHeight, onSave, onCancel }: {
  /** The message's words as they stand. */
  initial: string;
  /** Which chat's box: Messages' (`messages`) or the group chat's (`chat`). */
  look: 'messages' | 'chat';
  /** A save is on its way: Save waits. */
  busy?: boolean;
  /** What went wrong, said in the box (the group chat's look). */
  notice?: string | null;
  /** A ceiling for a box with no stylesheet ceiling of its own, in px. */
  maxHeight?: number;
  /** The new words: only ever non-empty and changed. */
  onSave: (content: string) => void;
  onCancel: () => void;
}): ReactNode {
  const t = useMessages('messages');
  const [value, setValue] = useState(initial);
  const box = useRef<HTMLTextAreaElement>(null);
  // Grows with the words (lib/use-auto-grow.ts), up to the stylesheet's
  // ceiling or `maxHeight`.
  useLayoutEffect(() => {
    if (box.current) fitToContent(box.current, value, maxHeight ? { max: maxHeight } : undefined);
  }, [value, maxHeight]);
  // Opens focused, the caret after the last word.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.focus();
    try { el.setSelectionRange(el.value.length, el.value.length); } catch { /* an old engine: the caret stays */ }
  }, []);
  const save = () => {
    const content = value.trim();
    if (!content || content === initial.trim()) { onCancel(); return; }
    onSave(content);
  };
  const field = (
    <textarea
      ref={box}
      dir="auto"
      aria-label={t('messages:row.editLabel')}
      className={look === 'chat' ? 'gc-edit-textarea gc-composer-input' : undefined}
      value={value}
      onChange={(event) => setValue(event.target.value.slice(0, EDIT_MAX_CHARS))}
      rows={look === 'chat' ? 1 : 2}
      maxLength={EDIT_MAX_CHARS}
      onKeyDown={(event) => {
        if (event.key === 'Escape') { event.preventDefault(); onCancel(); return; }
        if (enterSends(event.nativeEvent)) { event.preventDefault(); save(); }
      }}
    />
  );
  if (look === 'chat') {
    return (
      <div className="gc-edit">
        {field}
        <div className="gc-edit-actions">
          <button type="button" className="gc-edit-save" disabled={busy} onClick={save}>{t('core:common.save')}</button>
          <button type="button" className="gc-edit-cancel" onClick={onCancel}>{t('core:common.cancel')}</button>
          <span className="gc-edit-notice" hidden={!notice}>{notice || ''}</span>
        </div>
      </div>
    );
  }
  return (
    <div className="messages-edit">
      {field}
      <div>
        <button type="button" disabled={busy} onClick={save}>{t('core:common.save')}</button>
        <button type="button" onClick={onCancel}>{t('core:common.cancel')}</button>
      </div>
    </div>
  );
}
