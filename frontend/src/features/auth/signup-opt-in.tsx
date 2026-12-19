/**
 * The sign-up form's opt-in boxes (#6044): "Send me Homeroom news by email"
 * and "Text me Homeroom news". Asked only where an account is being created
 * (the sign-in sheet's account, username and name steps, the
 * full-page Welcome, the sign-in screen's set-password step), never when an
 * existing account signs in. Both start unticked: consent is something a
 * person gives, so a box that arrives ticked would not be one.
 *
 * Not a condition of anything: the account is made either way, and the
 * server saves a box only when it is ticked
 * (src/services/contact-preferences.js recordSignupChoices). Settings ›
 * Privacy › Email & texts changes either answer later.
 *
 * Each box's words go with a wording version on the server
 * (contact-preferences.js WORDING), recorded with the answer as proof of
 * what the person agreed to: change the words and that version together.
 *
 * The box sits in its own "Keep in touch" card (#6050), the same surface as
 * the form's other cards, so the choice is easy to see.
 *
 * On the Join sheet's last step ("What should people call you?",
 * ./sign-in-sheet.tsx `name`) the same choice is a SWITCH
 * (`SignupOptInSwitch`): the same sentence as its label, in the card's
 * heading weight, the same note under it, and the platform's switch at the
 * end of the row, off until the person turns it on. The sentence is the one
 * the wording version records, so the two controls ask the same thing.
 */

import { Switch } from '@/components/ui/switch';

import { useMessages } from '../../lib/i18n/react';

export type SignupOptInKind = 'email' | 'sms';

const BOX = 'mt-0.5 h-4 w-4 shrink-0 rounded border-zinc-300 accent-violet-600 dark:border-zinc-600';
// The shell's card: the same literal as the sign-in sheet's username preview.
const CARD = 'rounded-2xl bg-white px-4 py-3 shadow-[inset_0_0_0_1px_var(--app-sheet-line)] dark:bg-zinc-900';

export function SignupOptIn({
  id,
  kind,
  checked,
  onChange,
}: {
  id: string;
  kind: SignupOptInKind;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  const t = useMessages('auth');
  const label = kind === 'email' ? t('auth:signupOptIn.email') : t('auth:signupOptIn.sms');
  const note = kind === 'email' ? t('auth:signupOptIn.emailNote') : t('auth:signupOptIn.smsNote');
  return (
    <div
      data-signup-opt-in={kind}
      role="group"
      aria-labelledby={`${id}-title`}
      className={CARD}
    >
      <p id={`${id}-title`} className="text-[15px] font-[650] text-zinc-900 dark:text-zinc-100">{t('auth:signupOptIn.title')}</p>
      <div className="mt-2 flex items-start gap-2.5">
        <input
          id={id}
          type="checkbox"
          className={BOX}
          checked={checked}
          onChange={(e) => onChange(e.currentTarget.checked)}
          aria-describedby={`${id}-note`}
        />
        <label htmlFor={id} className="min-w-0 text-[14px] leading-snug text-zinc-700 dark:text-zinc-300">
          {label}
          <span id={`${id}-note`} className="mt-0.5 block text-[12px] text-zinc-500 dark:text-zinc-400">{note}</span>
        </label>
      </div>
    </div>
  );
}

/**
 * The choice as a switch, for the Join sheet's name step: the sentence and
 * its note at the start of the row, the switch at its end. `id` is the
 * switch's, which the sentence labels and the note describes.
 */
export function SignupOptInSwitch({
  id,
  kind,
  checked,
  onChange,
}: {
  id: string;
  kind: SignupOptInKind;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  const t = useMessages('auth');
  const label = kind === 'email' ? t('auth:signupOptIn.email') : t('auth:signupOptIn.sms');
  const note = kind === 'email' ? t('auth:signupOptIn.emailNote') : t('auth:signupOptIn.smsNote');
  return (
    <div data-signup-opt-in={kind} className={`${CARD} flex items-start gap-3`}>
      <label htmlFor={id} className="min-w-0 flex-1 cursor-pointer">
        <span className="block text-[15px] font-[650] leading-snug text-zinc-900 dark:text-zinc-100">{label}</span>
        <span id={`${id}-note`} className="mt-0.5 block text-[13px] leading-snug text-zinc-500 dark:text-zinc-400">{note}</span>
      </label>
      <Switch
        id={id}
        checked={checked}
        onChange={(e) => onChange(e.currentTarget.checked)}
        aria-describedby={`${id}-note`}
      />
    </div>
  );
}
