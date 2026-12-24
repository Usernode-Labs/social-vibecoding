/**
 * Sign-in as a sheet: the email code, asked for over the screen that led
 * to it rather than on a screen of its own, so what you are joining stays in
 * view behind it. "Made for you" opens it from its Join button
 * (./invite-card.tsx), titled for the project.
 *
 * It is the one sign-in: the full-page sign-in and register screens are
 * gone, and their addresses (#login, #login/forgot, #signup[/<address>],
 * #reset-password/<token>, #register[/<code>]) open this sheet over the
 * landing at their own step (`route`, ./sign-in-routes.ts). The email code
 * runs against these routes:
 *
 *   email    POST /api/auth/otp/request sends a six-digit code.
 *   code     POST /api/auth/otp/verify. An account that has a password, or
 *            has chosen its username, is signed straight in; a new one (or
 *            one that never chose a username) moves on to
 *            The code is six boxes over one real one-time-code field (#5253),
 *            so the keyboard's suggestion from the mail and a paste fill all
 *            six, and the sixth digit sends it as Sign in would. "We sent a
 *            6-digit code to <address>." says where it went (the back disc
 *            fixes a typo in it), and a button opens the address's own mail
 *            (Gmail, Outlook, …) when it is one of theirs.
 *   account  POST /api/auth/otp/set-password: the username when the account
 *            has none, which mints the session. No password (#4891): the
 *            account signs in with an emailed code, and adds a password in
 *            Settings if it wants one. The handle field (#5255) wears an @,
 *            says live whether the name is free (GET
 *            /api/auth/username-available, `checkUsername`) beside its
 *            rules, shows how others will see it, and its button says
 *            "Create my account", with the code note under it.
 *
 * The first screen (`choose`) has nothing to type: four matching buttons,
 * Continue with Apple and Continue with Google when an admin has set them up
 * (`providers`, from the waitlist options), Continue with email or username,
 * and Continue with phone when the server offers phone sign-in, then the
 * terms line (Apple, Google and the phone make an account in one go). It
 * replaced an Email code | Password switch over the providers, an "or", the
 * email field and a "Use a phone number instead" link (Evan, Dec 2026: "sign
 * in shouldn't have tabs, plus buttons, plus a phone number link"). With
 * neither a provider nor the phone there is one way, and the sheet opens on
 * it, the email step. One "Continue to Homeroom" sheet is still for new and
 * returning people alike (#5257). Every step after the first has a back
 * disc beside its title (`backStep`): the email step goes back to the first
 * screen, and the code and password steps to the email step.
 *
 *   email    "Email or username", Send me a code, and "Use a password
 *            instead". An address gets its code; a username goes straight
 *            to the password step with what was typed carried over, since a
 *            code only ever goes to an address somebody typed (see
 *            "Codes go to typed addresses" below).
 *   code     "We sent a 6-digit code to <address>.", the boxes, Sign in, and
 *            "Send it again" beside "Use a password instead".
 *   password "Email or username" and the password, Sign in, and "Use a code
 *            instead" beside "Forgot password?".
 *
 * The way in that last worked on this device is remembered
 * (`writeSignInMethod`, localStorage), and the sheet opens on its step next
 * time: the email step for a code, the password step for a password, the
 * phone step for a phone. Apple and Google remember nothing: their way back
 * is the first screen. Only the sheets that sign somebody in read it: an
 * invite's Join, which makes an account, opens on its first screen.
 *
 * ── Codes go to typed addresses ────────────────────────────────────────
 *
 * The email step takes a username too, but sends no code for one. POST
 * /api/auth/otp/request answers the same for every well-formed address,
 * because it mails the address that was typed whether or not an account
 * has it; that is why it tells nobody which addresses have accounts. A
 * code for a username would have to look the account up first, so a code
 * would exist only for usernames that are real: the verify's timing (a hash
 * compared, or none) and the mail that never comes to an account with no
 * address would say which handles exist, the private ones a group's invite
 * makes included, and anybody who can read a public handle could make the
 * platform mail that person. So a username goes to the password step, with
 * a line saying why (Dec 2026).
 *
 * Either provider leaves the page for the provider (GET /api/auth/oauth/:provider/start) and comes
 * back to it signed in, or (`resume`) to this sheet: at
 *
 *   username POST /api/auth/oauth/finish, when the provider's sign-in made
 *            an account that has no username yet, which mints the session;
 *   or the first step again, with what went wrong.
 *
 * Inside the Homeroom app the providers' pages refuse its web view, so
 * (`native`) the buttons ask the app for its own sheet instead and never
 * leave the page (signInNatively): the same outcomes, answered in place.
 *
 * An invite's Join opens on the first screen like every other sheet, on
 * every device (Dec 2026): Apple, Google, the email
 * and the phone are four buttons, and "Already on Homeroom? Sign in" under
 * them is the way in for an account made before (`inviteWays`,
 * `inviteWayTarget`). It used to open on the phone step on a touch screen,
 * which asked a name, a number and "Text me Homeroom news" at once, with the
 * other ways under an "or". Now each step asks one thing, and what people
 * are called comes last, whichever way they came in.
 *
 * The phone's steps, against routes/phone-auth.js:
 *
 *   phone       A phone number, and nothing else. POST
 *               /api/auth/phone/request texts a code, after an invisible
 *               reCAPTCHA (./recaptcha.ts) Firebase asks of a web caller.
 *   phone-code  POST /api/auth/phone/verify with the code. A number already
 *               on an account signs it straight in. A new one goes on to its
 *               last step: `name` below when the server says a name will do
 *               (`askName`), else
 *   username    POST /api/auth/phone/finish, the provider's step with the
 *               phone's own route, which mints the session.
 *
 * The last step of a private community's invite (`askName`), for an account
 * the Join just made, by a phone, an emailed code, Apple or Google:
 *
 *   name        "What should people call you?": a name, and Homeroom news
 *               as a switch that starts off (./signup-opt-in.tsx), by text
 *               for a phone and by email for the rest. One button finishes,
 *               with POST /api/auth/phone/finish, /api/auth/otp/set-password
 *               or /api/auth/oauth/finish and `name` in place of a username:
 *               the server picks a PROVISIONAL handle from the name that
 *               only the inviting group sees (services/usernames.js
 *               finishInvitedWithName), and the first public place asks for
 *               a username (username-first-run.js askForPublic). After Apple
 *               or Google the field starts from the name the provider gave,
 *               when the server has one (GET /api/auth/oauth/pending, or the
 *               app's own answer). The server takes a name only from an
 *               account an invite to a private community brought, and says
 *               so in the answer that leads here (`askName`); told no, or
 *               refused, the sheet asks for a username instead. An account
 *               that existed is signed straight in and never sees this.
 *
 * A public community's invite passes `askName` false: its last step is the
 * username (`username`, or the email code's `account`), as it was.
 *
 * Signing in from an invite, the email ways offer "New to Homeroom? Sign
 * up", back to the first screen. A phone step has the back disc to the first
 * screen, and its code step one back to the number.
 *
 * The password is a step of its own:
 *
 *   password POST /api/auth/login with a username or an email
 *            (passwordSignIn in ./shared.ts). Inside the Homeroom app, a
 *            wallet linked to a genesis account adds "Sign in with Wallet"
 *            above the fields (POST /api/auth/wallet-verify, issue #282).
 *            After a reset link was redeemed it says the password changed.
 *   forgot   "Forgot password?", inside the sheet (#5258), and #login/forgot:
 *            POST /api/auth/password-reset/request emails a link for choosing
 *            a new password. One "‹ Sign in" above its title goes back
 *            (#5259); "Sign in with a code instead" beside the button skips
 *            the password altogether; and the note about mail that never
 *            comes shows once a link went. A wallet linked in the app can
 *            choose the new password with a signature instead
 *            (POST /api/auth/wallet-reset-verify).
 *   reset    #reset-password/<token>, where the emailed link lands: the new
 *            password twice, POST /api/auth/password-reset/confirm, then the
 *            password step, the spent link gone from the address.
 *   register #register[/<code>]: an activation code, a username and a
 *            password, POST /api/auth/register, which mints the session.
 *
 * Offline, every step says so at the top (#1021): signing in is a round
 * trip, and a bare "Network error" read like a wrong password.
 *
 * Where the sheet may be for an account somebody has (`firstStepLine`
 * 'password'), the email step takes a username too and offers "Use a
 * password instead"; an invite's Join, which makes an account, asks for an
 * email alone. The password and reset steps say nothing of the terms:
 * neither can make an account, and the account agreed to them when it was
 * made. Nor does the email step there, since sending a code makes nothing
 * (#5257): the code step, whose right code can, says it. Every step that
 * can make one still says it.
 *
 * A waitlist "you're in" link opens the sheet already at work
 * (`releaseToken`): the address its token names filled in and the code
 * sent, with a once-per-tab record of the send (./sign-in-routes.ts), as
 * #signup/<address> does for the address it names. With such a link the account
 * step is not the sheet's: it hands the account to the story (`onAccount`),
 * which shows the full-page Welcome (./welcome-page.tsx).
 *
 * Every success ends in finishLogin(), so where the person lands is the
 * shell's decision (AuthScreens.finishLogin, then the invite link's path).
 * `followInvite` tells the verify route that this sign-in is the Join the
 * person just pressed on an invite's page: an account that already existed
 * follows the link too (routes/auth.js), rather than being asked again.
 *
 * ── The way out to "What do you want to make?" ─────────────────────────
 *
 * When a sign-in leads to the account's first session, the story's
 * `beforeFinish` answers true and the sheet hands off to that screen
 * (`handOff`). It stays up first, its button busy with a spinner, until the
 * make screen is ready to draw: the session confirmed and the page staying
 * on its build (AuthScreens.finishLogin's `beforeShell`). Only then does it
 * slide away while the wallpaper the make screen stands on comes up behind
 * it, and the shell signs in, opening that screen in the same tick
 * (../first-session/index.tsx), so nothing of Home shows between the two.
 * It used to leave before the session read, and the wallpaper alone stood
 * there, a blank page, for as long as the read took (iPhone 17 simulator,
 * iOS 26.5 Safari, 12 Oct 2026, #4892). The invite's "You're in" holds its
 * frame the same way (App._followInvite, holdWelcome).
 * Transform and opacity only, with no delay, so a busy main thread cannot
 * hold the movement back on iOS; with reduced motion it is a cut.
 *
 * Rendered in place inside the landing's React-owned tree (no portal, for
 * the reasons ui/dialog.tsx gives), closed by default, and only ever opened
 * once the screen is up (a tap, a provider's way back, a release link),
 * never in the first render, so the prerendered document is unchanged.
 *
 * ── With the keyboard up ───────────────────────────────────────────────
 *
 * iPhone 17 simulator, iOS 26 Safari, 5 Oct 2026, the password step: the
 * Sign in button sat behind the keyboard and the password field half under
 * the keyboard's floating bar (Return still signed in). The sheet sat on the
 * page's foot with the keys over it, and iOS panned the page to the tapped
 * field alone. The panel is a `.platform-kb-sheet` now: while the keyboard
 * is open its foot is on the top of what covers the page and its height is
 * capped to what is visible (lib/keyboard-open.ts, app.css), and it scrolls
 * inside. Taps on its fields focus without the pan, and the focused field is
 * revealed in the panel with the step's button under it when the two fit
 * (lib/keyboard-surface.ts). Every focus here is `preventScroll`, so that
 * reveal is the only movement. Every step is the same: email, code, account,
 * username, password, phone and its code. Return walks a step's fields, as
 * on the make screen (#3904): from any but the last it goes to the next
 * empty one, and only the
 * last field's Return (the keyboard says "go") submits (`returnTarget`). The
 * Homeroom app is losing the keyboard's ‹ › bar (flutter-mobile-app #603),
 * and nothing here leans on that bar: what covers the page is measured from
 * the visual viewport, whatever iOS draws above the keys.
 *
 * ── Opening it in the app, and what it is made of ──────────────────────
 *
 * Homeroom iOS app, 5 Oct 2026, Get started (and Sign in) recorded at 20
 * fps: the sheet put the caret in Email as it started sliding up, and the
 * app's web view raises its keyboard for a field focused from code, so the
 * keys came up WHILE the sheet rose. For a moment the sheet was behind the
 * rising keys, iOS scrolled the story up behind it to reveal the field, and
 * the sheet then jumped up onto the keys: three movements fighting for half a
 * second. On a touch screen the sheet now opens without a caret and the tap
 * on the field raises the keys, after the sheet has arrived; the sheet then
 * rides up with them as one eased, transform-only movement
 * (lib/keyboard-surface.ts `ride`), and back down with them. It moves a
 * caret to the next step's field by itself only while the keys are already
 * up (they stay up across the hop), or on a desktop, where no keyboard
 * rises (`mayFocusByCode`). Behind it nothing moves: the dim takes no pan
 * (`touch-action: none`, as the kit's own backdrop) and the panel does not
 * pass its scroll on to the page (`overscroll-contain`).
 *
 * The panel was a flat system grey (`bg-zinc-100`, a utility of its own, not
 * a token the signed-out page lacked). It is the platform's sheet now: the
 * plane colour (`--dc-sheet-solid`, the GroupedList's PLANE_FILL), the 20px
 * radius, the `--app-sheet-line` hairline, and the 36px handle in `--border`
 * that the workshop's sheets carry. The fields sit on it as white cards with
 * the same hairline, as on the make screen.
 */

import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from 'react';
import { reducedMotion } from '../../lib/reduced-motion';

import { alertVariants } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { PersonAvatar } from '@/components/ui/feed';
import { PLANE_FILL } from '@/components/ui/grouped-list';
import { AppleIcon, ChevronLeftIcon, DevicePhoneIcon, EnvelopeIcon, GoogleIcon, KeyIcon, SpinnerArcIcon, XIcon } from '@/components/ui/icons';
import { PasswordInput } from '@/components/ui/password-input';

import { KB_OPEN_CLASS } from '../../lib/keyboard-open';
import { useKeyboardSurface } from '../../lib/keyboard-surface';
import { useIsomorphicLayoutEffect } from '../../lib/legacy-dom';
import { RichMessage, useMessages } from '../../lib/i18n/react';
import { t as translate, errorText } from '../../lib/i18n/runtime';
import { CodeBoxes, CODE_LENGTH, codeDigits } from './code-boxes';
import {
  confirmPasswordReset,
  inviteEmailFromToken,
  probeWallet,
  readAutoSend,
  registerWithCode,
  RESET_TOKEN_RE,
  type RegisterField,
  type SheetOpening,
  walletReset,
  walletSignIn,
  type WalletProbe,
  writeAutoSend,
} from './sign-in-routes';
import { NativeLoginDetailsLink } from './native-login-details';
import { PhoneInput, readPhone } from './phone-input';
import { phoneRecaptchaInUse, postPhoneCodeRequest, RECAPTCHA_LINE } from './recaptcha';
import { SessionConfirmationNotice, useSessionConfirmation } from './session-confirmation';
import { SignupOptIn, SignupOptInSwitch } from './signup-opt-in';
import {
  blockedOffline,
  fetchSessionMint,
  HANDLE_FIELD,
  legacy,
  type NativeLoginFailureDetails,
  offlineSignInText,
  passwordSignIn,
  sessionMintFailureMessage,
} from './shared';
import { RecaptchaLine, TermsNotice } from './waitlist-shared';

type Step = 'choose' | 'email' | 'code' | 'two-factor' | 'account' | 'username' | 'name' | 'password' | 'forgot' | 'phone' | 'phone-code' | 'link' | 'reset' | 'register';

export type SignInProvider = 'apple' | 'google';

/** What the provider's way back left for the sheet (routes/sign-in-providers.js). */
export type SignInResume = 'username' | `error-${string}`;

// What went wrong at the provider, in words. The codes are the server's.
// Message ids, read when the error is shown.
const RESUME_ERRORS: Record<string, string> = {
  cancelled: 'auth:signInSheet.resume.cancelled',
  expired: 'auth:signInSheet.resume.expired',
  no_verified_email: 'auth:signInSheet.resume.noVerifiedEmail',
  password_required: 'auth:signInSheet.resume.passwordRequired',
  linked_elsewhere: 'auth:signInSheet.resume.linkedElsewhere',
  logout_required: 'auth:signInSheet.resume.logoutRequired',
};
const RESUME_FALLBACK = 'auth:signInSheet.resume.fallback';

export function resumeError(resume: SignInResume | null | undefined): string | null {
  if (!resume || !resume.startsWith('error-')) return null;
  return translate(RESUME_ERRORS[resume.slice('error-'.length)] || RESUME_FALLBACK);
}

/** Where the provider's sign-in starts: carries what the sheet knows across the trip. */
export function providerStartUrl(provider: SignInProvider, { from, followInvite, returnTo }: {
  from: 'invite' | 'story' | 'signin';
  followInvite: boolean;
  returnTo: string;
}): string {
  const params = new URLSearchParams({ from, return: returnTo });
  if (followInvite) params.set('follow', '1');
  return `/api/auth/oauth/${provider}/start?${params.toString()}`;
}

/**
 * What a new account's last step asks (GET /api/auth/oauth/pending, and the
 * app's own answer): `askName` when the server will take a name in place of
 * a username, and the name the provider gave, '' for none.
 */
export type LastStep = { askName: boolean; suggestedName: string };

function lastStepFrom(data: { askName?: unknown; suggestedName?: unknown }): LastStep {
  return {
    askName: data.askName === true,
    suggestedName: typeof data.suggestedName === 'string' ? data.suggestedName : '',
  };
}

/**
 * Back from Apple or Google with an account that has a last step: what it
 * asks, read by the continuation the callback left. Null when it cannot be
 * read (offline, or the continuation is gone); the sheet then asks for a
 * username, whose own answer says what is wrong.
 */
export async function pendingLastStep(): Promise<(LastStep & { provider: SignInProvider | null }) | null> {
  try {
    const res = await fetch('/api/auth/oauth/pending', { credentials: 'same-origin' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok !== true) return null;
    return { ...lastStepFrom(data), provider: data.provider === 'apple' || data.provider === 'google' ? data.provider : null };
  } catch {
    return null;
  }
}

/** What a sign-in from the app's own sheet came to. `error: null` is a sheet the person closed. */
export type NativeSignInOutcome =
  | { next: 'signed-in'; created: boolean }
  | ({ next: 'username' } & LastStep)
  | { error: string | null };

function nativeError(code: unknown): string {
  return resumeError(`error-${typeof code === 'string' && code ? code : 'failed'}`) || translate(RESUME_FALLBACK);
}

/**
 * #5960: the app's own sheet failed, and the person sees only the generic
 * line. What the app said (an app build ends its bridge error with the
 * provider SDK's own code) goes to the platform's log instead, with the
 * start's state, which the report spends. Fire and forget: the sheet's
 * answer never waits on it.
 */
function reportNativeFailure(provider: SignInProvider, state: string, reason: unknown): void {
  try {
    void fetch(`/api/auth/oauth/${provider}/native/failed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      keepalive: true,
      body: JSON.stringify({ state, reason: typeof reason === 'string' ? reason.slice(0, 300) : null }),
    }).catch(() => {});
  } catch { /* a report is a convenience */ }
}

/**
 * Inside the Homeroom app: a state and a nonce from the server, the app's
 * own sheet with that nonce (the bridge's signInWithProvider), and the ID
 * token it returns back to the server (routes/sign-in-providers.js).
 */
export async function signInNatively(provider: SignInProvider, { from, followInvite }: {
  from: 'invite' | 'story' | 'signin';
  followInvite: boolean;
}): Promise<NativeSignInOutcome> {
  const bridge = legacy().usernode;
  if (!bridge || typeof bridge.signInWithProvider !== 'function') return { error: translate(RESUME_FALLBACK) };
  const started = await fetch(`/api/auth/oauth/${provider}/native/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify({ from, follow: followInvite }),
  });
  const start = await started.json().catch(() => ({}));
  if (!started.ok || typeof start.state !== 'string' || typeof start.nonce !== 'string') {
    return { error: nativeError(start.code) };
  }
  let idToken: unknown = null;
  try {
    const answer = await bridge.signInWithProvider({ provider, nonce: start.nonce });
    idToken = answer?.idToken;
  } catch (err) {
    if ((err as { usernodeCode?: unknown } | null)?.usernodeCode === 'cancelled') return { error: null };
    reportNativeFailure(provider, start.state, (err as { message?: unknown } | null)?.message);
    return { error: translate(RESUME_FALLBACK) };
  }
  if (typeof idToken !== 'string' || !idToken) {
    reportNativeFailure(provider, start.state, 'The app answered without an ID token.');
    return { error: translate(RESUME_FALLBACK) };
  }
  const res = await fetchSessionMint(`/api/auth/oauth/${provider}/native`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify({ state: start.state, idToken }),
  });
  const data = await res.json().catch(() => ({}));
  if (res.ok && data.next === 'signed-in') return { next: 'signed-in', created: data.created === true };
  if (res.ok && data.next === 'username') return { next: 'username', ...lastStepFrom(data) };
  return { error: nativeError(data.code) };
}

const PROVIDER_LABEL: Record<SignInProvider, string> = { apple: 'Apple', google: 'Google' };
// Apple's button is solid black (white on dark), Google's is white with a
// hairline, as their sign-in guidelines draw them; both the sheet's pill shape.
const PROVIDER_BUTTON: Record<SignInProvider, string> = {
  apple: 'flex h-[50px] w-full items-center justify-center gap-2 rounded-full bg-black text-[17px] font-[650] text-white dark:bg-white dark:text-black disabled:opacity-60',
  google: 'flex h-[50px] w-full items-center justify-center gap-2 rounded-full bg-white text-[17px] font-[650] text-zinc-900 shadow-[inset_0_0_0_1px_rgba(0,0,0,0.15)] dark:bg-zinc-800 dark:text-zinc-100 dark:shadow-[inset_0_0_0_1px_rgba(255,255,255,0.15)] disabled:opacity-60',
};
// The first screen's other two ways, Continue with email or username and
// Continue with phone, match the provider buttons over them: Google's white
// pill with its hairline, a glyph before the words. Four buttons that look
// alike, so none of them reads as the one to press (Dec 2026).
export const OTHER_WAY_BUTTON = PROVIDER_BUTTON.google;

/**
 * The address the code went to, inside "Sent to <address> · Change"
 * (#5678). It stays on one line on a phone: a long name part is shortened
 * with an ellipsis, and the provider's part is never cut, so the line still
 * says where it went. Hovering, or a long press, shows the whole address.
 */
export function SentAddress({ children, title }: { children?: ReactNode; title?: string }) {
  const text = Array.isArray(children) ? children.join('') : String(children ?? '');
  const at = text.lastIndexOf('@');
  return (
    <strong title={title} className="inline-flex min-w-0 overflow-hidden font-semibold text-zinc-900 dark:text-zinc-100">
      {at > 0 ? (
        <>
          <span className="truncate">{text.slice(0, at)}</span>
          <span className="shrink-0">{text.slice(at)}</span>
        </>
      ) : <span className="truncate">{text}</span>}
    </strong>
  );
}

// The server holds a second code back for this long (routes/auth.js); the
// resend counts it down rather than pretending to send.
const RESEND_COOLDOWN_MS = 60 * 1000;

// How long the sheet takes to leave for the make screen (`handOff`): the
// panel's and the cover's own 200ms, and a frame for the last of it to paint.
export const HAND_OFF_MS = 240;

// How long a close takes before the screen that opened the sheet drops it:
// the panel's slide down and the dim's fade (200ms), and a frame. Dropped at
// once, it was gone in a frame while it had slid up (iOS app, 5 Oct 2026).
export const CLOSE_MS = 240;

/**
 * The spinner on Continue while it finishes a new account: the account is
 * saved, and a sheet bound for the make screen then waits there, up and
 * busy, until that screen is ready to draw (#4892). The label beside it
 * says "Finishing…". The full-page Welcome's Continue is the same
 * (./welcome-page.tsx).
 */
export function FinishingSpinner() {
  return <SpinnerArcIcon className="me-2 h-[18px] w-[18px] shrink-0 animate-spin" aria-hidden="true" />;
}

/**
 * Whether the sheet may put the caret in a step's field by itself. On a
 * touch screen a field focused from code raises the keyboard in the app's
 * web view, and doing that as the sheet opens (or as a step changes with
 * the keys down) brings the keys up under a moving sheet; there the tap on
 * the field does it, unless the keys are up already, when moving the caret
 * keeps them up. Anywhere else (a mouse and a hardware keyboard) the caret
 * is simply put where the typing goes.
 */
export function mayFocusByCode({ touch, keysUp }: { touch: boolean; keysUp: boolean }): boolean {
  return !touch || keysUp;
}

/**
 * `mayFocusByCode` for this device, now. The make screen asks it too
 * (../first-session/make.tsx, #4597): the sheet hands off with the keys
 * down, and a caret put in the description from code would raise them again
 * over a screen that is meant to open whole.
 */
export function mayFocusByCodeNow(): boolean {
  return mayFocusByCode({ touch: touchScreen(), keysUp: keyboardUp() });
}

/**
 * Where Return in field `at` of a step's fields goes (5 Oct 2026: the
 * Homeroom app is losing the keyboard's ‹ › bar, flutter-mobile-app #603,
 * so Return is the way from one field to the next). From any field but the
 * last, the next field after it that is still empty, or the last field when
 * none is; null from the last field, whose Return submits the step. Never a
 * submit from an earlier field: the account step used to submit from its
 * username and fail on the empty password, and the password step leaned on
 * the browser's own "fill out this field".
 */
export function returnTarget(values: readonly string[], at: number): number | null {
  if (at < 0 || at >= values.length - 1) return null;
  for (let i = at + 1; i < values.length; i += 1) if (!values[i]) return i;
  return values.length - 1;
}

/** The keydown that walks a step's fields on Return (Shift+Return and an IME's Return are left alone). */
export function returnWalks(fields: readonly RefObject<HTMLInputElement | null>[], at: number) {
  return (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
    const live = fields.map((f) => f.current).filter((el): el is HTMLInputElement => !!el);
    const here = live.indexOf(e.currentTarget);
    const target = returnTarget(live.map((el) => el.value), here < 0 ? at : here);
    if (target == null) return; // the last field: the form submits
    e.preventDefault();
    live[target].focus({ preventScroll: true });
  };
}

/** A screen worked by touch, whose keyboard comes up over the page (the Welcome page folds for it). */
export function touchScreen(): boolean {
  try {
    return typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
  } catch {
    return false;
  }
}

function keyboardUp(): boolean {
  const root = document.documentElement.classList;
  return root.contains(KB_OPEN_CLASS) || root.contains('un-kb');
}

/** The device's reduced motion, or Settings › Accessibility › Reduce motion (#6510). */
export function prefersReducedMotion(): boolean {
  return reducedMotion();
}

/** A name's length on the profile (routes/profile.js MAX_DISPLAY_NAME). */
export const PHONE_NAME_MAX = 40;

// The "+…" number as the server takes it, now kept with the shared field.
export { phoneE164 } from './phone-input';

/**
 * What sits under the email step's button (#4037, the owner's ruling of
 * 7 October). Where the sheet only makes an account (an invite's Join) it is
 * the terms line alone, since continuing is agreeing
 * (tests/terms-first-run.test.js), and the field asks for an email. Where it
 * may be for an account somebody has, it is "Use a password instead", the
 * field takes a username too, and no terms are under it, since sending a
 * code makes nothing (#5257; the code step says them): Sign in, the story's
 * Continue (#5251: one button for new and returning people, so the password
 * way in is here now that the story has no Sign in of its own), and an
 * invite's Join once "Already on Homeroom? Sign in" was pressed (`signIn`).
 */
export function firstStepLine(from: 'invite' | 'story' | 'signin', signIn = false): 'terms' | 'password' {
  return from === 'invite' && !signIn ? 'terms' : 'password';
}

/** The steps a sheet can open on: the first screen, or the email when that is the only way. */
export type OpeningStep = 'choose' | 'email';

/**
 * Whether the sheet has a first screen of buttons (`choose`): when there is
 * more than one way in, Apple or Google set up or the phone offered beside
 * the email. With the email alone the sheet opens on the email step.
 */
export function hasChooseStep({ providers, phone }: { providers: number; phone: boolean }): boolean {
  return providers > 0 || phone;
}

/**
 * Where a step's back disc goes, or null for a step that has none. `root` is
 * the step the sheet opens on when it remembers nothing: the first screen,
 * or the email step when that is the only way. The email step goes back to
 * it; the code and password steps to the email step, where what was typed
 * can be fixed; the phone step goes back to the first screen, which led to
 * it, and its code step to the number, to fix it. The reset steps keep
 * their own "‹ Sign in"; the rest have no way back, the name step among
 * them: the account is made by then.
 */
export function backStep(step: string, root: OpeningStep): 'choose' | 'email' | 'phone' | null {
  if (step === 'email') return root === 'email' ? null : root;
  if (step === 'code' || step === 'password') return 'email';
  if (step === 'phone') return root;
  if (step === 'phone-code') return 'phone';
  return null;
}

/** The way in that last worked on this device: an emailed code, a password, or a phone's code. */
export type SignInMethod = 'code' | 'password' | 'phone';

const SIGN_IN_METHOD_KEY = 'usernode:sign-in-method';

/**
 * The way in remembered on this device, or null. localStorage, so it
 * outlives the tab and a sign-out; a per-device convenience, never a record
 * anything else reads. Private mode or a refusal reads as nothing.
 */
export function readSignInMethod(): SignInMethod | null {
  try {
    const value = localStorage.getItem(SIGN_IN_METHOD_KEY);
    return value === 'code' || value === 'password' || value === 'phone' ? value : null;
  } catch {
    return null;
  }
}

/** Remember the way in that just worked; null forgets it (Apple and Google, whose way back is the first screen). */
export function writeSignInMethod(method: SignInMethod | null): void {
  try {
    if (method) localStorage.setItem(SIGN_IN_METHOD_KEY, method);
    else localStorage.removeItem(SIGN_IN_METHOD_KEY);
  } catch { /* the sheet opens on its first screen next time */ }
}

/**
 * The step a remembered way opens on: the email step for a code (nothing
 * typed is remembered, only the way), the password step for a password, and
 * the phone step for a phone while the server still offers it. Null for
 * nothing remembered, and the sheet opens on its first screen.
 */
export function rememberedStep(method: SignInMethod | null, { phone }: { phone: boolean }): 'email' | 'password' | 'phone' | null {
  if (method === 'code') return 'email';
  if (method === 'password') return 'password';
  if (method === 'phone' && phone) return 'phone';
  return null;
}

/**
 * A link under an invite's Join steps, with phone sign-in offered:
 *   sign-in  "Already on Homeroom? Sign in", for an account made before;
 *   sign-up  "New to Homeroom? Sign up", back from signing in.
 * Every way of making an account is a button on the first screen.
 */
export type InviteWay = 'sign-in' | 'sign-up';

/**
 * The links under step `step` of an invite's Join, in order, with phone
 * sign-in offered. `signIn`: "Already on Homeroom? Sign in" was pressed.
 * The first screen and the email step offer that way in while making an
 * account, and the way back to making one while signing in. No other step
 * has any: the phone step is one tap back from the first screen.
 */
export function inviteWays(step: string, signIn: boolean): InviteWay[] {
  if (step !== 'choose' && step !== 'email') return [];
  return signIn ? ['sign-up'] : ['sign-in'];
}

/**
 * Where an invite way goes: the step, and whether the sheet is then signing
 * an account in. Signing in is the email step taking an email or a username,
 * with "Use a password instead" (`firstStepLine` 'password'), whose back disc
 * still leads to Apple and Google; signing up again is the step the sheet
 * opened on.
 */
export function inviteWayTarget(way: InviteWay, openedOn: OpeningStep): { step: OpeningStep; signIn: boolean } {
  if (way === 'sign-in') return { step: 'email', signIn: true };
  return { step: openedOn, signIn: false };
}

/**
 * Whether a step's foot says the terms: not the password or reset steps,
 * which make no account (#5258), and not the name step, whose account the
 * step before it made, under its own terms line.
 */
export function stepSaysTerms(step: string): boolean {
  return step !== 'password' && step !== 'forgot' && step !== 'reset' && step !== 'name';
}

/**
 * The reset link, emailed. The server answers the same whether or not the
 * address matched (anti-enumeration), and so does the sheet: 'sent', or what
 * went wrong in words.
 */
export async function requestPasswordReset(address: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const email = address.trim();
  if (!email || !email.includes('@')) return { ok: false, error: translate('auth:signInSheet.forgot.emailMissing') };
  try {
    const res = await fetch('/api/auth/password-reset/request', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      return { ok: false, error: errorText(data) || translate('auth:signInSheet.forgot.sendFailed') };
    }
    return { ok: true };
  } catch {
    return { ok: false, error: translate('auth:signInSheet.networkError') };
  }
}

// The code's length and its cleaning live with the boxes every code step
// draws (./code-boxes.tsx), and stay exported here for the callers and tests
// that have always read them off this module.
export { CODE_LENGTH, codeDigits };

/** A mail service whose own inbox a button can open, for the code step (#5253). */
export type MailApp = { name: string; url: string };

const MAIL_APPS: Array<{ name: string; domains: readonly string[]; url: (address: string) => string }> = [
  {
    name: 'Gmail',
    domains: ['gmail.com', 'googlemail.com'],
    // The account the code went to, and the last hour's mail in every folder, spam included.
    url: (address) => `https://mail.google.com/mail/?authuser=${encodeURIComponent(address)}#search/in%3Aanywhere+newer_than%3A1h`,
  },
  { name: 'Outlook', domains: ['outlook.com', 'hotmail.com', 'live.com', 'msn.com'], url: () => 'https://outlook.live.com/mail/' },
  { name: 'Yahoo Mail', domains: ['yahoo.com', 'ymail.com'], url: () => 'https://mail.yahoo.com/' },
  { name: 'iCloud Mail', domains: ['icloud.com', 'me.com', 'mac.com'], url: () => 'https://www.icloud.com/mail/' },
  { name: 'Proton Mail', domains: ['proton.me', 'protonmail.com', 'pm.me'], url: () => 'https://mail.proton.me/' },
];

/** The mail service an address belongs to, by its domain; null for any other (a work or school address). */
export function mailAppFor(address: string): MailApp | null {
  const at = address.lastIndexOf('@');
  if (at < 1) return null;
  const domain = address.slice(at + 1).trim().toLowerCase();
  const app = MAIL_APPS.find((a) => a.domains.includes(domain) || (a.name === 'Yahoo Mail' && domain.startsWith('yahoo.')));
  return app ? { name: app.name, url: app.url(address.trim()) } : null;
}

/** What the account step's live check says of a handle (#5255). */
export type UsernameCheck = { state: 'idle' } | { state: 'checking' } | { state: 'available' } | { state: 'taken'; error: string };

/**
 * Whether anybody holds `handle`, by the server's own rules and ledger
 * (GET /api/auth/username-available). 'idle' for an empty field and for a
 * check that could not be made (offline, throttled): the field then says
 * nothing, and Create my account still answers with the server's refusal.
 */
export async function checkUsername(handle: string, signal?: AbortSignal): Promise<UsernameCheck> {
  const value = handle.trim();
  if (!value) return { state: 'idle' };
  try {
    const res = await fetch(`/api/auth/username-available?username=${encodeURIComponent(value)}`, { credentials: 'same-origin', signal });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok !== true) return { state: 'idle' };
    return data.available === true ? { state: 'available' } : { state: 'taken', error: String(data.error || '') };
  } catch {
    return { state: 'idle' };
  }
}

// How long the field waits after the last keystroke before it asks.
export const USERNAME_CHECK_MS = 350;

/**
 * Whether the reCAPTCHA line belongs under the phone steps. It starts true,
 * so the first render and the prerender draw it as they always have, and
 * then says what the server says: with Brevo sending the texts it serves no
 * site key, no script is fetched and the line goes (#5840).
 */
export function useRecaptchaLine(active: boolean): boolean {
  const [inUse, setInUse] = useState(true);
  useEffect(() => {
    if (!active) return undefined;
    let live = true;
    void phoneRecaptchaInUse().then((yes) => { if (live) setInUse(yes); });
    return () => { live = false; };
  }, [active]);
  return inUse;
}

/** The line Google asks for where its reCAPTCHA badge is not shown (./recaptcha.ts). */
export function RecaptchaNotice() {
  const inUse = useRecaptchaLine(true);
  if (!inUse) return null;
  return <RecaptchaLine notice={RECAPTCHA_LINE} data={{ 'data-sign-in-sheet-recaptcha': '' }} />;
}

/** Where a waitlist "you're in" link's sheet starts. */
export type ReleaseArrival =
  | { address: string; send: true }
  | { address: string; send: false; cooldownUntil: number };

/**
 * The address a release link's token names (inviteEmailFromToken, GET
 * /api/public/waitlist/more/:token), and whether its code still has to go
 * (`addressArrival`). Null when the token names nothing; the email step then
 * stays empty.
 */
export async function releaseArrival(token: string, now = Date.now()): Promise<ReleaseArrival | null> {
  const address = await inviteEmailFromToken(token);
  if (!address) return null;
  return addressArrival(address, now);
}

/**
 * Whether the code for an address a link names still has to go. Once per
 * tab, on one record (./sign-in-routes.ts readAutoSend), so a reload, or the
 * link opened twice, sends one code: a code that already went to this
 * address starts at the code step with what is left of the wait. Used for a
 * release link's token and for #signup/<address>.
 */
export function addressArrival(address: string, now = Date.now()): ReleaseArrival {
  const prior = readAutoSend();
  if (prior && prior.email === address) {
    const until = prior.sentAt + RESEND_COOLDOWN_MS;
    return { address, send: false, cooldownUntil: until > now ? until : 0 };
  }
  // Written before the request, so a failed send is not retried on a loop.
  writeAutoSend(address);
  return { address, send: true };
}

/** A waitlist "you're in" link's one-time sign-in, spent (#4594). */
export type ReleaseSpend = {
  next: 'signed-in' | 'set-password'; email: string; needsUsername: boolean; suggestedUsername: string;
};

/** The account step's three facts: whose address, and its username to choose. */
export type AccountStep = { email: string; needsUsername: boolean; suggestedUsername: string };

/**
 * Spend the release mail's one-time sign-in link (src/services/release-links.js)
 * with a POST, never on the GET that opened the page, so a mail scanner's
 * prefetch cannot use it up. 'refused' when the server says the link is
 * expired, used or unknown; null on anything else (offline, a server
 * error). Either way the sheet falls back to the address and a code, and a
 * refused link says why.
 *
 * `newAccountOnly` is the story's spend as the page opens (./landing.tsx),
 * before any tap: the server then answers only `set-password`, and refuses
 * an account already set up (`account_set_up`, which comes back here as
 * null) without spending the link or making a session. The sheet, opened by
 * Get started, never sends it.
 */
export async function spendReleaseLink(key: string, { newAccountOnly = false }: { newAccountOnly?: boolean } = {}): Promise<ReleaseSpend | 'refused' | null> {
  try {
    const res = await fetchSessionMint('/api/auth/release-link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(newAccountOnly ? { token: key, newAccountOnly: true } : { token: key }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 422 && data.code === 'invalid_release_link') return 'refused';
    if (!res.ok || !data.ok || typeof data.email !== 'string') return null;
    if (data.next !== 'signed-in' && data.next !== 'set-password') return null;
    return {
      next: data.next,
      email: data.email,
      needsUsername: data.needsUsername === true,
      suggestedUsername: typeof data.suggestedUsername === 'string' ? data.suggestedUsername : '',
    };
  } catch {
    return null;
  }
}

/**
 * The account step's request (#4891): the username when the account has
 * none, and no password (the account signs in with an emailed code, and adds
 * a password in Settings if it wants one; set-password takes a request with
 * none as exactly that). It mints the session, on the person's Continue.
 * The sheet's account step and the full-page Welcome (./welcome-page.tsx)
 * both send it. May throw what fetchSessionMint throws.
 */
export async function saveAccount(
  handle: string | null,
  optIns: { marketingEmail?: boolean } = {},
): Promise<{ ok: true } | { ok: false; error: string; field: string | null }> {
  const res = await fetchSessionMint('/api/auth/otp/set-password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify({
      ...(handle ? { username: handle } : {}),
      // The sign-up form's "Homeroom news by email" box (#6044), only when ticked.
      ...(optIns.marketingEmail ? { marketingEmail: true } : {}),
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.user) {
    return {
      ok: false,
      error: errorText(data) || translate('auth:signInSheet.account.failed'),
      field: typeof data.field === 'string' ? data.field : null,
    };
  }
  return { ok: true };
}

/**
 * Whether that one-time sign-in is being spent right now, as `onSigningIn`
 * tells it: the open sheet on its `link` step, not on its way down, with
 * nothing gone wrong. It stays true while a spent link that signed straight
 * in finishes (the step is still `link`), and ends at every other outcome:
 * Welcome (the account step), the code a refused or failed spend falls back
 * to (the code or email step), an error that leaves the step where it was
 * (offline, a failed send), and a session the shell could not confirm. So
 * whatever covers the sheet for the moment is never over a step that asks
 * for something, or over the message that says what went wrong.
 */
export function linkSigningIn({ open, step, closing, error, failure }: {
  open: boolean; step: string; closing: boolean; error: string | null; failure: unknown;
}): boolean {
  return open && step === 'link' && !closing && !error && !failure;
}

/**
 * On a step's main button: the press keeps the caret where it is until its
 * click. iPhone Safari, 7 Oct 2026 (#4214): with the keyboard up, a tap on
 * "Text me a code" only closed the keyboard. The press blurred the field,
 * the sheet rode down with the keys before the click was dispatched, and the
 * click landed on nothing. A mousedown whose default is prevented moves no
 * focus, so the sheet stays put under the finger and the one tap submits;
 * the next step's field then takes the caret with the keys still up, or the
 * keys go down with the field when the step has none. Messages' and the
 * composers' Send do the same (lib/keyboard-open.ts).
 */
export const HOLD_FIELD_FOCUS = {
  onMouseDown: (event: { preventDefault(): void }) => { event.preventDefault(); },
} as const;

// White cards with the sheets' hairline, on the sheet's plane colour (the make screen's own field card).
const FIELD_GROUP = 'overflow-hidden rounded-2xl bg-white shadow-[inset_0_0_0_1px_var(--app-sheet-line)] dark:bg-zinc-900';
const FIELD = 'px-4 pt-3 pb-2 [&:not(:last-child)]:border-b [&:not(:last-child)]:border-zinc-200 dark:[&:not(:last-child)]:border-zinc-800';
const LABEL = 'block text-[13px] text-zinc-500 dark:text-zinc-400';
const INPUT = 'min-h-11 w-full border-0 bg-transparent px-0 py-1 text-[17px] text-zinc-900 dark:text-zinc-100 placeholder-zinc-500 focus:outline-none';
const QUIET = 'py-1 text-[15px] font-medium text-violet-700 dark:text-violet-400 hover:underline';
// The Button primitive with no box, size or ink of its own, for a button
// whose classes are already written (the caller's primary pill, which
// landing.tsx builds from buttonVariants, QUIET, a note's own link): it
// adds nothing to them. The steps the full sign-in pages brought here
// draw their buttons this way (tests/button-primitive-ratchet.test.js).
const OWN_CLASSES = { variant: 'unstyled', size: 'none', ink: 'none' } as const;
// The round grey 44px disc the close ✕ sits in; the back disc is the same
// one at the title's other end.
const HEADER_DISC = 'flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-zinc-200 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400';
// A pair of quiet links under a step's button, one at each end.
const LINK_ROW = 'flex items-center justify-between gap-3';
const MAIL_BUTTON = 'flex h-[50px] w-full items-center justify-center rounded-full bg-violet-50 text-[17px] font-[650] text-violet-700 dark:bg-violet-950/50 dark:text-violet-300';
// The offline note: `.offline-only` first (app.css hides it unless the body
// is offline, and the declared check finds it by it), then the shell's one
// caution box, the Alert primitive's `notice` (the landing's own offline note
// is the same box).
const OFFLINE_NOTE = `offline-only mt-3 ${alertVariants({ variant: 'notice', density: 'compact' })}`;
// The line under a register field: its rule, or the server's sentence about it.
const FIELD_HINT = 'mt-1 text-[13px] leading-snug text-zinc-500 dark:text-zinc-400';
const FIELD_HINT_ERROR = 'mt-1 text-[13px] leading-snug text-red-600 dark:text-red-400';
// The password step's notice after a reset, green and durable.
const DONE_NOTE = 'rounded-2xl bg-green-50 px-4 py-3 text-[14px] leading-snug text-green-800 dark:bg-green-950/40 dark:text-green-300';

/**
 * One of an invite's links (`inviteWays`): "Already on Homeroom? Sign in"
 * and "New to Homeroom? Sign up", each a line of its own, centred under the
 * step. `onTake` goes there (`inviteWayTarget`).
 */
export function InviteWayLink({ way, onTake }: { way: InviteWay; onTake: (way: InviteWay) => void }) {
  if (way === 'sign-in') {
    return (
      <p className="text-center text-[13px] text-zinc-500 dark:text-zinc-400">
        <RichMessage id="auth:signInSheet.invite.haveAccount" components={[
        <a
          href="#login"
          data-sign-in-sheet-to-email=""
          onClick={(e) => { e.preventDefault(); onTake('sign-in'); }}
          className="font-medium text-violet-700 dark:text-violet-400 hover:underline"
        />,
        ]} />
      </p>
    );
  }
  return (
    <p className="text-center text-[13px] text-zinc-500 dark:text-zinc-400">
      <RichMessage id="auth:signInSheet.invite.newHere" components={[
      <button
        type="button"
        data-sign-in-sheet-to-signup=""
        onClick={() => onTake('sign-up')}
        className="font-medium text-violet-700 dark:text-violet-400 hover:underline"
      />,
      ]} />
    </p>
  );
}

export type SignInSheetProps = {
  open: boolean;
  /** "Join Sunday Run Club", "Make your account", "Sign in" */
  title: string;
  /**
   * A line under the title on the first step. Nobody passes one now: the
   * title, the field and the button say it, and the phone sign-up's own
   * copy is trimmed (#4326, #4037).
   */
  intro?: string;
  /** This sign-in is the Join pressed on an invite's page. */
  followInvite?: boolean;
  /** Apple and Google, when an admin has set them up (inside the app, those its build can show). */
  providers?: readonly SignInProvider[];
  /** Inside the Homeroom app: the providers sign in with the app's own sheet. */
  native?: boolean;
  /**
   * An invite's Join, with phone sign-in offered: Continue with phone on its
   * first screen, and the links for an account made before (`inviteWays`).
   */
  phone?: boolean;
  /**
   * Phone sign-in is offered, but not first: the first screen's Continue
   * with phone leads to the phone step. The signed-out front page's sheets
   * (./landing.tsx).
   */
  phoneLink?: boolean;
  /**
   * The last step of a new account asks "What should people call you?" (a
   * private community's invite: the name makes a provisional handle only
   * that community sees), when the server says a name will do. A public
   * community's invite, and every other sheet, passes false: the last step
   * is the username.
   */
  askName?: boolean;
  /** The community being joined, for the name step's "Only people in … see your name." */
  community?: string;
  /** Which screen opened it, carried across a provider's trip. */
  from?: 'invite' | 'story' | 'signin';
  /** Where a provider's trip comes back to: Home, or the invite link. */
  returnTo?: string;
  /** Back from a provider: the username step, or what went wrong. */
  resume?: SignInResume | null;
  /** Opened by a waitlist "you're in" link: the token that names the address to sign up with. */
  releaseToken?: string | null;
  /**
   * The same link's one-time sign-in (#4594): spent first, and on success
   * the sheet says "Welcome <address>" and goes straight to the account
   * step. Expired, used or unknown, it falls back to `releaseToken`'s code.
   */
  releaseSignIn?: string | null;
  /**
   * Told when that one-time sign-in starts and stops being spent
   * (`linkSigningIn`), for a screen that draws its own "Signing you in…"
   * over the sheet for that moment (./landing.tsx).
   */
  onSigningIn?: (signingIn: boolean) => void;
  /**
   * Keeps the panel and its dim down while that screen is up, so the step
   * that follows (Welcome, or the code) comes up as the screen goes.
   */
  held?: boolean;
  /**
   * The link was refused before the sheet opened: the story spent it as the
   * page opened and it was already used, or had expired (./landing.tsx). The
   * code step then says why a code came instead, as it does for a link the
   * sheet itself found used.
   */
  linkUsed?: boolean;
  /**
   * Given by a screen that shows the account step itself (the story's
   * full-page Welcome, ./welcome-page.tsx, for a "You're in" link): where the
   * sheet would go on to its own `account` step, after the link or a right
   * code, it hands the account to this instead and the screen closes it.
   */
  onAccount?: (account: AccountStep) => void;
  /**
   * Opened by one of the sign-in addresses (#login, #signup, #register,
   * #reset-password, ./sign-in-routes.ts): the step it opens on, and what it
   * carries there (an address, a reset token, an activation code, a notice).
   */
  route?: SheetOpening | null;
  /**
   * Runs once the session exists and before the shell takes over:
   * 'existing' for an account that signed straight in, 'new' for one that
   * just set its password (in practice, one the code just made). Answers
   * whether the sign-in leads to the make screen: the sheet then stays up,
   * busy, until the shell is ready to draw it, and hands off to it then.
   */
  beforeFinish?: (kind: 'existing' | 'new') => boolean | Promise<boolean>;
  onClose: () => void;
  primaryClass: string;
};

/**
 * Join was pressed on an invite's own page and the person chose "Sign in with
 * a password" instead of the code: the shell follows the link once they are
 * in (App._followInvite) without asking them to join a second time. Kept for
 * this tab only, and read once.
 */
function rememberInviteJoin() {
  try {
    if (/^\/invite\/[^/]+\/?$/.test(location.pathname)) {
      sessionStorage.setItem('usernode:invite-join', location.pathname.replace(/\/$/, ''));
    }
  } catch { /* asked to join again, as before */ }
}

/**
 * Off a reset link's address (#reset-password/<token>) onto #login, without
 * a history entry: once the link is spent, or left, a reload or Back must
 * not come round to it. The query is kept (App._rootUrl, through
 * AuthScreens.deepLinkUrl).
 */
function leaveResetAddress() {
  try {
    if (!/^#reset-password(?:\/|$)/.test(location.hash)) return;
    const screens = legacy().AuthScreens as { deepLinkUrl?: (target: string) => string } | undefined;
    history.replaceState(null, '', screens?.deepLinkUrl?.('#login') || '/#login');
  } catch { /* the step changes all the same */ }
}

export function SignInSheet({
  open, title, intro = '', followInvite = false, providers = [], native = false, phone = false, phoneLink = false, askName = true, community = '', from = 'signin',
  returnTo = '/', resume = null, releaseToken = null, releaseSignIn = null, onSigningIn, held = false, linkUsed = false, onAccount,
  route = null, beforeFinish, onClose, primaryClass,
}: SignInSheetProps) {
  const t = useMessages('auth');
  // The phone is a button on the first screen: an invite's Join, or the landing's sheets.
  const phoneOffered = phone || phoneLink;
  // The step every sheet opens on, an invite's Join included, on every
  // device: the first screen, or the email when that is the only way.
  const firstStep: OpeningStep = hasChooseStep({ providers: providers.length, phone: phoneOffered }) ? 'choose' : 'email';
  const [step, setStep] = useState<Step>(route ? route.step : firstStep);
  // The step it opened on, read as it opens; until then, and in the
  // prerender, `firstStep`.
  const [openedOn, setOpenedOn] = useState<OpeningStep | null>(null);
  const startStep = openedOn ?? firstStep;
  // An invite's Join, once "Already on Homeroom? Sign in" was pressed: its
  // email ways sign an account in (`firstStepLine`), not make one.
  const [signIn, setSignIn] = useState(false);
  // Google's check runs on the two phone steps, and the line under them is
  // dropped while Brevo sends the texts and no check is used (#5840).
  const recaptchaInUse = useRecaptchaLine(step === 'phone' || step === 'phone-code');
  const [email, setEmail] = useState('');
  // #7283: the second step of a password sign-in — where the code went, the
  // ticket the password exchange handed back, and the digits typed so far.
  const [twoFactorTicket, setTwoFactorTicket] = useState('');
  const [twoFactorEmail, setTwoFactorEmail] = useState('');
  const [twoFactorCode, setTwoFactorCode] = useState('');
  // The number a code went to, as sent (E.164), and the verify leg's handle.
  const [phoneNumber, setPhoneNumber] = useState('');
  const phoneSession = useRef('');
  // Whose username step this is: a provider's (Apple, Google) or the phone's.
  const [usernameVia, setUsernameVia] = useState<'oauth' | 'phone'>('oauth');
  const [needsUsername, setNeedsUsername] = useState(false);
  // Whose name step this is (`name`): the way the account was just made,
  // which is the route that finishes it and the news it is offered.
  const [nameVia, setNameVia] = useState<'phone' | 'email' | 'oauth'>('phone');
  // The name Apple or Google gave, which the name step's field starts from,
  // and which of them gave it, for the field's label. '' and null for none.
  const [suggestedName, setSuggestedName] = useState('');
  const [nameFrom, setNameFrom] = useState<SignInProvider | null>(null);
  // The sign-up form's opt-in (#6044, ./signup-opt-in.tsx): a box, or the
  // name step's switch, off until the person turns it on. Sent only with
  // the request that finishes a new account.
  const [newsByEmail, setNewsByEmail] = useState(false);
  const [newsByText, setNewsByText] = useState(false);
  // The address a release link signed in (#4594), for the account step's welcome.
  const [welcome, setWelcome] = useState<string | null>(null);
  // The release link was refused (used, or expired): the code step says so,
  // since that is why a code was sent instead.
  const [linkRefused, setLinkRefused] = useState(false);
  // The handle the account step's field arrives holding (#4596): made from
  // the address by the server, or '' for an empty field.
  const [suggestedUsername, setSuggestedUsername] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [details, setDetails] = useState<NativeLoginFailureDetails | null>(null);
  const [busy, setBusy] = useState(false);
  // Why a step was reached, said under its title: the password step after a
  // username was typed for a code (`username`), and the email step after
  // "Use a code instead" from a password step holding a username (`code`).
  const [whyHere, setWhyHere] = useState<'username' | 'code' | null>(null);
  const [cooldownUntil, setCooldownUntil] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  // Slides up one frame after it mounts, so the transition has a start.
  const [shown, setShown] = useState(false);
  // On its way to the make screen (`handOff`).
  const [leaving, setLeaving] = useState(false);
  // On its way down after the ✕, the dim, or Escape (`requestClose`).
  const [closing, setClosing] = useState(false);
  const closeTimer = useRef<number | null>(null);
  const completion = useSessionConfirmation();
  const { finishLogin: confirmSession, clear: clearConfirmation } = completion;
  const firstField = useRef<HTMLInputElement>(null);
  const codeField = useRef<HTMLInputElement>(null);
  const twoFactorCodeField = useRef<HTMLInputElement>(null);
  const usernameField = useRef<HTMLInputElement>(null);
  const providerUsernameField = useRef<HTMLInputElement>(null);
  const nameField = useRef<HTMLInputElement>(null);
  const phoneField = useRef<HTMLInputElement>(null);
  const phoneCodeField = useRef<HTMLInputElement>(null);
  // The number a code went to, as its country writes it, for the code step's line.
  const [phoneShown, setPhoneShown] = useState('');
  const identifierField = useRef<HTMLInputElement>(null);
  const currentPasswordField = useRef<HTMLInputElement>(null);
  // The password step's fields in order, for Return (`returnWalks`).
  const passwordStepFields = [identifierField, currentPasswordField];
  // The panel scrolls its fields; with the keyboard up they are revealed in
  // it, with the step's button, and tapped without iOS's pan. It rides the
  // keys up and down as one eased movement.
  const panelRef = useRef<HTMLDivElement>(null);
  useKeyboardSurface(panelRef, { ride: true });
  // Read when it opens, not followed while it is open: the options that
  // name the providers can land after a release link has opened the sheet,
  // and must not send it back from the code to the first step. Whether the
  // last step may be the name is read then too, for a provider's way back.
  const firstStepRef = useRef({ firstStep, askName });
  firstStepRef.current = { firstStep, askName };
  // …and so is the way in this device remembers (`rememberedStep`), for the
  // sheets that sign somebody in: an invite's Join makes an account.
  const rememberRef = useRef({ reads: firstStepLine(from) === 'password', phone: phoneOffered });
  rememberRef.current = { reads: firstStepLine(from) === 'password', phone: phoneOffered };
  // Whether the sheet opened on its own first step, nothing else deciding
  // it (an address, a provider's way back, a remembered way, a release link).
  const openedPlain = useRef(false);
  // Read when they are needed, like the first step: the link's state when
  // the sheet opens, and the account's hand-off when a step gets there.
  const linkUsedRef = useRef(linkUsed);
  linkUsedRef.current = linkUsed;
  const onAccountRef = useRef(onAccount);
  onAccountRef.current = onAccount;
  const releaseSeen = useRef<string | null>(null);
  // The address an email code carried to the password step, for its first field.
  const identifierPrefill = useRef('');
  // The reset step's field, and whether its link went (#5258). What was typed
  // as the username goes to the reset with it and comes back on Back.
  const resetField = useRef<HTMLInputElement>(null);
  const typedIdentifier = useRef('');
  const [resetSent, setResetSent] = useState(false);
  // The code as typed, for its six boxes, and the last code the sixth digit
  // sent, so one code is sent once. The phone code's own step draws the same
  // boxes and verifies from its button.
  const [code, setCode] = useState('');
  const [phoneCode, setPhoneCode] = useState('');
  const autoSent = useRef('');
  // The account step's handle as typed, and what the live check says of it (#5255).
  const [handleDraft, setHandleDraft] = useState('');
  const [handleCheck, setHandleCheck] = useState<UsernameCheck>({ state: 'idle' });
  // The password step's notice once a reset link was redeemed (`reset`), or
  // an address's screenshot state said so.
  const [passwordChanged, setPasswordChanged] = useState(false);
  // The code made an account that will wait for a spot (the verify answer's
  // `waitlisted`): the account step says so before the waiting room does.
  const [waitlisted, setWaitlisted] = useState(false);
  // The reset step's two fields, and the register step's three, in order for Return.
  const newPasswordField = useRef<HTMLInputElement>(null);
  const confirmPasswordField = useRef<HTMLInputElement>(null);
  const resetStepFields = [newPasswordField, confirmPasswordField];
  const regCodeField = useRef<HTMLInputElement>(null);
  const regUsernameField = useRef<HTMLInputElement>(null);
  const regPasswordField = useRef<HTMLInputElement>(null);
  const registerStepFields = [regCodeField, regUsernameField, regPasswordField];
  // A refusal the server pinned to one register field, said under it.
  const [regFieldError, setRegFieldError] = useState<{ field: RegisterField; message: string } | null>(null);
  // Inside the Homeroom app: the wallet, asked once the password or reset
  // step first shows (`probeWallet`), and whether it may sign in.
  const [wallet, setWallet] = useState<WalletProbe | null>(null);
  const [walletFast, setWalletFast] = useState(false);
  const walletAsked = useRef(false);
  const walletNewPassword = useRef<HTMLInputElement>(null);
  const walletConfirmPassword = useRef<HTMLInputElement>(null);
  // Offline, as the shell's probe says (window.Offline): the note at the top.
  const [offline, setOffline] = useState(false);
  const routeSeen = useRef<SheetOpening | null>(null);

  useEffect(() => {
    // Closed, the link is not "seen" any more: opened again (Get started
    // again, Evan, 10 Oct 2026), it signs in from the email again rather
    // than falling back to a code.
    if (!open) { setShown(false); setLeaving(false); setClosing(false); releaseSeen.current = null; routeSeen.current = null; return undefined; }
    const raf = requestAnimationFrame(() => setShown(true));
    return () => cancelAnimationFrame(raf);
  }, [open]);

  // Closed: down the way it came up, and only then gone. The keys go down
  // with it rather than after it, and a second tap on the fading dim is
  // the same close.
  const requestClose = useCallback(() => {
    if (closeTimer.current != null) return;
    const active = document.activeElement as HTMLElement | null;
    if (active && panelRef.current?.contains(active)) active.blur();
    if (prefersReducedMotion()) { onClose(); return; }
    setClosing(true);
    setShown(false);
    closeTimer.current = window.setTimeout(() => { closeTimer.current = null; onClose(); }, CLOSE_MS);
  }, [onClose]);
  useEffect(() => () => {
    if (closeTimer.current != null) window.clearTimeout(closeTimer.current);
    closeTimer.current = null;
  }, []);

  // A fresh start each time it opens: the address stays, the rest goes. Back
  // from a provider, it opens where that left off: the username step, or,
  // on a private community's invite, the name step, which then asks the
  // server whether a name will do (the effect below). An invite's Join
  // opens on the first screen like every other sheet, on every device.
  // An address (`route`) opens it at its own step: the password step saying
  // what the address's state says, or a reset link that cannot be one saying
  // so before anything is typed. Otherwise a sheet that signs somebody in
  // opens on the way that worked last on this device (`rememberedStep`),
  // its back disc still leading to the first screen; a release link's own
  // steps below take over from it.
  useEffect(() => {
    if (!open) return;
    const opening = firstStepRef.current.firstStep;
    // A new account's last step, back from Apple or Google.
    const afterProvider: Step = firstStepRef.current.askName ? 'name' : 'username';
    const remembered = rememberRef.current.reads
      ? rememberedStep(readSignInMethod(), { phone: rememberRef.current.phone })
      : null;
    setOpenedOn(opening);
    openedPlain.current = resume == null && !route && remembered == null;
    setSignIn(false);
    setWhyHere(null);
    // Back from Apple or Google for an account that must use its password:
    // its step, saying so.
    setStep(resume === 'username' ? afterProvider
      : resume === 'error-password_required' ? 'password'
        : route ? route.step : remembered ?? opening);
    setWelcome(null);
    setLinkRefused(linkUsedRef.current);
    setSuggestedName('');
    setNameFrom(null);
    if (resume === 'username') { setUsernameVia('oauth'); setNameVia('oauth'); }
    setPasswordChanged(route?.notice === 'password-changed');
    setWaitlisted(false);
    setResetSent(route?.resetSent === true);
    setRegFieldError(null);
    setError(resumeError(resume)
      || (route?.notice === 'password-account' ? translate('auth:signInSheet.code.passwordAccount') : null)
      || (route?.step === 'reset' && !RESET_TOKEN_RE.test(route.token || '') ? translate('auth:signInSheet.reset.expired') : null));
    setDetails(null);
    setBusy(false);
  }, [open, resume, route]);

  // The options that name Apple, Google and the phone can land after the
  // sheet opened: a `?login=1` link opens it as the page shows. The first
  // screen is there after all, then. A sheet still on the email step it
  // opened on by itself, with nothing typed, moves to it; any other keeps
  // its step and gains its way back to it (`backStep`).
  useEffect(() => {
    if (!open || openedOn !== 'email' || firstStep !== 'choose') return;
    setOpenedOn('choose');
    if (openedPlain.current && step === 'email' && !busy && !(firstField.current?.value || '').trim()) setStep('choose');
    openedPlain.current = false;
  }, [open, openedOn, firstStep, step, busy]);

  // Back from Apple or Google on a private community's invite: the sheet is
  // on the name step, and the server says whether a name will do for this
  // account and what the provider called them. Told no (the invite was not
  // followed, or is to a public community by now), it is the username step.
  // Told yes, the field starts from the provider's name unless the person
  // has typed one already. Not told (offline), the name step stays, and its
  // button's answer says what is wrong.
  useEffect(() => {
    if (!open || resume !== 'username' || !firstStepRef.current.askName) return undefined;
    let live = true;
    void pendingLastStep().then((last) => {
      if (!live || !last) return;
      if (!last.askName) { setStep((current) => (current === 'name' ? 'username' : current)); return; }
      setSuggestedName(last.suggestedName);
      setNameFrom(last.suggestedName ? last.provider : null);
      if (last.suggestedName && nameField.current && !nameField.current.value) nameField.current.value = last.suggestedName;
    });
    return () => { live = false; };
  }, [open, resume]);

  // The number the code went to, as its country writes it ("(415) 555-0182"),
  // from the numbering rules the phone field has loaded already
  // (./phone-numbers.ts). Until they answer, and if they cannot, as it was sent.
  useEffect(() => {
    setPhoneShown(phoneNumber);
    if (!phoneNumber) return undefined;
    let live = true;
    void import('./phone-numbers').then((n) => { if (live) setPhoneShown(n.nationalFormat(phoneNumber)); }).catch(() => {});
    return () => { live = false; };
  }, [phoneNumber]);

  // The step's first field, and the caret in it when that raises no keys
  // under a moving sheet (`mayFocusByCode`). In the commit, so a hop from a
  // field whose keys are up lands before anything can take them down.
  useIsomorphicLayoutEffect(() => {
    if (!open || step === 'choose') return;
    const focus = mayFocusByCodeNow();
    if (step === 'password' && identifierPrefill.current && identifierField.current) {
      identifierField.current.value = identifierPrefill.current;
      identifierPrefill.current = '';
      if (focus) currentPasswordField.current?.focus({ preventScroll: true });
      return;
    }
    // The address typed as the username, when it is one.
    if (step === 'forgot' && resetField.current && typedIdentifier.current.includes('@')) {
      resetField.current.value = typedIdentifier.current;
    }
    const field = step === 'email' ? firstField : step === 'code' ? codeField
      : step === 'forgot' ? resetField
      : step === 'reset' ? newPasswordField
      // An activation code the address carried: the username is next.
      : step === 'register' ? (regCodeField.current?.value ? regUsernameField : regCodeField)
      : step === 'username' ? providerUsernameField
        : step === 'password' ? identifierField
          : step === 'phone' ? phoneField
            : step === 'phone-code' ? phoneCodeField
            : step === 'name' ? nameField
              : usernameField;
    if (focus) field.current?.focus({ preventScroll: true });
  }, [open, step, needsUsername]);

  // #signup/<address> (`route.email`): the address filled in and its code
  // sent, once per tab (`addressArrival`), or the code step for a code this
  // tab already sent, with what is left of the wait. The `signup-code-sent`
  // screenshot state (`codeSent`) paints that code step and sends nothing.
  useEffect(() => {
    if (!open || !route?.email || routeSeen.current === route) return;
    routeSeen.current = route;
    const address = route.email;
    setEmail(address);
    if (firstField.current) firstField.current.value = address;
    const arrival: ReleaseArrival = route.codeSent
      ? { address, send: false, cooldownUntil: Date.now() + RESEND_COOLDOWN_MS }
      : addressArrival(address);
    if (arrival.send) { void requestCode(address); return; }
    setStep('code');
    setCooldownUntil(arrival.cooldownUntil);
    setNow(Date.now());
    // eslint-disable-next-line react-hooks/exhaustive-deps -- requestCode is declared below, and never changes
  }, [open, route]);

  // Inside the Homeroom app, the wallet is asked once, when a step it can
  // help with first shows: a linked genesis wallet signs in with a
  // signature, and any linked wallet can choose a new password with one.
  useEffect(() => {
    if (!open || walletAsked.current || (step !== 'password' && step !== 'forgot')) return undefined;
    walletAsked.current = true;
    let live = true;
    void probeWallet().then((found) => {
      if (!live || !found) return;
      setWallet(found);
      setWalletFast(!!found.challenge);
    });
    return () => { live = false; };
  }, [open, step]);

  // Offline (#1021): the note at the top, and back online the "you're
  // offline" error goes, while a real refusal stays.
  useEffect(() => {
    if (!open) return undefined;
    const read = () => { try { return !!legacy().Offline?.isOffline(); } catch { return false; } };
    setOffline(read());
    const onChange = (e: Event) => {
      const detail = (e as CustomEvent<{ offline?: boolean }>).detail;
      const now = typeof detail?.offline === 'boolean' ? detail.offline : read();
      setOffline(now);
      if (!now) setError((current) => (current && current === offlineSignInText() ? null : current));
    };
    window.addEventListener('usernode:offline-change', onChange);
    return () => window.removeEventListener('usernode:offline-change', onChange);
  }, [open]);

  // The account step starts from the handle its field arrives holding.
  useEffect(() => {
    if (open && step === 'account' && needsUsername) setHandleDraft(suggestedUsername);
  }, [open, step, needsUsername, suggestedUsername]);

  // The live "✓ Available" (#5255): asked once typing pauses, and the answer
  // to an older draft is dropped.
  useEffect(() => {
    if (!open || step !== 'account' || !needsUsername) return undefined;
    if (!handleDraft.trim()) { setHandleCheck({ state: 'idle' }); return undefined; }
    setHandleCheck({ state: 'checking' });
    const abort = new AbortController();
    const timer = window.setTimeout(() => {
      void checkUsername(handleDraft, abort.signal).then((answer) => { if (!abort.signal.aborted) setHandleCheck(answer); });
    }, USERNAME_CHECK_MS);
    return () => { window.clearTimeout(timer); abort.abort(); };
  }, [open, step, needsUsername, handleDraft]);

  // Back from the provider's page by the browser's Back button, the page can
  // come out of the back-forward cache as it was left: busy. Undo that.
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => { if (e.persisted) setBusy(false); };
    window.addEventListener('pageshow', onShow);
    return () => window.removeEventListener('pageshow', onShow);
  }, []);

  // Escape closes, like every sheet in the shell; not once it is leaving
  // for the make screen, which is a sign-in already under way.
  useEffect(() => {
    if (!open || leaving) return undefined;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') requestClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, leaving, requestClose]);

  // The resend's countdown.
  useEffect(() => {
    if (!open || cooldownUntil <= Date.now()) return undefined;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [open, cooldownUntil]);

  const requestCode = useCallback(async (address: string) => {
    setError(null);
    const value = address.trim().toLowerCase();
    if (!value || !value.includes('@')) {
      setError(translate('auth:signInSheet.email.invalid'));
      // Said, and the caret put where the answer goes (#5678).
      firstField.current?.focus({ preventScroll: true });
      return;
    }
    if (blockedOffline(setError)) return;
    setBusy(true);
    try {
      const res = await fetch('/api/auth/otp/request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ email: value }),
      });
      const data = await res.json().catch(() => ({}));
      setEmail(value);
      if (!res.ok || !data.ok) {
        // A code went out a moment ago and is still the live one: the code
        // step is where they should be, with the resend held as long as the
        // limiter says.
        if (res.status === 429) {
          setStep('code');
          setError(errorText(data) || translate('auth:signInSheet.email.tooMany'));
          const retryAfter = Number(res.headers.get('Retry-After'));
          setCooldownUntil(Date.now() + (Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.min(retryAfter, 900) * 1000 : RESEND_COOLDOWN_MS));
          return;
        }
        setStep('email');
        setError(errorText(data) || translate('auth:signInSheet.email.sendFailed'));
        return;
      }
      if (codeField.current) codeField.current.value = '';
      setCode('');
      autoSent.current = '';
      setStep('code');
      setCooldownUntil(Date.now() + RESEND_COOLDOWN_MS);
      setNow(Date.now());
    } catch {
      setError(translate('auth:signInSheet.networkError'));
    } finally {
      setBusy(false);
    }
  }, []);

  // A waitlist "you're in" link (`releaseToken`): the address its token
  // names, filled in, and the code sent once per tab, exactly what the
  // sign-in screen does for the same link (./login.tsx). A token that names
  // nothing leaves the email step as it is, to be filled in by hand.
  //
  // #4594: a link that also carries its one-time sign-in spends that first.
  // Spent, it is a proven mailbox, like a right code: the account step, with
  // "Welcome <address>", or straight in for an account with nothing to set
  // up. Expired, used or unknown, it is the prefill and the code as before,
  // and the code step says the link was used (Evan, 10 Oct 2026: a second
  // open, in another browser, asked for a code with no reason given).
  //
  // While it is spent the sheet says "Signing you in…" (the `link` step),
  // not the email step with its Send code button, which the first open
  // used to show for the length of the request. The story covers that step
  // with a plain "Signing you in…" screen of its own (`onSigningIn`, `held`;
  // ./landing.tsx SigningIn), and the step after it comes up as that goes:
  // the code, or the story's full-page Welcome (`onAccount`).
  //
  // A new account's link is usually spent before this sheet opens, by the
  // story as the page opens (Evan, 12 Oct 2026). The sheet still spends it
  // on Get started when the story did not: an account already set up, whose
  // link waits for that tap, and the rarer ways the page could not decide
  // or the spend ran long. A link the story found used comes here without
  // its one-time sign-in, and with `linkUsed`: the code, saying why.
  const finishRef = useRef<(kind: 'existing' | 'new') => Promise<void>>(async () => {});
  useEffect(() => {
    const seen = releaseSignIn || releaseToken;
    if (!open || !seen || releaseSeen.current === seen) return undefined;
    releaseSeen.current = seen;
    openedPlain.current = false;
    let live = true;
    setStep(releaseSignIn ? 'link' : 'email');
    const prefill = () => {
      if (!releaseToken) { setStep('email'); return; }
      void releaseArrival(releaseToken).then(arrive);
    };
    if (releaseSignIn) {
      setBusy(true);
      // Not dropped when the sheet re-renders mid-request: the link is spent
      // either way, so its answer must land.
      void spendReleaseLink(releaseSignIn).then(async (spent) => {
        setBusy(false);
        if (spent === 'refused') setLinkRefused(true);
        if (!spent || spent === 'refused') { prefill(); return; }
        setEmail(spent.email);
        if (spent.next === 'signed-in') { await finishRef.current('existing'); return; }
        if (onAccountRef.current) {
          onAccountRef.current({ email: spent.email, needsUsername: spent.needsUsername, suggestedUsername: spent.suggestedUsername });
          return;
        }
        setWelcome(spent.email);
        setNeedsUsername(spent.needsUsername);
        setSuggestedUsername(spent.suggestedUsername);
        setCooldownUntil(0);
        setStep('account');
      });
    } else {
      prefill();
    }
    function arrive(arrival: ReleaseArrival | null) {
      if (!live) return;
      if (!arrival) { setStep('email'); return; }
      setEmail(arrival.address);
      if (firstField.current) firstField.current.value = arrival.address;
      if (!arrival.send) {
        setStep('code');
        setCooldownUntil(arrival.cooldownUntil);
        setNow(Date.now());
        return;
      }
      void requestCode(arrival.address);
    }
    return () => { live = false; };
  }, [open, releaseToken, releaseSignIn, requestCode]);

  // Said to the screen that covers that moment (`onSigningIn`): true as it
  // starts, false as it ends, and false if the sheet goes first.
  const signingIn = linkSigningIn({ open, step, closing, error, failure: completion.failure });
  useEffect(() => {
    if (!signingIn || !onSigningIn) return undefined;
    onSigningIn(true);
    return () => onSigningIn(false);
  }, [signingIn, onSigningIn]);

  // Away to the make screen: the panel goes down while the wallpaper comes
  // up behind it. Resolves once that has had its time. Run by the shell's
  // sign-in once that screen is ready to draw (`finish` below).
  const handOff = useCallback((): Promise<void> => {
    // The keys go down with the sheet (#4597): Continue kept the caret in
    // its field (HOLD_FIELD_FOCUS), and the make screen opens whole, its
    // description waiting for a tap rather than under the keyboard.
    const active = document.activeElement;
    if (active instanceof HTMLElement && panelRef.current?.contains(active)) active.blur();
    setLeaving(true);
    const ms = prefersReducedMotion() ? 0 : HAND_OFF_MS;
    return new Promise((resolve) => { window.setTimeout(resolve, ms); });
  }, []);

  // Every sign-in ends here: what the screen that opened the sheet does
  // first (`beforeFinish`), then the shell's own sign-in. Bound for the make
  // screen, the sheet stays up, busy, through the session read and hands off
  // only once the shell is about to draw it (`beforeShell`): leaving first
  // left the bare wallpaper up for as long as the read took (#4892). A
  // session the shell cannot confirm leaves the sheet where it is, with the
  // notice that says so.
  const finish = useCallback(async (kind: 'existing' | 'new') => {
    clearConfirmation();
    const toMake = (await beforeFinish?.(kind)) === true;
    const opened = await confirmSession(toMake ? handOff : undefined);
    if (!opened) setLeaving(false);
  }, [beforeFinish, handOff, clearConfirmation, confirmSession]);
  finishRef.current = finish;

  const verify = useCallback(async () => {
    setError(null);
    const code = (codeField.current?.value || '').trim();
    if (!code) { setError(translate('auth:signInSheet.code.missing')); return; }
    if (blockedOffline(setError)) return;
    setBusy(true);
    try {
      const res = await fetchSessionMint('/api/auth/otp/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ email, code, ...(followInvite ? { followInvite: true } : {}) }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        // A right code for an account that signs in with its password (one
        // whose address was never confirmed): its password step, with the
        // address carried over, as the sign-in screen does.
        if (data.code === 'password_required') {
          identifierPrefill.current = email;
          setStep('password');
          setError(errorText(data) || translate('auth:signInSheet.code.passwordAccount'));
          return;
        }
        setError(res.status === 429
          ? errorText(data) || translate('auth:signInSheet.code.tooManyAttempts')
          : errorText(data) || translate('auth:signInSheet.code.rejected'));
        return;
      }
      // An emailed code works for this person: the sheet opens on the email
      // step next time (`rememberedStep`).
      writeSignInMethod('code');
      if (data.next === 'signed-in') {
        await finish('existing');
        return;
      }
      const suggested = typeof data.suggestedUsername === 'string' ? data.suggestedUsername : '';
      // A "You're in" link's code (one the story found used, say): the
      // story's full-page Welcome, not this sheet's account step.
      if (onAccountRef.current) {
        onAccountRef.current({ email, needsUsername: data.needsUsername === true, suggestedUsername: suggested });
        return;
      }
      setNeedsUsername(data.needsUsername === true);
      setSuggestedUsername(suggested);
      setWaitlisted(data.waitlisted === true);
      setCooldownUntil(0);
      // A private community's invite, and the server will take a name in
      // place of the username (`askName`): "What should people call you?".
      if (askName && data.askName === true && data.needsUsername === true) {
        setNameVia('email');
        setSuggestedName('');
        setNameFrom(null);
        setStep('name');
        return;
      }
      setStep('account');
    } catch (err) {
      setError(sessionMintFailureMessage(err));
    } finally {
      setBusy(false);
    }
  }, [email, followInvite, finish, askName]);

  // Each keystroke or paste: the digits it can be, in the boxes, and the
  // sixth sends it (#5253). Not again for the same six, so a refused code
  // waits for a change rather than going round.
  const onCodeInput = useCallback((value: string) => {
    const digits = codeDigits(value);
    setCode(digits);
    if (digits.length === CODE_LENGTH && digits !== autoSent.current && !busy) {
      autoSent.current = digits;
      void verify();
    }
  }, [busy, verify]);

  // The phone's code (`phone`): a reCAPTCHA token first, then the text.
  // `value` is the E.164 number the field built (./phone-input.tsx), or one
  // sent before, for the code step's resend.
  const requestPhoneCode = useCallback(async (value: string) => {
    setError(null);
    if (blockedOffline(setError)) return;
    setBusy(true);
    try {
      const { res, data } = await postPhoneCodeRequest('/api/auth/phone/request', value);
      if (!res.ok || !data.ok || typeof data.sessionInfo !== 'string') {
        // Asked again too soon for a number a code already went to: that
        // code is still the one to type, with the resend held.
        if (res.status === 429 && phoneSession.current && value === phoneNumber) {
          setStep('phone-code');
          setError(errorText(data) || translate('auth:signInSheet.phone.tooMany'));
          setCooldownUntil(Date.now() + RESEND_COOLDOWN_MS);
          setNow(Date.now());
          return;
        }
        setStep('phone');
        setError(errorText(data) || translate('auth:signInSheet.phone.sendFailed'));
        return;
      }
      phoneSession.current = data.sessionInfo;
      setPhoneNumber(value);
      if (phoneCodeField.current) phoneCodeField.current.value = '';
      setPhoneCode('');
      setStep('phone-code');
      setCooldownUntil(Date.now() + RESEND_COOLDOWN_MS);
      setNow(Date.now());
    } catch {
      setError(translate('auth:signInSheet.networkError'));
    } finally {
      setBusy(false);
    }
  }, [phoneNumber]);

  // The phone step: the number, and nothing else. Its code is next.
  const submitPhoneStep = useCallback(async () => {
    setError(null);
    const read = await readPhone(phoneField.current);
    if (!read.ok) { setError(read.error); return; }
    void requestPhoneCode(read.e164);
  }, [requestPhoneCode]);

  const verifyPhone = useCallback(async () => {
    setError(null);
    const code = (phoneCodeField.current?.value || '').trim();
    if (!code) { setError(translate('auth:signInSheet.phoneCode.missing')); return; }
    if (blockedOffline(setError)) return;
    setBusy(true);
    try {
      const res = await fetchSessionMint('/api/auth/phone/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        // The code, and no name: a new account's name is its last step now
        // (`name`), sent to /finish with the news choice.
        body: JSON.stringify({
          sessionInfo: phoneSession.current,
          code,
          ...(followInvite ? { followInvite: true } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        setError(res.status === 429
          ? errorText(data) || translate('auth:signInSheet.phoneCode.tooManyAttempts')
          : errorText(data) || translate('auth:signInSheet.phoneCode.rejected'));
        return;
      }
      writeSignInMethod('phone');
      if (data.next === 'signed-in') {
        await finish(data.created === true ? 'new' : 'existing');
        return;
      }
      setCooldownUntil(0);
      setUsernameVia('phone');
      // A private community's invite, and the server will take a name in
      // place of a username (`askName`): "What should people call you?".
      if (askName && data.askName === true) {
        setNameVia('phone');
        setSuggestedName('');
        setNameFrom(null);
        setStep('name');
        return;
      }
      setStep('username');
    } catch (err) {
      setError(sessionMintFailureMessage(err));
    } finally {
      setBusy(false);
    }
  }, [followInvite, finish, askName]);

  // #4891: the account step asks for the username and nothing else. The
  // password was optional (#4595), and still one more decision at the very
  // first step; the account signs in with an emailed code and adds a
  // password in Settings if it wants one (POST /api/me/password, which sets
  // a first password with no current one). set-password takes the request
  // with no password in it as exactly that (`saveAccount`).
  const finishAccount = useCallback(async () => {
    setError(null);
    const handle = needsUsername ? (usernameField.current?.value || '').trim() : null;
    if (handle === '') { setError(translate('auth:signInSheet.account.usernameMissing')); usernameField.current?.focus({ preventScroll: true }); return; }
    if (blockedOffline(setError)) return;
    setBusy(true);
    try {
      const saved = await saveAccount(handle, { marketingEmail: needsUsername && newsByEmail });
      if (!saved.ok) {
        setError(saved.error);
        if (saved.field === 'username') usernameField.current?.focus({ preventScroll: true });
        return;
      }
      await finish('new');
    } catch (err) {
      setError(sessionMintFailureMessage(err));
    } finally {
      setBusy(false);
    }
  }, [needsUsername, newsByEmail, finish]);

  // The password step: the sign-in screen's own exchange (./shared.ts).
  const signInWithPassword = useCallback(async () => {
    setError(null);
    setDetails(null);
    if (blockedOffline(setError)) return;
    setBusy(true);
    try {
      const result = await passwordSignIn(
        (identifierField.current?.value || '').trim(),
        currentPasswordField.current?.value || '',
      );
      if (!result.ok) {
        setError(result.error);
        setDetails(result.details);
        return;
      }
      // The password was right, whatever comes next: the password step next time.
      writeSignInMethod('password');
      // #7283: with two-factor on, the password only opens the code step.
      if (result.twoFactor) {
        setTwoFactorTicket(result.twoFactor.ticket);
        setTwoFactorEmail(result.twoFactor.email);
        setTwoFactorCode('');
        if (twoFactorCodeField.current) twoFactorCodeField.current.value = '';
        setError(null);
        setStep('two-factor');
        return;
      }
      // A password sign-in does not follow an invite by itself
      // (routes/auth.js): the Join pressed on its page is remembered, so the
      // shell follows it once they are in without asking a second time.
      if (followInvite) rememberInviteJoin();
      await finish('existing');
    } finally {
      setBusy(false);
    }
  }, [followInvite, finish]);

  // #7283: the code the password step's second factor sent. A right code
  // mints the session and finishes the sign-in exactly as a plain password
  // sign-in does.
  const verifyTwoFactor = useCallback(async () => {
    const code = (twoFactorCodeField.current?.value || '').trim();
    if (!code) { setError(translate('auth:signInSheet.code.missing')); return; }
    if (blockedOffline(setError)) return;
    setBusy(true);
    try {
      const res = await fetchSessionMint('/api/auth/two-factor/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ ticket: twoFactorTicket, code }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        setError(res.status === 429
          ? errorText(data) || translate('auth:signInSheet.code.tooManyAttempts')
          : errorText(data) || translate('auth:signInSheet.twoFactor.rejected'));
        return;
      }
      if (followInvite) rememberInviteJoin();
      await finish('existing');
    } catch (err) {
      setError(sessionMintFailureMessage(err));
    } finally {
      setBusy(false);
    }
  }, [twoFactorTicket, followInvite, finish]);

  // #7283: the sixth digit sends the two-factor code, like the emailed code
  // step above.
  const onTwoFactorInput = useCallback((value: string) => {
    const digits = codeDigits(value);
    setTwoFactorCode(digits);
    if (digits.length === CODE_LENGTH && !busy) void verifyTwoFactor();
  }, [busy, verifyTwoFactor]);

  // The reset step: the link that chooses a new password, emailed (#5258).
  const sendResetLink = useCallback(async () => {
    setError(null);
    setDetails(null);
    setResetSent(false);
    if (blockedOffline(setError)) return;
    setBusy(true);
    try {
      const result = await requestPasswordReset(resetField.current?.value || '');
      if (!result.ok) { setError(result.error); return; }
      setResetSent(true);
    } finally {
      setBusy(false);
    }
  }, []);

  // The reset step: the emailed link redeemed with the new password. The
  // token is single-use and the reset signed the account out everywhere on
  // purpose, so the fields are cleared, the spent link leaves the address
  // (and its history entry), and the password step says what happened.
  const chooseNewPassword = useCallback(async () => {
    setError(null);
    if (blockedOffline(setError)) return;
    setBusy(true);
    try {
      const result = await confirmPasswordReset(
        route?.token ?? null,
        newPasswordField.current?.value || '',
        confirmPasswordField.current?.value || '',
      );
      if (!result.ok) { setError(result.error); return; }
      if (newPasswordField.current) newPasswordField.current.value = '';
      if (confirmPasswordField.current) confirmPasswordField.current.value = '';
      leaveResetAddress();
      setStep('password');
      setPasswordChanged(true);
    } finally {
      setBusy(false);
    }
  }, [route]);

  // The register step: an activation code, a username and a password. A
  // refusal the server pins to the username or the password is said under it.
  const registerAccount = useCallback(async () => {
    setError(null);
    setDetails(null);
    setRegFieldError(null);
    if (blockedOffline(setError)) return;
    setBusy(true);
    try {
      const result = await registerWithCode(
        regCodeField.current?.value || '',
        regUsernameField.current?.value || '',
        regPasswordField.current?.value || '',
      );
      if (!result.ok) {
        if (result.field) {
          setRegFieldError({ field: result.field, message: result.error });
          (result.field === 'username' ? regUsernameField : regPasswordField).current?.focus({ preventScroll: true });
          return;
        }
        setError(result.error);
        setDetails(result.details);
        return;
      }
      // An activation code makes an account with a password.
      writeSignInMethod('password');
      await finish('new');
    } finally {
      setBusy(false);
    }
  }, [finish]);

  // Inside the Homeroom app: in with the linked wallet's signature.
  const signInWithWallet = useCallback(async () => {
    if (!wallet) return;
    setError(null);
    setDetails(null);
    if (blockedOffline(setError)) return;
    setBusy(true);
    try {
      const result = await walletSignIn(wallet);
      if (!result.ok) { setError(result.error); return; }
      await finish('existing');
    } finally {
      setBusy(false);
    }
  }, [wallet, finish]);

  // …and a new password chosen with it, which signs in too.
  const resetWithWallet = useCallback(async () => {
    if (!wallet) return;
    setError(null);
    setDetails(null);
    if (blockedOffline(setError)) return;
    setBusy(true);
    try {
      const result = await walletReset(wallet, walletNewPassword.current?.value || '', walletConfirmPassword.current?.value || '');
      if (!result.ok) { setError(result.error); return; }
      await finish('existing');
    } finally {
      setBusy(false);
    }
  }, [wallet, finish]);

  // Off to the provider. The page leaves, so busy stays on until it does.
  // Inside the app it stays: the app's own sheet answers in place.
  const continueWith = useCallback(async (provider: SignInProvider) => {
    setError(null);
    if (blockedOffline(setError)) return;
    // Apple and Google come back through the first screen, so nothing is
    // remembered: the sheet opens there next time.
    writeSignInMethod(null);
    setBusy(true);
    if (!native) {
      window.location.assign(providerStartUrl(provider, { from, followInvite, returnTo }));
      return;
    }
    try {
      const outcome = await signInNatively(provider, { from, followInvite });
      if ('next' in outcome && outcome.next === 'signed-in') {
        await finish(outcome.created ? 'new' : 'existing');
        return;
      }
      if ('next' in outcome && outcome.next === 'username') {
        setUsernameVia('oauth');
        // A private community's invite, and the server will take a name:
        // the name step, starting from the one the provider gave.
        if (askName && outcome.askName) {
          setNameVia('oauth');
          setSuggestedName(outcome.suggestedName);
          setNameFrom(outcome.suggestedName ? provider : null);
          setStep('name');
          return;
        }
        setStep('username');
        return;
      }
      if ('error' in outcome) setError(outcome.error);
    } catch (err) {
      setError(sessionMintFailureMessage(err));
    } finally {
      setBusy(false);
    }
  }, [native, from, followInvite, returnTo, finish, askName]);

  const finishProviderAccount = useCallback(async () => {
    setError(null);
    const handle = (providerUsernameField.current?.value || '').trim();
    if (!handle) { setError(translate('auth:signInSheet.username.missing')); providerUsernameField.current?.focus({ preventScroll: true }); return; }
    if (blockedOffline(setError)) return;
    setBusy(true);
    try {
      // The same step for both: the continuation is the phone's own cookie
      // or the provider's (routes/phone-auth.js, routes/sign-in-providers.js).
      const res = await fetchSessionMint(usernameVia === 'phone' ? '/api/auth/phone/finish' : '/api/auth/oauth/finish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({
          username: handle,
          // The step's opt-in box (#6044), only when ticked: news by text for
          // a phone-made account, by email for one Apple or Google made.
          ...(usernameVia === 'phone' && newsByText ? { marketingSms: true } : {}),
          ...(usernameVia === 'oauth' && newsByEmail ? { marketingEmail: true } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.user) {
        if (data.field === 'username') {
          setError(errorText(data) || translate('auth:signInSheet.username.refused'));
          providerUsernameField.current?.focus({ preventScroll: true });
          return;
        }
        // The continuation is gone: start over from the first step.
        setStep(startStep);
        setError(errorText(data) || translate('auth:signInSheet.username.expired'));
        return;
      }
      await finish('new');
    } catch (err) {
      setError(sessionMintFailureMessage(err));
    } finally {
      setBusy(false);
    }
  }, [finish, startStep, usernameVia, newsByText, newsByEmail]);

  // The name step: the name in place of a username, to the finish route of
  // the way the account was made, with the news switch when it is on (by
  // text for a phone, by email for the rest). The server picks the handle.
  const finishName = useCallback(async () => {
    setError(null);
    const name = (nameField.current?.value || '').replace(/\s+/g, ' ').trim();
    if (!name) { setError(translate('auth:signInSheet.name.missing')); nameField.current?.focus({ preventScroll: true }); return; }
    if (name.length > PHONE_NAME_MAX) { setError(translate('auth:signInSheet.name.tooLong', { count: PHONE_NAME_MAX })); return; }
    if (blockedOffline(setError)) return;
    setBusy(true);
    try {
      const url = nameVia === 'phone' ? '/api/auth/phone/finish'
        : nameVia === 'email' ? '/api/auth/otp/set-password' : '/api/auth/oauth/finish';
      const res = await fetchSessionMint(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({
          name,
          ...(nameVia === 'phone' && newsByText ? { marketingSms: true } : {}),
          ...(nameVia !== 'phone' && newsByEmail ? { marketingEmail: true } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.user) {
        // The server would not take a name after all (no handle made from
        // it was free, or the invite is not what it was): it asks for a
        // username, on the step that chooses one, with its own sentence.
        if (data.field === 'username') {
          setError(errorText(data) || translate('auth:signInSheet.username.refused'));
          if (nameVia === 'email') { setNeedsUsername(true); setStep('account'); return; }
          setUsernameVia(nameVia === 'phone' ? 'phone' : 'oauth');
          setStep('username');
          return;
        }
        // The continuation is gone: start over from the first step.
        setStep(startStep);
        setError(errorText(data) || translate('auth:signInSheet.username.expired'));
        return;
      }
      await finish('new');
    } catch (err) {
      setError(sessionMintFailureMessage(err));
    } finally {
      setBusy(false);
    }
  }, [finish, startStep, nameVia, newsByText, newsByEmail]);

  if (!open) return null;

  // Signing somebody in (a username or a password may be what they have),
  // not only making an account (`firstStepLine`).
  const signsIn = firstStepLine(from, signIn) === 'password';
  const toStep = (next: Step, why: 'username' | 'code' | null = null) => {
    if (next === 'password' && (step === 'choose' || step === 'email')) {
      const typed = (firstField.current?.value || email).trim();
      identifierPrefill.current = typed;
      setEmail(typed);
    } else if (next === 'password' && step === 'code') {
      identifierPrefill.current = email;
    } else if (next === 'email' && step === 'password') {
      // Back with what was typed, to fix it.
      setEmail((identifierField.current?.value || '').trim());
    }
    if (step === 'code') setLinkRefused(false);
    setWhyHere(why);
    setError(null); setDetails(null); setResetSent(false); setPasswordChanged(false); setRegFieldError(null); setStep(next);
  };
  // The email step's Send me a code. Where the sheet signs somebody in the
  // field takes a username too, which goes on to the password step with
  // what was typed (see "Codes go to typed addresses" above).
  const submitIdentifier = () => {
    const typed = (firstField.current?.value || '').trim();
    if (signsIn && !typed) {
      setError(translate('auth:signInSheet.identifier.missing'));
      firstField.current?.focus({ preventScroll: true });
      return;
    }
    if (signsIn && !typed.includes('@')) { toStep('password', 'username'); return; }
    void requestCode(typed);
  };
  // The password step's "Use a code instead": the code itself for an address
  // in the field, else the email step, asking for one.
  const useCodeInstead = () => {
    const typed = (identifierField.current?.value || '').trim();
    if (typed.includes('@')) { setError(null); setDetails(null); setPasswordChanged(false); setWhyHere(null); void requestCode(typed); return; }
    toStep('email', typed ? 'code' : null);
    // A username is not where a code goes: the field comes up empty, asking for the address.
    if (typed) setEmail('');
  };
  const back = backStep(step, startStep);
  // An invite's links (`inviteWays`), each to its step and to signing in or not.
  const takeWay = (way: InviteWay) => {
    const to = inviteWayTarget(way, startStep);
    setSignIn(to.signIn);
    toStep(to.step);
  };
  const ways = phone ? inviteWays(step, signIn) : [];
  const wayLine = (way: InviteWay) => <InviteWayLink key={way} way={way} onTake={takeWay} />;

  // Under the email step's button: the terms only where the sheet only makes
  // an account (an invite's Join). Elsewhere sending a code makes nothing;
  // the code step, whose right code can, says them (#5257).
  const emailFoot = firstStepLine(from, signIn) === 'terms' ? <TermsNotice /> : null;

  // Apple and Google, in the order the server lists them, on the first screen.
  const providerButtons = providers.map((provider) => (
    <button
      key={provider}
      type="button"
      data-sign-in-provider={provider}
      disabled={busy}
      className={PROVIDER_BUTTON[provider]}
      onClick={() => continueWith(provider)}
    >
      {provider === 'apple'
        ? <AppleIcon className="h-[18px] w-[18px] -mt-0.5" aria-hidden="true" />
        : <GoogleIcon className="h-[18px] w-[18px]" aria-hidden="true" />}
      {t('auth:signInSheet.continueWith', { provider: PROVIDER_LABEL[provider] })}
    </button>
  ));

  // What the password step shows over its fields: the password changed (a
  // reset link just redeemed), and inside the app the wallet's way in.
  const passwordFirst = (
    <>
      {passwordChanged ? (
        <div role="status" aria-live="polite" data-sign-in-sheet-reset-done="" className={DONE_NOTE}>
          <strong className="block font-semibold">{t('auth:signInSheet.passwordChanged.title')}</strong>
          <span className="mt-1 block">{t('auth:signInSheet.passwordChanged.body')}</span>
        </div>
      ) : null}
      {walletFast ? (
        <>
          <Button type="button" data-sign-in-sheet-wallet="" disabled={busy} {...OWN_CLASSES} className={`${primaryClass} flex items-center justify-center gap-2 disabled:opacity-60`} onClick={() => { void signInWithWallet(); }}>
            <KeyIcon className="h-5 w-5" aria-hidden="true" />{t('auth:signInSheet.wallet.submit')}
          </Button>
          <div data-sign-in-sheet-or="" className="flex items-center gap-3 text-[13px] text-zinc-500 dark:text-zinc-400">
            <span aria-hidden="true" className="h-px flex-1 bg-[color:var(--app-sheet-line)]" />
            {t('auth:signInSheet.or')}
            <span aria-hidden="true" className="h-px flex-1 bg-[color:var(--app-sheet-line)]" />
          </div>
        </>
      ) : null}
    </>
  );

  const waitLeft = Math.max(0, Math.ceil((cooldownUntil - now) / 1000));
  const heading = step === 'choose' || step === 'email' || step === 'phone' ? title
    : step === 'name' ? t('auth:signInSheet.name.title')
    : step === 'link' ? t('auth:signInSheet.link.title')
    : step === 'code' ? t('auth:signInSheet.code.title')
      : step === 'two-factor' ? t('auth:signInSheet.twoFactor.title')
      : step === 'phone-code' ? t('auth:signInSheet.phoneCode.title')
        : step === 'password' ? (signsIn ? title : t('auth:signInSheet.password.title'))
          : step === 'forgot' ? t('auth:signInSheet.forgot.title')
          : step === 'reset' ? t('auth:signInSheet.reset.title')
          : step === 'register' ? t('auth:signInSheet.register.title')
          : step === 'username' ? t('auth:signInSheet.username.title')
            : needsUsername && !welcome ? t('auth:signInSheet.account.titleUsername')
              : welcome ? t('auth:signInSheet.account.welcome', { email: welcome }) : t('auth:signInSheet.account.title');
  // The first step says nothing under its title unless it is given a line:
  // "Make your account", "Join Sunday Run Club" and "Sign in" already say
  // it, and the field or the providers come next (#4037). An invite's other
  // ways say they are for an account made before only once "Already on
  // Homeroom? Sign in" was pressed: making one, they say nothing either.
  // Why the step was reached comes first: a username typed for a code, or a
  // code asked for with a username in the password step.
  const sub = whyHere === 'username' && step === 'password'
    ? t('auth:signInSheet.password.usernameLead')
    : whyHere === 'code' && step === 'email'
    ? t('auth:signInSheet.identifier.codeNeedsEmail')
    : step === startStep
    ? intro
    : step === 'choose'
      ? (signIn ? t('auth:signInSheet.choose.lead') : '')
      : step === 'email'
      ? (signsIn ? '' : t('auth:signInSheet.email.lead'))
      // Making an account from an invite, the number's step says what
      // happens next, as its email step does.
      : step === 'phone'
      ? (signsIn ? '' : t('auth:signInSheet.phone.lead'))
      // Where the code went is said in the step itself, like the emailed code's.
      : step === 'phone-code'
        ? ''
      : step === 'name'
        ? (community ? t('auth:signInSheet.name.lead', { community }) : t('auth:signInSheet.name.leadPrivate'))
      : step === 'link'
        ? ''
      : step === 'code'
        ? (linkRefused ? t('auth:signInSheet.code.leadLinkUsed', { email }) : '')
        : step === 'password'
          ? (signsIn ? '' : t('auth:signInSheet.password.lead'))
          : step === 'forgot'
          ? (resetSent ? '' : t('auth:signInSheet.forgot.lead'))
          : step === 'reset'
          ? t('auth:signInSheet.reset.lead')
          : step === 'register'
          ? t('auth:signInSheet.register.lead')
          : step === 'username'
            ? t('auth:signInSheet.username.lead')
            : (needsUsername ? t('auth:signInSheet.account.leadPublic') : '');
  // Up, on its way up, or leaving for the make screen: whole literals, for
  // the extractor. On a phone it slides; from md, where it is a centred
  // card, it fades. `held`, it stays down under the screen that covers it.
  const up = shown && !held;
  const panelState = leaving
    ? 'pointer-events-none translate-y-full md:-translate-x-1/2 md:-translate-y-1/2 md:opacity-0'
    : up ? 'translate-y-0 md:-translate-x-1/2 md:-translate-y-1/2' : 'translate-y-full md:-translate-x-1/2 md:-translate-y-1/2';
  const close = leaving ? undefined : requestClose;
  const mailApp = step === 'code' ? mailAppFor(email) : null;

  return (
    <div data-sign-in-sheet={step} data-sign-in-sheet-leaving={leaving ? '' : undefined} data-sign-in-sheet-closing={closing ? '' : undefined} className="fixed inset-0 z-50">
      {/* The dim takes no pan, so a drag on it does not scroll the story
          behind (the kit's backdrop rule); its tap still closes. */}
      <div
        aria-hidden="true"
        onClick={close}
        className={`absolute inset-0 touch-none bg-black/40 transition-opacity duration-200 motion-reduce:transition-none ${up ? 'opacity-100' : 'opacity-0'}`}
      />
      {/*
          The make screen's own ground (../first-session/make.tsx paints the
          same --home-wallpaper over the same full-screen box), brought up
          behind the leaving panel so the story is gone by the time the shell
          signs in, and the make screen arrives on what is already there.
          It takes the taps while it is up, so nothing under it is pressed.
      */}
      <div
        aria-hidden="true"
        data-sign-in-sheet-cover=""
        className={leaving
          ? 'absolute inset-0 touch-none opacity-100 transition-opacity duration-200 ease-out motion-reduce:transition-none'
          : 'pointer-events-none absolute inset-0 opacity-0 transition-opacity duration-200 ease-out motion-reduce:transition-none'}
        style={{ background: 'var(--home-wallpaper)' }}
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="sign-in-sheet-title"
        className={`platform-kb-sheet absolute inset-x-0 bottom-0 max-h-[92%] overflow-y-auto overscroll-contain rounded-t-[20px] ${PLANE_FILL} shadow-[inset_0_0_0_1px_var(--app-sheet-line)] px-4 pt-2 pb-[max(2rem,env(safe-area-inset-bottom))] transition-[transform,opacity] duration-200 ease-out motion-reduce:transition-none md:inset-x-auto md:left-1/2 md:bottom-auto md:top-1/2 md:w-full md:max-w-md md:rounded-[20px] md:pb-6 ${panelState}`}
      >
        <div className="mx-auto h-1 w-9 rounded-full bg-[color:var(--border)] md:hidden" aria-hidden="true" />
        {step === 'forgot' ? (
          <button type="button" data-sign-in-sheet-forgot-back="" className={`${QUIET} mt-2 -ms-1 flex items-center gap-0.5`} onClick={() => { identifierPrefill.current = typedIdentifier.current; toStep('password'); }}>
            <ChevronLeftIcon className="h-4 w-4" aria-hidden="true" />{t('auth:signInSheet.forgot.back')}
          </button>
        ) : null}
        {/* The reset link's way back: to the password step, the link left (`leaveResetAddress`). */}
        {step === 'reset' ? (
          <Button type="button" data-sign-in-sheet-reset-back="" {...OWN_CLASSES} className={`${QUIET} mt-2 -ms-1 flex items-center gap-0.5`} onClick={() => { leaveResetAddress(); toStep('password'); }}>
            <ChevronLeftIcon className="h-4 w-4" aria-hidden="true" />{t('auth:signInSheet.reset.back')}
          </Button>
        ) : null}
        <div className="mt-3 flex items-center gap-3">
          {/* Every step after the first screen has a way back beside its title (`backStep`). */}
          {back ? (
            <Button
              type="button"
              data-sign-in-sheet-back={back}
              disabled={busy || leaving}
              onClick={() => toStep(back)}
              aria-label={t('core:common.back')}
              {...OWN_CLASSES}
              className={`${HEADER_DISC} disabled:opacity-60`}
            >
              <ChevronLeftIcon className="h-5 w-5" aria-hidden="true" />
            </Button>
          ) : null}
          <h2 id="sign-in-sheet-title" className="min-w-0 flex-1 break-words text-[17px] font-semibold text-zinc-900 dark:text-zinc-100">{heading}</h2>
          <button
            type="button"
            onClick={close}
            aria-label={t('core:common.close')}
            className={HEADER_DISC}
          >
            <XIcon className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
        {sub ? <p className="mt-1 text-[15px] leading-snug text-zinc-500 dark:text-zinc-400">{sub}</p> : null}
        {/* Offline (#1021): every step is a round trip, so say why none can work. Drawn only while the shell's probe says so, so nothing of it is in a first render. */}
        {offline ? (
          <div data-sign-in-sheet-offline="" className={OFFLINE_NOTE}>
            <p className="text-sm font-semibold text-amber-800 dark:text-amber-400">{t('auth:signInSheet.offline.title')}</p>
            <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">{t('auth:signInSheet.offline.body')}</p>
            <Button type="button" data-offline-retry="" {...OWN_CLASSES} className="mt-2 text-sm font-medium text-amber-800 underline underline-offset-2 dark:text-amber-300">{t('auth:signInSheet.offline.retry')}</Button>
          </div>
        ) : null}

        {/* The first screen: the ways in, four matching buttons, and nothing to type. */}
        {step === 'choose' ? (
          <div className="mt-5 flex flex-col gap-2.5">
            {providerButtons}
            <Button type="button" data-sign-in-provider="email" disabled={busy} onClick={() => toStep('email')} {...OWN_CLASSES} className={OTHER_WAY_BUTTON}>
              <EnvelopeIcon className="h-[18px] w-[18px]" aria-hidden="true" />
              {signsIn ? t('auth:signInSheet.continueWithIdentifier') : t('auth:signInSheet.continueWithEmail')}
            </Button>
            {phoneOffered ? (
              <Button type="button" data-sign-in-provider="phone" data-sign-in-sheet-to-phone="" disabled={busy} onClick={() => toStep('phone')} {...OWN_CLASSES} className={OTHER_WAY_BUTTON}>
                <DevicePhoneIcon className="h-[18px] w-[18px]" aria-hidden="true" />
                {t('auth:signInSheet.continueWithPhone')}
              </Button>
            ) : null}
            {/* Apple, Google and the phone make an account in one go, so the terms sit under them (#5257). */}
            <TermsNotice />
            {/* An invite's Join: the way in for an account made before (`inviteWays`). */}
            {ways.map(wayLine)}
          </div>
        ) : null}

        {step === 'email' ? (
          <form className="mt-5 flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); submitIdentifier(); }}>
            <div className={FIELD_GROUP}>
              <div className={FIELD}>
                <label htmlFor="sign-in-sheet-email" className={LABEL}>{signsIn ? t('auth:signInSheet.identifier.label') : t('auth:signInSheet.email.label')}</label>
                {/* Signing in, a username is welcome too: text, so the browser does not refuse one as a bad address. */}
                {signsIn ? (
                  <input ref={firstField} id="sign-in-sheet-email" name="username" type="text" autoComplete="username" inputMode="email" enterKeyHint="go" defaultValue={email} className={INPUT} {...HANDLE_FIELD} />
                ) : (
                  <input ref={firstField} id="sign-in-sheet-email" type="email" autoComplete="email" inputMode="email" enterKeyHint="go" defaultValue={email} className={INPUT} {...HANDLE_FIELD} />
                )}
              </div>
            </div>
            <button type="submit" disabled={busy} className={`${primaryClass} disabled:opacity-60`} {...HOLD_FIELD_FOCUS}>{busy ? t('auth:signInSheet.email.sending') : t('auth:signInSheet.email.send')}</button>
            {signsIn ? (
              <Button type="button" data-sign-in-sheet-use-password="" onClick={() => toStep('password')} {...OWN_CLASSES} className={`${QUIET} self-center`}>
                {t('auth:signInSheet.usePasswordInstead')}
              </Button>
            ) : null}
            {emailFoot}
            {ways.map(wayLine)}
          </form>
        ) : null}

        {/* The number, and nothing else: one thing asked per step. The name comes last (`name`). */}
        {step === 'phone' ? (
          <form className="mt-5 flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); void submitPhoneStep(); }}>
            <div className={FIELD_GROUP}>
              <div className={FIELD}>
                <label htmlFor="sign-in-sheet-phone" className={LABEL}>{t('auth:signInSheet.phone.numberLabel')}</label>
                <PhoneInput inputRef={phoneField} id="sign-in-sheet-phone" defaultValue={phoneNumber} />
              </div>
            </div>
            <button type="submit" disabled={busy} className={`${primaryClass} disabled:opacity-60`} {...HOLD_FIELD_FOCUS}>{busy ? t('auth:signInSheet.phone.sending') : t('auth:signInSheet.phone.send')}</button>
          </form>
        ) : null}

        {step === 'phone-code' ? (
          <form className="mt-1 flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); void verifyPhone(); }}>
            {/* Where it went, as the emailed code's step says it; the back disc fixes a wrong number. */}
            <p data-sign-in-sheet-phone-sent-to="" className="text-[15px] leading-snug text-zinc-500 dark:text-zinc-400">
              <RichMessage id="auth:signInSheet.phoneCode.sentTo" values={{ phone: phoneShown || phoneNumber }} components={[
              <strong className="whitespace-nowrap font-semibold text-zinc-900 dark:text-zinc-100" />,
              ]} />
            </p>
            <div className="mt-2">
              <label htmlFor="sign-in-sheet-phone-code" className="sr-only">{t('auth:signInSheet.phoneCode.label')}</label>
              <CodeBoxes id="sign-in-sheet-phone-code" inputRef={phoneCodeField} digits={phoneCode} onDigits={setPhoneCode} />
            </div>
            <button type="submit" disabled={busy} className={`${primaryClass} disabled:opacity-60`} {...HOLD_FIELD_FOCUS}>{busy ? t('auth:signInSheet.phoneCode.checking') : t('auth:signInSheet.phoneCode.submit')}</button>
            <div className="flex justify-center">
              <button type="button" data-sign-in-sheet-phone-resend="" className={`${QUIET} disabled:text-zinc-500 disabled:dark:text-zinc-400 disabled:no-underline`} disabled={busy || waitLeft > 0} onClick={() => { void requestPhoneCode(phoneNumber); }}>
                {waitLeft > 0 ? t('auth:signInSheet.phoneCode.resendIn', { count: waitLeft }) : t('auth:signInSheet.phoneCode.resend')}
              </button>
            </div>
          </form>
        ) : null}

        {/* A private community's invite, last: what people there call them, and Homeroom news as a switch that starts off. One button finishes. */}
        {step === 'name' ? (
          <form className="mt-5 flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); void finishName(); }}>
            <div className={FIELD_GROUP}>
              <div className={FIELD}>
                <label htmlFor="sign-in-sheet-name" className={LABEL}>
                  {nameFrom ? t('auth:signInSheet.name.labelFrom', { provider: PROVIDER_LABEL[nameFrom] }) : t('auth:signInSheet.name.label')}
                </label>
                <input ref={nameField} id="sign-in-sheet-name" type="text" autoComplete="name" enterKeyHint="go" maxLength={PHONE_NAME_MAX} defaultValue={suggestedName} className={INPUT} />
              </div>
            </div>
            {nameVia === 'phone' ? (
              <SignupOptInSwitch id="sign-in-sheet-news-text" kind="sms" checked={newsByText} onChange={setNewsByText} />
            ) : (
              <SignupOptInSwitch id="sign-in-sheet-news-email" kind="email" checked={newsByEmail} onChange={setNewsByEmail} />
            )}
            <button type="submit" disabled={busy} className={`${primaryClass} disabled:opacity-60`} {...HOLD_FIELD_FOCUS}>{busy ? <><FinishingSpinner />{t('auth:signInSheet.name.finishing')}</> : title}</button>
            <p data-sign-in-sheet-name-settings="" className="text-center text-[13px] text-zinc-500 dark:text-zinc-400">{t('auth:signInSheet.name.settingsNote')}</p>
          </form>
        ) : null}

        {step === 'username' ? (
          <form className="mt-5 flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); void finishProviderAccount(); }}>
            <div className={FIELD_GROUP}>
              <div className={FIELD}>
                <label htmlFor="sign-in-sheet-provider-username" className={LABEL}>{t('auth:signInSheet.username.label')}</label>
                <input ref={providerUsernameField} id="sign-in-sheet-provider-username" autoComplete="username" enterKeyHint="go" className={INPUT} placeholder={t('auth:signInSheet.providerUsernamePlaceholder')} {...HANDLE_FIELD} />
              </div>
            </div>
            {usernameVia === 'phone' ? (
              <SignupOptIn id="sign-in-sheet-news-text" kind="sms" checked={newsByText} onChange={setNewsByText} />
            ) : (
              <SignupOptIn id="sign-in-sheet-news-email" kind="email" checked={newsByEmail} onChange={setNewsByEmail} />
            )}
            <button type="submit" disabled={busy} className={`${primaryClass} disabled:opacity-60`} {...HOLD_FIELD_FOCUS}>{busy ? <><FinishingSpinner />{t('auth:signInSheet.username.finishing')}</> : t('auth:signInSheet.username.submit')}</button>
          </form>
        ) : null}

        {step === 'two-factor' ? (
          <form className="mt-1 flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); void verifyTwoFactor(); }}>
            <p data-sign-in-sheet-two-factor-sent-to="" className="text-[15px] leading-snug text-zinc-500 dark:text-zinc-400">
              {t('auth:signInSheet.twoFactor.sentTo', { email: twoFactorEmail })}
            </p>
            <div className="mt-2">
              <label htmlFor="sign-in-sheet-two-factor-code" className="sr-only">{t('auth:signInSheet.twoFactor.label')}</label>
              <CodeBoxes id="sign-in-sheet-two-factor-code" inputRef={twoFactorCodeField} digits={twoFactorCode} onDigits={onTwoFactorInput} />
            </div>
            <p className="text-[13px] text-zinc-500 dark:text-zinc-400">{busy ? t('auth:signInSheet.code.checking') : t('auth:signInSheet.code.continuesItself')}</p>
            <button type="submit" disabled={busy} className={`${primaryClass} disabled:opacity-60`} {...HOLD_FIELD_FOCUS}>
              {busy ? t('auth:signInSheet.twoFactor.checking') : t('auth:signInSheet.twoFactor.submit')}
            </button>
          </form>
        ) : null}

        {step === 'code' ? (
          <form className="mt-1 flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); void verify(); }}>
            {/* Where it went; the back disc fixes a typo in it. A release link already said so above. */}
            {linkRefused ? null : (
              <p data-sign-in-sheet-sent-to="" className="text-[15px] leading-snug text-zinc-500 dark:text-zinc-400">
                <RichMessage id="auth:signInSheet.code.sentToAddress" values={{ email }} components={[
                <SentAddress title={email} />,
                ]} />
              </p>
            )}
            {/* Six boxes drawn under one real field: the keyboard's code from the mail, and a paste, fill all six, and the sixth sends it. */}
            <div className="mt-2">
              <label htmlFor="sign-in-sheet-code" className="sr-only">{t('auth:signInSheet.code.label')}</label>
              <CodeBoxes id="sign-in-sheet-code" inputRef={codeField} digits={code} onDigits={onCodeInput} />
            </div>
            <button type="submit" disabled={busy} className={`${primaryClass} disabled:opacity-60`} {...HOLD_FIELD_FOCUS}>
              {busy ? t('auth:signInSheet.code.checking') : from === 'signin' || signIn ? t('auth:signInSheet.code.signIn') : t('auth:signInSheet.code.continue')}
            </button>
            {mailApp ? (
              <a href={mailApp.url} target="_blank" rel="noopener noreferrer" data-sign-in-sheet-open-mail="" className={MAIL_BUTTON}>{t('auth:signInSheet.code.openMail', { app: mailApp.name })}</a>
            ) : null}
            <div className={signsIn ? LINK_ROW : 'flex justify-center'}>
              <Button type="button" data-sign-in-sheet-resend="" disabled={busy || waitLeft > 0} onClick={() => { void requestCode(email); }} {...OWN_CLASSES} className={`${QUIET} disabled:text-zinc-500 disabled:dark:text-zinc-400 disabled:no-underline`}>
                {waitLeft > 0 ? t('auth:signInSheet.code.resendIn', { count: waitLeft }) : t('auth:signInSheet.code.resend')}
              </Button>
              {/* A new account has no password yet: only where the sheet signs somebody in. */}
              {signsIn ? (
                <Button type="button" data-sign-in-sheet-use-password="" onClick={() => toStep('password')} {...OWN_CLASSES} className={QUIET}>
                  {t('auth:signInSheet.usePasswordInstead')}
                </Button>
              ) : null}
            </div>
          </form>
        ) : null}

        {step === 'password' ? (
          <form className="mt-5 flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); void signInWithPassword(); }}>
            {passwordFirst}
            <div className={FIELD_GROUP}>
              <div className={FIELD}>
                <label htmlFor="sign-in-sheet-identifier" className={LABEL}>{t('auth:signInSheet.password.identifierLabel')}</label>
                <input ref={identifierField} id="sign-in-sheet-identifier" name="username" type="text" required autoComplete="username" enterKeyHint="next" onKeyDown={returnWalks(passwordStepFields, 0)} className={INPUT} {...HANDLE_FIELD} />
              </div>
              <div className={FIELD}>
                <label htmlFor="sign-in-sheet-current-password" className={LABEL}>{t('auth:signInSheet.password.label')}</label>
                <PasswordInput ref={currentPasswordField} id="sign-in-sheet-current-password" name="password" required autoComplete="current-password" enterKeyHint="go" box="card" hint="dim" ring="bare" />
              </div>
            </div>
            <button type="submit" disabled={busy} className={`${primaryClass} disabled:opacity-60`} {...HOLD_FIELD_FOCUS}>{busy ? t('auth:signInSheet.password.signingIn') : t('auth:signInSheet.password.submit')}</button>
            <div className={LINK_ROW}>
              {/* The code for the address in the field, or the step that asks for one. */}
              <Button type="button" data-sign-in-sheet-use-code="" disabled={busy} onClick={useCodeInstead} {...OWN_CLASSES} className={QUIET}>
                {t('auth:signInSheet.password.useEmailCode')}
              </Button>
              {/* The reset opens here, in the sheet (#5258), not on the sign-in screen's own page. */}
              <button type="button" data-sign-in-sheet-forgot="" className={QUIET} onClick={() => { typedIdentifier.current = (identifierField.current?.value || '').trim(); toStep('forgot'); }}>{t('auth:signInSheet.password.forgot')}</button>
            </div>
          </form>
        ) : null}

        {/* Inside the app, a linked wallet chooses the new password with a signature, ahead of the emailed link. */}
        {step === 'forgot' && wallet?.linked ? (
          <form data-sign-in-sheet-wallet-reset="" className="mt-5 flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); void resetWithWallet(); }}>
            <p className="text-[15px] leading-snug text-zinc-500 dark:text-zinc-400">{t('auth:signInSheet.wallet.resetLead')}</p>
            <div className={FIELD_GROUP}>
              <div className={FIELD}>
                <label htmlFor="sign-in-sheet-wallet-new-password" className={LABEL}>{t('auth:signInSheet.reset.passwordLabel')}</label>
                <PasswordInput ref={walletNewPassword} id="sign-in-sheet-wallet-new-password" autoComplete="new-password" enterKeyHint="next" box="card" hint="dim" ring="bare" />
              </div>
              <div className={FIELD}>
                <label htmlFor="sign-in-sheet-wallet-confirm-password" className={LABEL}>{t('auth:signInSheet.reset.confirmLabel')}</label>
                <PasswordInput ref={walletConfirmPassword} id="sign-in-sheet-wallet-confirm-password" autoComplete="new-password" enterKeyHint="go" box="card" hint="dim" ring="bare" />
              </div>
            </div>
            <Button type="submit" disabled={busy} {...OWN_CLASSES} className={`${primaryClass} disabled:opacity-60`} {...HOLD_FIELD_FOCUS}>{t('auth:signInSheet.wallet.resetSubmit')}</Button>
          </form>
        ) : null}

        {step === 'forgot' ? (
          <form className="mt-5 flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); void sendResetLink(); }}>
            <div className={FIELD_GROUP}>
              <div className={FIELD}>
                <label htmlFor="sign-in-sheet-reset-email" className={LABEL}>{t('auth:signInSheet.forgot.label')}</label>
                <input ref={resetField} id="sign-in-sheet-reset-email" type="email" autoComplete="email" inputMode="email" enterKeyHint="send" className={INPUT} {...HANDLE_FIELD} />
              </div>
            </div>
            {resetSent ? (
              <p role="status" data-sign-in-sheet-reset-sent="" className="text-[14px] font-medium text-green-700 dark:text-green-400">{t('auth:signInSheet.forgot.sent')}</p>
            ) : null}
            <button type="submit" disabled={busy} className={`${primaryClass} disabled:opacity-60`} {...HOLD_FIELD_FOCUS}>{busy ? t('auth:signInSheet.forgot.sending') : t('auth:signInSheet.forgot.submit')}</button>
            {/* The way out that needs no password at all (#5259): the email step, with the address carried over. */}
            <button type="button" data-sign-in-sheet-forgot-code="" className={MAIL_BUTTON} onClick={() => { const typed = (resetField.current?.value || '').trim(); if (typed.includes('@')) setEmail(typed.toLowerCase()); toStep('email'); }}>{t('auth:signInSheet.forgot.withCode')}</button>
            {/* Only once a link went: before then nobody has a problem to read about (#5259). */}
            {resetSent ? (
              <p data-sign-in-sheet-reset-support="" className="text-center text-[13px] text-zinc-500 dark:text-zinc-400">{t('auth:signInSheet.forgot.support')}</p>
            ) : null}
          </form>
        ) : null}

        {/* Where an emailed reset link lands (#reset-password/<token>): the new password twice. */}
        {step === 'reset' ? (
          <form className="mt-5 flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); void chooseNewPassword(); }}>
            <div className={FIELD_GROUP}>
              <div className={FIELD}>
                <label htmlFor="sign-in-sheet-new-password" className={LABEL}>{t('auth:signInSheet.reset.passwordLabel')}</label>
                <PasswordInput ref={newPasswordField} id="sign-in-sheet-new-password" name="new-password" required autoComplete="new-password" enterKeyHint="next" onKeyDown={returnWalks(resetStepFields, 0)} box="card" hint="dim" ring="bare" />
              </div>
              <div className={FIELD}>
                <label htmlFor="sign-in-sheet-confirm-password" className={LABEL}>{t('auth:signInSheet.reset.confirmLabel')}</label>
                <PasswordInput ref={confirmPasswordField} id="sign-in-sheet-confirm-password" name="confirm-password" required autoComplete="new-password" enterKeyHint="go" box="card" hint="dim" ring="bare" />
              </div>
            </div>
            <Button type="submit" disabled={busy} {...OWN_CLASSES} className={`${primaryClass} disabled:opacity-60`} {...HOLD_FIELD_FOCUS}>{busy ? t('auth:signInSheet.reset.saving') : t('auth:signInSheet.reset.submit')}</Button>
          </form>
        ) : null}

        {/* An activation code (#register[/<code>]): the code, then the account's username and password, each with its rule under it. */}
        {step === 'register' ? (
          <form className="mt-5 flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); void registerAccount(); }}>
            <div className={FIELD_GROUP}>
              <div className={FIELD}>
                <label htmlFor="sign-in-sheet-reg-code" className={LABEL}>{t('auth:signInSheet.register.codeLabel')}</label>
                <input ref={regCodeField} id="sign-in-sheet-reg-code" name="code" type="text" required autoComplete="off" enterKeyHint="next" defaultValue={route?.code ?? ''} onKeyDown={returnWalks(registerStepFields, 0)} className={`${INPUT} font-mono`} {...HANDLE_FIELD} />
              </div>
              <div className={FIELD}>
                <label htmlFor="sign-in-sheet-reg-username" className={LABEL}>{t('auth:signInSheet.register.usernameLabel')}</label>
                <input
                  ref={regUsernameField}
                  id="sign-in-sheet-reg-username"
                  name="username"
                  type="text"
                  required
                  autoComplete="username"
                  enterKeyHint="next"
                  maxLength={32}
                  aria-describedby="sign-in-sheet-reg-username-public sign-in-sheet-reg-username-hint"
                  aria-invalid={regFieldError?.field === 'username' ? true : undefined}
                  onInput={() => setRegFieldError((f) => (f?.field === 'username' ? null : f))}
                  onKeyDown={returnWalks(registerStepFields, 1)}
                  className={INPUT}
                  {...HANDLE_FIELD}
                />
                {/* Who sees the name, beside where it is chosen (#3575), then the rule, which the server's refusal takes the place of. */}
                <p id="sign-in-sheet-reg-username-public" className={FIELD_HINT}>{t('auth:signInSheet.register.usernamePublic')}</p>
                <p id="sign-in-sheet-reg-username-hint" className={regFieldError?.field === 'username' ? FIELD_HINT_ERROR : FIELD_HINT}>
                  {regFieldError?.field === 'username' ? regFieldError.message : t('auth:signInSheet.register.usernameRule')}
                </p>
              </div>
              <div className={FIELD}>
                <label htmlFor="sign-in-sheet-reg-password" className={LABEL}>{t('auth:signInSheet.register.passwordLabel')}</label>
                <PasswordInput
                  ref={regPasswordField}
                  id="sign-in-sheet-reg-password"
                  name="password"
                  required
                  autoComplete="new-password"
                  enterKeyHint="go"
                  aria-describedby="sign-in-sheet-reg-password-hint"
                  aria-invalid={regFieldError?.field === 'password' ? true : undefined}
                  onInput={() => setRegFieldError((f) => (f?.field === 'password' ? null : f))}
                  box="card"
                  hint="dim"
                  ring="bare"
                />
                <p id="sign-in-sheet-reg-password-hint" className={regFieldError?.field === 'password' ? FIELD_HINT_ERROR : FIELD_HINT}>
                  {regFieldError?.field === 'password' ? regFieldError.message : t('auth:signInSheet.register.passwordRule')}
                </p>
              </div>
            </div>
            <Button type="submit" disabled={busy} {...OWN_CLASSES} className={`${primaryClass} disabled:opacity-60`} {...HOLD_FIELD_FOCUS}>{busy ? t('auth:signInSheet.register.registering') : t('auth:signInSheet.register.submit')}</Button>
            <p className="text-center text-[13px] text-zinc-500 dark:text-zinc-400">
              <RichMessage id="auth:signInSheet.register.haveAccount" components={[
              <Button type="button" data-sign-in-sheet-to-password="" onClick={() => toStep('password')} {...OWN_CLASSES} className="font-medium text-violet-700 dark:text-violet-400 hover:underline" />,
              ]} />
            </p>
          </form>
        ) : null}

        {step === 'account' ? (
          <form className="mt-5 flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); void finishAccount(); }}>
            {needsUsername ? (
              <>
                <div className={FIELD_GROUP}>
                  <div className={FIELD}>
                    <label htmlFor="sign-in-sheet-username" className={LABEL}>{t('auth:signInSheet.account.usernameLabel')}</label>
                    {/* The @ the name wears everywhere else (#5255), outside the field so it is never sent. */}
                    <div className="flex items-baseline">
                      <span aria-hidden="true" className="text-[17px] text-zinc-500 dark:text-zinc-400">@</span>
                      <input ref={usernameField} id="sign-in-sheet-username" defaultValue={suggestedUsername} autoComplete="username" enterKeyHint="go" className={INPUT} onInput={(e) => setHandleDraft(e.currentTarget.value)} aria-describedby="sign-in-sheet-username-check" placeholder={t('auth:signInSheet.usernamePlaceholder')} {...HANDLE_FIELD} />
                    </div>
                  </div>
                </div>
                {/* Whether it is free, live, and the rules, on one line under the field. */}
                <div id="sign-in-sheet-username-check" aria-live="polite" className="flex items-baseline justify-between gap-3 text-[13px]">
                  {handleCheck.state === 'available' ? (
                    <span data-sign-in-sheet-username-check="available" className="font-semibold text-green-700 dark:text-green-400">{t('auth:signInSheet.account.available')}</span>
                  ) : handleCheck.state === 'taken' ? (
                    <span data-sign-in-sheet-username-check="taken" className="text-red-600 dark:text-red-400">{handleCheck.error || t('auth:signInSheet.account.taken')}</span>
                  ) : handleCheck.state === 'checking' ? (
                    <span data-sign-in-sheet-username-check="checking" className="text-zinc-500 dark:text-zinc-400">{t('auth:signInSheet.account.checking')}</span>
                  ) : <span />}
                  <span className="shrink-0 text-zinc-500 dark:text-zinc-400">{t('auth:signInSheet.account.rules')}</span>
                </div>
                {/* How the name will look beside what they suggest and vote on. */}
                {handleDraft.trim() ? (
                  <div data-sign-in-sheet-username-preview="" className="rounded-2xl bg-white px-4 py-3 shadow-[inset_0_0_0_1px_var(--app-sheet-line)] dark:bg-zinc-900">
                    <p className="text-[12px] font-bold uppercase tracking-[0.06em] text-zinc-500 dark:text-zinc-400">{t('auth:signInSheet.account.previewLabel')}</p>
                    <div className="mt-2 flex items-center gap-3">
                      <PersonAvatar name={handleDraft} size={36} aria-hidden="true" />
                      <div className="min-w-0">
                        <p className="truncate text-[15px] font-[650] text-zinc-900 dark:text-zinc-100">@{handleDraft.trim()}</p>
                        <p className="text-[13px] text-zinc-500 dark:text-zinc-400">{t('auth:signInSheet.account.previewLine')}</p>
                      </div>
                    </div>
                  </div>
                ) : null}
                <SignupOptIn id="sign-in-sheet-news-email" kind="email" checked={newsByEmail} onChange={setNewsByEmail} />
              </>
            ) : null}
            <button type="submit" disabled={busy} className={`${primaryClass} disabled:opacity-60`} {...HOLD_FIELD_FOCUS}>{busy ? <><FinishingSpinner />{t('auth:signInSheet.account.finishing')}</> : needsUsername ? t('auth:signInSheet.account.create') : t('auth:signInSheet.account.submit')}</button>
            {/* No password here (#4891): how they sign in, and where a password is added, under the button (#5255) so the field's own line is free for what is wrong with it. */}
            <p data-sign-in-sheet-code-note="" className="text-[13px] text-zinc-500 dark:text-zinc-400">{t('auth:signInSheet.account.codeNote')}</p>
            {/* QA 2026-09-24 Q12: a new account that will wait hears it here, before the waiting room. */}
            {waitlisted ? (
              <p data-sign-in-sheet-waitlist-note="" className="text-[13px] text-zinc-500 dark:text-zinc-400">{t('auth:signInSheet.account.waitlistNote')}</p>
            ) : null}
          </form>
        ) : null}

        {error ? (
          <div role="alert" className="mt-3 text-[14px] text-red-600 dark:text-red-400">
            {error}
            <NativeLoginDetailsLink details={details} />
          </div>
        ) : null}
        <SessionConfirmationNotice completion={completion} />

        {/* The landing's sheets: on to the email, for an account made before.
            An invite's phone step has no line here: every other way, and
            "Already on Homeroom? Sign in", are one tap back on the first screen. */}
        {step === 'phone' && !phone ? (
          <p className="mt-4 text-center text-[13px] text-zinc-500 dark:text-zinc-400">
            <RichMessage id="auth:signInSheet.phone.haveAccount" components={[
            <a
              href="#login"
              data-sign-in-sheet-to-email=""
              onClick={(e) => { e.preventDefault(); setError(null); setDetails(null); setStep('email'); }}
              className="font-medium text-violet-700 dark:text-violet-400 hover:underline"
            />,
              ]} />
          </p>
        ) : null}
        {/* The first step's terms sit in its group (above); every later step that can make an account keeps them here. */}
        {step === 'choose' || step === 'email' || !stepSaysTerms(step) ? null : (
          <TermsNotice className="mt-3" recaptcha={recaptchaInUse ? RECAPTCHA_LINE : null} />
        )}
      </div>
    </div>
  );
}
