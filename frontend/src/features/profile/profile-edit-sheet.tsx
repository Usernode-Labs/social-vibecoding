/**
 * `#profile-edit-sheet` — the editable profile's card (#982), as React
 * (#1191 slice 6, conversion 1), rebuilt as inset-grouped sections (#1285).
 *
 * It is NOT one of the static-modal dialogs, so it does not go through
 * `useDialog`: there is no root in the shipped markup whose card gets lifted.
 * It is created on demand and presented by the Sheet (lib/sheet.ts) as the
 * kit's modal, the same lift the dialogs use, which owns the roll-back when
 * the kit refuses, the backdrop, Escape, Back and focus.
 *
 * ── Why the kit MODAL and not the kit bottom sheet (#1285) ────────────
 *
 * This was `kind: 'sheet'` until #1285, and the reporter's screenshot is what
 * that cost. `app.css`'s `.platform-sheet-adopted` writes `display: flex
 * !important` and NO `flex-direction` — correct for the three surfaces it was
 * written for (`ANCHORED_PANEL_CLASS`, the dev-console root), because each
 * carries `flex flex-col` in its own class string and the `!important` only
 * re-asserts what they had. This panel's class string was `px-4 pb-5`, so it
 * became a ROW: heading, photo group, four fields, the username block, both
 * error slots, Save and Cancel laid out side by side, Save stretched to the
 * full height and Cancel pushed off-screen.
 *
 * `flex flex-col` (below, in the card's constant class) is the one-line half of
 * the fix. The other half is the surface: `.platform-sheet-adopted` also pins
 * `max-height: 70vh` and `.un-sheet` sets `touch-action: none` with pointer
 * handlers on the whole sheet and no scroller detection, so an inner
 * `overflow-y-auto` would be dismissed by the drag that tried to scroll it.
 * `.un-modal` is a real keyboard-aware scroller (`overflow-y: auto`,
 * `max-height: calc(100dvh - 32px - insets - kb)`), which is what a form this
 * tall needs. #915 moved the hamburger drawer sheet→panel for the same reason.
 *
 * Three constraints, all from the lift:
 *
 * - **`className` on the root AND the card is a constant.** The kit lift
 *   writes `platform-modal-adopted` onto the root and `platform-modal-card`
 *   onto the card, and React writes the whole attribute when the prop changes,
 *   so a re-render with a computed class string would silently drop either one
 *   mid-presentation.
 * - **The card is restored before React unmounts it.** The kit has physically
 *   reparented it; the Sheet's layout-effect cleanup runs before React
 *   detaches the node, so bringing it home there is what stops a
 *   `NotFoundError` on close, and it leaves a snapshot in the kit's shell for
 *   the exit, which otherwise faded out an empty box where the card had been.
 * - **The root is the flagged node, the card is the lifted one.** Exactly the
 *   dialogs' split (lib/static-modal.ts): `.platform-modal-adopted` is
 *   `display: none !important`, so it cannot go on the node the kit is
 *   showing. The root is also where the no-kit card chrome lives — while
 *   adopted it is hidden, so that chrome costs nothing.
 *
 * The Sheet's `home: 'placeholder'` because the card's home is inside the root inside
 * `#profile-root`, which is the no-kit presentation the legacy code fell back
 * to (`root.insertBefore(panel, root.firstChild)`) so the editor is never
 * unreachable.
 *
 * ── Why the rows are the kit's inset-grouped vocabulary ───────────────
 *
 * `.un-group` / `.un-group-header` / `.un-group-row` come from native.css, the
 * same stylesheet the switches in features/settings/sections/alerts.tsx reach
 * into. Two rules they impose:
 *
 *   * **No Tailwind `bg-*` on a `.un-group` element.** `tailwind.css` loads
 *     AFTER `native.css`, so a utility would beat `var(--un-group-bg)` — which
 *     is the token that makes the card read as raised against the modal's
 *     `--un-sheet-bg`.
 *   * **`.un-group` is `overflow: hidden`,** which clips an outward
 *     `focus:ring-2` box-shadow. The row fields therefore run `ring={false}`
 *     and the focus cue is a `focus-within:` background tint on the ROW — a
 *     background is not clipped.
 *
 * Rows carry `px-4` on purpose: the hairline pseudo-element is drawn at
 * `left: 16px`, and `.un-group-header`'s own `padding: 0 16px 7px` puts the
 * section heading on that same line.
 *
 * The form's field values live here, in component state, seeded from the
 * session user. Everything that decides what a value MEANS — the byte budget,
 * the downscale, the save order, the per-field server messages — is in
 * ./profile.js.
 *
 * ── "Public page" is here now ─────────────────────────────────────────
 *
 * The opt-in public profile's controls (#582) were a card of their own on the
 * Me screen, second only to the identity card. The prototype's Me has no room
 * for them — its card carries one action, Edit — and they are about exactly
 * what this sheet edits: whether the name, photo and bio above are visible to
 * people who are not signed in. So they are a group of this sheet, with the
 * same status line. They act IMMEDIATELY, as they always did (the switch is a
 * PATCH of its own, not part of Save). #2787 folded them into one switch row —
 * see PublicPage below.
 *
 * ── A new photo is positioned before it is used (#3525) ───────────────
 *
 * Change photo used to stage the file's centred square the moment it was
 * picked. Now a picked file opens "Position your photo"
 * (./avatar-crop-dialog.tsx) over this card, and nothing is staged until its
 * Use photo. The Photo row's second line says where a photo change stands:
 * before a pick, that you choose the part that shows; after Use photo or
 * Remove photo, that it waits for Save. The step renders as the last child of
 * the root and this card is `inert` while it is up; the dialog's header says
 * why both.
 *
 * ── The Photo group leads with the picture, and offers two ways to one (#7525)
 *
 * The group opens on the picture itself, large and centred, with the note
 * that says where a change stands under it. Then its three actions, each a
 * row with its glyph: Upload a photo (the file picker, then "Position your
 * photo"), Make an avatar ("Make your avatar", ./avatar-builder-dialog.tsx,
 * which picks one of Homeroom's illustrated portraits on a brand colour) and
 * Remove photo. A made avatar is staged the way a positioned photo is, so
 * Save, Remove photo and the note treat the two alike. The builder opens on
 * the last design made in this tab, else on one seeded from the username.
 */

import { useEffect, useRef, useState, type ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import { PersonAvatar } from '@/components/ui/feed';
import { Input } from '@/components/ui/input';
import { ChevronDownIcon, DraftTrashIcon, FaceSmileIcon, PhotoIcon } from '@/components/ui/icons';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { RichMessage, useMessages } from '../../lib/i18n/react';
import { t as translate } from '../../lib/i18n/runtime';
import { useIsomorphicLayoutEffect } from '../../lib/legacy-dom';
import { returnKeyHandler } from '../../lib/return-to-next';
import { useSheet } from '../../lib/sheet';
import type { CropRect } from './avatar-crop';
import { avatarPng, designFromSeed, seedOf, type AvatarDesign } from './avatar-builder';
import { AvatarBuilderDialog } from './avatar-builder-dialog';
import { AvatarCropDialog, type CropSource } from './avatar-crop-dialog';
import { bannerKey, PROFILE_BANNERS, type ProfileBanner } from './banners';
import { cleanDisplayName, displayNameProblem } from './display-name';
import { Profile } from './profile.js';
import { PublicProfileCard } from './public-profile-card';

/**
 * The no-kit card chrome, on the node the kit flags rather than the node it
 * lifts. Constant: `platform-modal-adopted` is written here through classList.
 */
const ROOT_CLASS = 'rounded-2xl bg-white dark:bg-zinc-900 mb-5';

/**
 * The lifted card. Constant for the same reason (`platform-modal-card` lands
 * here), and `flex flex-col` is the #1285 regression guard: nothing about this
 * card's layout may depend on what an adopted-class `display` happens to be.
 * Its padding is zeroed by `.un-modal .platform-modal-card` while adopted, so
 * `px-4 pb-5` only draws in the fallback.
 */
const CARD_CLASS = 'flex flex-col px-4 pb-5';

/** A group row's shared geometry. `px-4` is load-bearing — see the note above. */
const ROW_CLASS = 'un-group-row px-4 py-2 focus-within:bg-violet-50 dark:focus-within:bg-violet-950/40';
/** A row that is itself the tappable control. */
const ROW_ACTION_CLASS = 'un-group-row flex items-center w-full px-4 min-h-[44px] text-sm font-medium';

const ROW_LABEL_CLASS = 'text-sm font-normal text-zinc-900 dark:text-zinc-100';
const FOOTNOTE_CLASS = 'px-4 mt-1.5 text-xs text-zinc-500 dark:text-zinc-400';
const COUNTER_CLASS = 'text-xs text-zinc-500 tabular-nums dark:text-zinc-400';

/**
 * The Photo row's second line: what choosing does, and then where a change
 * stands, because nothing about a staged photo is saved until Save (#3525).
 */
/**
 * The last avatar made in this tab, so the builder reopens on it after Use
 * avatar and a change of mind. Kept per username: another account signing in
 * on the same tab starts from its own.
 */
let lastDesign: { username: string; design: AvatarDesign } | null = null;

function photoNote(pending: 'new' | 'removed' | null): string {
  if (pending === 'new') return translate('profile:edit.photo.noteNew');
  if (pending === 'removed') return translate('profile:edit.photo.noteRemoved');
  return translate('profile:edit.photo.note');
}

/** A banner's name, under its swatch (#7367). Whole literals, one per key. */
function bannerName(key: ProfileBanner): string {
  switch (key) {
    case 'dawn': return translate('profile:edit.banner.dawn');
    case 'meadow': return translate('profile:edit.banner.meadow');
    case 'sun': return translate('profile:edit.banner.sun');
    case 'sea': return translate('profile:edit.banner.sea');
    case 'spring': return translate('profile:edit.banner.spring');
    default: return translate('profile:edit.banner.sky');
  }
}

/** The section heading + card pair every group is made of. */
function Group({ title, children }: { title: string; children?: ReactNode }): ReactNode {
  return (
    <>
      <div className="un-group-header">{title}</div>
      <div className="un-group">{children}</div>
    </>
  );
}

/**
 * The slot the save path pins a server-side message into. Always rendered, so
 * the message appears without moving anything: same contract the retired
 * per-field `<p>` had.
 */
function FieldError({ message }: { message?: string | null }): ReactNode {
  return (
    <p className={message ? 'px-4 mt-1.5 text-xs text-red-700 dark:text-red-400' : 'px-4 mt-1.5 text-xs text-red-700 hidden dark:text-red-400'}>
      {message || ''}
    </p>
  );
}

/**
 * The public page's controls (#582), as a group of this sheet. `controls` is
 * ./profile-store.js's publicControlsView; null while
 * GET /api/me/public-profile has not answered, and then the group is not drawn
 * at all rather than drawn wrong.
 *
 * ── Why one switch and not five rows (#2787) ──────────────────────────
 *
 * This used to be a Visibility row, then Publish / Preview / Open / Copy link
 * as four tappable rows, then a four-line footnote listing every field the
 * page does and does not include — the tallest group of the sheet on a phone,
 * for a setting most people never change, and it never said what "publish"
 * meant. Now:
 *
 *   * ONE switch row, "Public profile", whose second line says in plain words
 *     what the state means (`id="public-profile-visibility"` keeps carrying
 *     it). The switch keeps `id="public-profile-publish"` and still calls the
 *     same immediate PATCH.
 *   * Open / Copy link only while the page is actually live: on a private
 *     profile the link leads nowhere for anyone else.
 *   * "What's on it" is a disclosure row. The field list and the preview card
 *     live behind it, driven by the store's existing `previewOpen`.
 */
function PublicPage({ controls, status, publishing, previewOpen }: {
  controls: any;
  status: string;
  publishing: boolean;
  previewOpen: boolean;
}): ReactNode {
  const published = !!controls.published;
  const t = useMessages('profile');
  return (
    <section id="public-profile-controls" className="mb-4">
      <Group title={t('profile:edit.public.group')}>
        <label
          htmlFor="public-profile-publish"
          className="un-group-row flex items-center gap-3 px-4 py-2 min-h-[44px] cursor-pointer select-none"
        >
          <span className="flex-1 min-w-0">
            <span className={`block ${ROW_LABEL_CLASS}`}>{t('profile:edit.public.label')}</span>
            <span id="public-profile-visibility" className={`block text-xs ${controls.visibilityClass}`}>
              {controls.visibility}
            </span>
          </span>
          <Switch
            id="public-profile-publish"
            className="shrink-0 disabled:opacity-60"
            aria-describedby="public-profile-visibility"
            checked={published}
            disabled={publishing}
            onChange={() => { void Profile._setPublished(!published); }}
          />
        </label>
        {published ? (
          <a
            href={controls.openHref}
            className={`${ROW_ACTION_CLASS} text-violet-700 dark:text-violet-400`}
            onClick={() => Profile._dismissSheet()}
          >
            {t('profile:edit.public.open')}
          </a>
        ) : null}
        {published ? (
          <button
            type="button"
            className={`${ROW_ACTION_CLASS} text-violet-700 dark:text-violet-400`}
            onClick={() => { void Profile.copyPublicLink(controls.openHref); }}
          >
            {t('profile:edit.public.copy')}
          </button>
        ) : null}
        <button
          id="public-profile-preview-toggle"
          type="button"
          aria-expanded={previewOpen}
          aria-controls="public-profile-preview"
          className={`${ROW_ACTION_CLASS} gap-3 text-zinc-900 dark:text-zinc-100`}
          onClick={() => Profile.togglePreview()}
        >
          <span className="flex-1 text-start font-normal">{t('profile:edit.public.whatsOnIt')}</span>
          <ChevronDownIcon
            aria-hidden="true"
            className={previewOpen
              ? 'w-4 h-4 shrink-0 text-zinc-500 dark:text-zinc-400 rotate-180 transition-transform'
              : 'w-4 h-4 shrink-0 text-zinc-500 dark:text-zinc-400 transition-transform'}
          />
        </button>
      </Group>
      {controls.moderationDisabled ? (
        <p className="px-4 mt-1.5 text-xs text-red-700 dark:text-red-400">
          {t('profile:edit.public.moderationNote')}
        </p>
      ) : null}
      <p className={status ? FOOTNOTE_CLASS : 'px-4 text-xs text-zinc-500 dark:text-zinc-400'} role="status" aria-live="polite">{status}</p>
      <div id="public-profile-preview" className={previewOpen ? 'mt-3' : 'hidden mt-3'}>
        {previewOpen ? (
          <>
            <p className="px-4 mb-3 text-xs text-zinc-500 dark:text-zinc-400">
              {t('profile:edit.public.previewNote')}
            </p>
            <PublicProfileCard profile={controls.profile} allowReport={false} />
          </>
        ) : null}
      </div>
    </section>
  );
}

export function ProfileEditSheet({
  avatarUrl,
  username,
  publicControls = null,
  publicStatus = '',
  publishing = false,
  previewOpen = false,
  cropSource = null,
  pendingPhoto = null,
}: {
  avatarUrl: string | null;
  /** Whose picture: their username, which picks its letter and colour. */
  username: string | null;
  publicControls?: any;
  publicStatus?: string;
  publishing?: boolean;
  previewOpen?: boolean;
  /** The chosen photo while "Position your photo" is up (#3525). */
  cropSource?: CropSource | null;
  /** A staged photo change that Save has not written yet. */
  pendingPhoto?: 'new' | 'removed' | null;
}): ReactNode {
  const t = useMessages('profile');
  const user = (Profile as unknown as { _user(): Record<string, unknown> })._user();
  const links = (user.links || {}) as Record<string, string>;

  // Lifted into the kit's modal while it is mounted (lib/sheet.ts). The
  // backdrop, Escape and Back are a dismissal, not a decision, so what was
  // typed is kept for the next open.
  const { rootRef, panelRef } = useSheet({
    kind: 'modal',
    onClose: () => Profile._dismissSheet({ keepDraft: true }),
  });
  const fileRef = useRef<HTMLInputElement | null>(null);
  const chooseRef = useRef<HTMLButtonElement | null>(null);

  // What Back left behind the last time, if anything (QA 2026-09-24 Q16):
  // see Profile._draft. Taken once, by the opening render.
  const [draft] = useState(() => (Profile as unknown as {
    takeDraft?: () => { displayName: string; bio: string } | null;
  }).takeDraft?.() ?? null);
  const [name, setName] = useState(draft ? draft.displayName : String(user.displayName || ''));
  const [bio, setBio] = useState(draft ? draft.bio : String(user.bio || ''));

  // The fields as they stand, for Profile._dismissSheet to keep when the card
  // closes by Back rather than by a decision.
  const fields = useRef({ displayName: name, bio });
  fields.current = { displayName: name, bio };
  useIsomorphicLayoutEffect(() => {
    const host = Profile as unknown as { _draftSource: null | (() => { displayName: string; bio: string }) };
    const read = () => ({ ...fields.current });
    host._draftSource = read;
    return () => {
      if (host._draftSource === read) host._draftSource = null;
    };
  }, []);
  // #7367: the band at the head of the profile. Picked here, written by Save.
  const savedBanner = bannerKey(user.banner);
  const [banner, setBanner] = useState<ProfileBanner>(savedBanner);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // A generated picture is not a photo to remove; only a real upload is (#7135).
  const [showRemove, setShowRemove] = useState(!!user.hasPhoto);
  // "Make your avatar" is up. Local: unlike a chosen file there is nothing to
  // decode or release, and closing the editor unmounts it with the card.
  const [building, setBuilding] = useState(false);
  const makeRef = useRef<HTMLButtonElement | null>(null);
  const [builderSeed] = useState(() => (Date.now() & 0x7fffffff));

  // A name the tidying would change counts as a change (#7281), as does a
  // trimmed bio, so a stored "iqiyi." can be saved as "iqiyi" straight away.
  const dirty = cleanDisplayName(name) !== String(user.displayName || '')
    || bio.trim() !== String(user.bio || '')
    || banner !== savedBanner
    || pendingPhoto === 'new' || pendingPhoto === 'removed';

  // The staged photo's object URL is revoked by Profile._clearPendingAvatar;
  // closing the card any other way (route change, a second showEditSheet) goes
  // through _dismissSheet, which calls it. So there is nothing for this
  // component to tear down beyond the kit adoption above.

  // While the positioning step is up this card is `inert` (see the dialog's
  // header), which takes focus off anything inside it. When the step closes,
  // focus comes back to Change photo, where the viewer left it.
  const cropping = !!cropSource;
  const wasCropping = useRef(cropping);
  useEffect(() => {
    if (wasCropping.current && !cropping) chooseRef.current?.focus({ preventScroll: true });
    wasCropping.current = cropping;
  }, [cropping]);
  // The same for the avatar step, back to Make an avatar.
  const wasBuilding = useRef(building);
  useEffect(() => {
    if (wasBuilding.current && !building) makeRef.current?.focus({ preventScroll: true });
    wasBuilding.current = building;
  }, [building]);

  const ownName = String(user.username || username || '');
  const initialDesign = (): AvatarDesign => (lastDesign && lastDesign.username === ownName
    ? lastDesign.design
    : designFromSeed(seedOf(ownName)));

  // Use avatar: the drawing becomes a PNG and is staged like a photo.
  const onAvatarUse = async (design: AvatarDesign): Promise<void> => {
    setPhotoError(null);
    lastDesign = { username: ownName, design };
    try {
      const blob = await avatarPng(design, Profile.AVATAR_MAX_PX);
      Profile._stageBlob(blob);
      setShowRemove(true);
    } catch {
      setPhotoError(t('profile:avatar.failed'));
    }
    setBuilding(false);
  };

  const photoFailed = (err: unknown): void => {
    setPhotoError((err instanceof Error && err.message)
      || t('profile:edit.photo.unusable'));
  };

  // A picked file opens the positioning step; nothing is staged yet (#3525).
  const onFile = async (): Promise<void> => {
    const input = fileRef.current;
    const chosen = input && input.files && input.files[0];
    if (input) input.value = '';
    if (!chosen) return;
    setPhotoError(null);
    try {
      await Profile.beginAvatarCrop(chosen);
    } catch (err) {
      photoFailed(err);
    }
  };

  // Use photo: the square the viewer chose is cut, downscaled and staged.
  const onCropAccept = async (crop: CropRect): Promise<void> => {
    setPhotoError(null);
    try {
      if (await Profile.acceptAvatarCrop(crop)) setShowRemove(true);
    } catch (err) {
      photoFailed(err);
    }
  };

  const onSave = async (): Promise<void> => {
    if (saving || !dirty) return;
    const cleaned = cleanDisplayName(name);
    const problem = displayNameProblem(cleaned, Profile.MAX_DISPLAY_NAME);
    if (problem) {
      setFormError(null);
      setFieldErrors({
        displayName: problem === 'lineBreaks'
          ? t('profile:edit.name.lineBreaks')
          : t('profile:edit.name.tooLong', { count: Profile.MAX_DISPLAY_NAME }),
      });
      return;
    }
    setSaving(true);
    setFormError(null);
    setFieldErrors({});
    setName(cleaned);
    const result = await Profile._save({
      displayName: cleaned, bio, banner,
    });
    if (result.ok) return;
    if (result.fieldErrors) setFieldErrors(result.fieldErrors);
    else setFormError(result.error || t('profile:edit.saveFailed'));
    setSaving(false);
  };

  return (
    <div id="profile-edit-root" ref={rootRef} className={ROOT_CLASS}>
      {/* Return in the name goes on to the bio, where it is a new line
          (#3907: the iOS keyboard's chevrons are gone). */}
      <div id="profile-edit-sheet" ref={panelRef} className={CARD_CLASS} inert={cropping || building} onKeyDown={returnKeyHandler()}>
        <div className="text-lg font-bold pt-3 pb-4">{t('profile:edit.title')}</div>

        {/*
            The file input lives OUTSIDE .un-group on purpose: it is a real
            child wherever it sits, and a non-row child between two rows breaks
            the `.un-group-row + .un-group-row` hairline.
        */}
        <input
          id="profile-edit-file"
          ref={fileRef}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          className="hidden"
          onChange={() => { void onFile(); }}
        />

        <section className="mb-4">
          <Group title={t('profile:edit.photo.group')}>
            <div className="un-group-row flex flex-col items-center gap-2 px-4 pt-5 pb-4 text-center">
              <div id="profile-edit-preview" className="shrink-0">
                <PersonAvatar name={username} src={avatarUrl} size={80} aria-hidden="true" />
              </div>
              <div className={`${ROW_LABEL_CLASS} font-medium`}>{t('profile:edit.photo.label')}</div>
              <p id="profile-edit-photo-note" className="max-w-xs text-xs text-zinc-500 dark:text-zinc-400" aria-live="polite">
                {photoNote(pendingPhoto)}
              </p>
            </div>
            <button
              id="profile-edit-choose"
              ref={chooseRef}
              className={`${ROW_ACTION_CLASS} gap-3 text-violet-700 dark:text-violet-400`}
              onClick={() => fileRef.current?.click()}
            >
              <PhotoIcon aria-hidden="true" className="w-5 h-5 shrink-0" />
              {t('profile:edit.photo.change')}
            </button>
            <button
              id="profile-edit-make"
              ref={makeRef}
              className={`${ROW_ACTION_CLASS} gap-3 text-violet-700 dark:text-violet-400`}
              onClick={() => { setPhotoError(null); setBuilding(true); }}
            >
              <FaceSmileIcon aria-hidden="true" className="w-5 h-5 shrink-0" />
              {t('profile:edit.photo.make')}
            </button>
            <button
              id="profile-edit-remove"
              className={
                showRemove
                  ? `${ROW_ACTION_CLASS} gap-3 text-red-700 dark:text-red-400`
                  : `${ROW_ACTION_CLASS} gap-3 text-red-700 dark:text-red-400 hidden`
              }
              onClick={() => { Profile.stageAvatarRemoval(); setShowRemove(false); }}
            >
              <DraftTrashIcon aria-hidden="true" className="w-5 h-5 shrink-0" />
              {t('profile:edit.photo.remove')}
            </button>
          </Group>
          <p
            id="profile-edit-photo-error"
            className={photoError
              ? 'px-4 mt-1.5 text-xs text-red-700 dark:text-red-400'
              : 'px-4 mt-1.5 text-xs text-red-700 hidden dark:text-red-400'}
          >
            {photoError || ''}
          </p>
        </section>

        {/* #7367: the banner, beside the picture it sits behind. One of
            Homeroom's own bands (./banners.ts), each drawn by app.css from
            its key; a press picks it and Save writes it with the rest. */}
        <section className="mb-4">
          <Group title={t('profile:edit.banner.group')}>
            <div
              id="profile-edit-banner"
              role="group"
              aria-label={t('profile:edit.banner.group')}
              className="un-group-row grid grid-cols-3 gap-x-3 gap-y-2 px-4 py-3"
            >
              {PROFILE_BANNERS.map((key) => (
                <button
                  key={key}
                  type="button"
                  className="profile-banner-pick"
                  aria-pressed={banner === key}
                  onClick={() => setBanner(key)}
                >
                  <span className="profile-banner-swatch" data-profile-banner={key} aria-hidden="true" />
                  <span className="block mt-1 text-xs text-zinc-700 dark:text-zinc-300">{bannerName(key)}</span>
                </button>
              ))}
            </div>
          </Group>
          <p className={FOOTNOTE_CLASS}>{t('profile:edit.banner.note')}</p>
        </section>

        <section className="mb-4">
          <Group title={t('profile:edit.name.group')}>
            <div className={ROW_CLASS}>
              <div className="flex items-baseline gap-2">
                <Label htmlFor="profile-edit-name" className={`${ROW_LABEL_CLASS} flex-1`}>
                  {t('profile:edit.name.label')}
                </Label>
                <span className={COUNTER_CLASS}>
                  {`${name.length}/${Profile.MAX_DISPLAY_NAME}`}
                </span>
              </div>
              <Input
                id="profile-edit-name"
                type="text"
                enterKeyHint="next"
                box="groupRow"
                ring={false}
                value={name}
                maxLength={Profile.MAX_DISPLAY_NAME}
                onChange={(e) => setName(e.target.value)}
                onBlur={() => setName(cleanDisplayName(name))}
              />
            </div>
          </Group>
          <p className={FOOTNOTE_CLASS}>
            {t('profile:edit.name.note')} {t('profile:edit.name.tidyNote')}
          </p>
          <FieldError message={fieldErrors.displayName} />
        </section>

        <section className="mb-4">
          <Group title={t('profile:edit.about.group')}>
            <div className={ROW_CLASS}>
              <div className="flex items-baseline gap-2">
                <Label htmlFor="profile-edit-bio" className={`${ROW_LABEL_CLASS} flex-1`}>
                  {t('profile:edit.about.bio')}
                </Label>
                <span className={COUNTER_CLASS}>
                  {`${bio.length}/${Profile.MAX_BIO}`}
                </span>
              </div>
              <Textarea
                id="profile-edit-bio"
                rows={3}
                box="groupRow"
                ring={false}
                // Overnight audit D10: focusing or typing scrolled the field's
                // own top to the sheet's edge, so "Bio" and its count went
                // under it. The margin keeps the label row in view.
                className="resize-none scroll-mt-8"
                value={bio}
                maxLength={Profile.MAX_BIO}
                placeholder={t('profile:edit.about.placeholder')}
                onChange={(e) => setBio(e.target.value)}
              />
            </div>
          </Group>
          <FieldError message={fieldErrors.bio} />
        </section>

        {publicControls ? (
          <PublicPage
            controls={publicControls}
            status={publicStatus}
            publishing={publishing}
            previewOpen={previewOpen}
          />
        ) : null}

        <section className="mb-4">
          <Group title={t('profile:edit.social.group')}>
            <div id="profile-edit-github" className="un-group-row flex items-center gap-3 px-4 min-h-[44px]">
              <span className={`${ROW_LABEL_CLASS} flex-1 min-w-0`}>GitHub</span>
              {links.github ? (
                <span className="text-end min-w-0">
                  <span className="inline-flex rounded-full bg-emerald-500/10 px-2 py-0.5 text-[0.65rem] font-medium text-emerald-700 dark:text-emerald-400">
                    {t('profile:edit.social.verified')}
                  </span>
                  <span className="block text-xs text-zinc-500 dark:text-zinc-400 truncate">
                    {String(links.github)}
                  </span>
                </span>
              ) : (
                <span className="text-xs text-zinc-500 dark:text-zinc-400">{t('profile:edit.social.notShown')}</span>
              )}
            </div>
            <div id="profile-edit-x" className="un-group-row flex items-center gap-3 px-4 min-h-[44px]">
              <span className={`${ROW_LABEL_CLASS} flex-1 min-w-0`}>X</span>
              {links.x ? (
                <span className="text-end min-w-0">
                  <span className="inline-flex rounded-full bg-emerald-500/10 px-2 py-0.5 text-[0.65rem] font-medium text-emerald-700 dark:text-emerald-400">
                    {t('profile:edit.social.verified')}
                  </span>
                  <span className="block text-xs text-zinc-500 dark:text-zinc-400 truncate">
                    {`@${String(links.x)}`}
                  </span>
                </span>
              ) : (
                <span className="text-xs text-zinc-500 dark:text-zinc-400">{t('profile:edit.social.notShown')}</span>
              )}
            </div>
            <a
              href="#settings/linked-accounts"
              className={`${ROW_ACTION_CLASS} text-violet-700 dark:text-violet-400`}
              onClick={() => Profile._dismissSheet()}
            >
              {t('profile:edit.social.manage')}
            </a>
          </Group>
          <p className={FOOTNOTE_CLASS}>
            {t('profile:edit.social.note')}
          </p>
        </section>

        {/*
            The username is not editable HERE. It is the sign-in identifier, so
            changing it needs the current password — a credential prompt
            has no business in a sheet that also edits a bio, and the rename has
            its own cooldown and confirmation copy. It lives in
            Settings -> Username (features/settings/sections/username.tsx).

            Still shown read-only, and still WITH the reason: a greyed-out field
            with no explanation reads as a bug. The footnote is now a route, not
            a refusal.
        */}
        <section className="mb-4">
          <Group title={t('profile:edit.username.group')}>
            <div className="un-group-row flex items-center gap-3 px-4 min-h-[44px]">
              <Label htmlFor="profile-edit-username" className={`${ROW_LABEL_CLASS} shrink-0`}>
                {t('profile:edit.username.label')}
              </Label>
              <Input
                id="profile-edit-username"
                type="text"
                box="groupRow"
                ring={false}
                width="flex"
                className="text-end text-zinc-500 dark:text-zinc-500 cursor-not-allowed"
                value={user.username ? `@${user.username}` : ''}
                readOnly
                disabled
              />
            </div>
          </Group>
          <p className={FOOTNOTE_CLASS}>
            <RichMessage
              id="profile:edit.username.note"
              components={[<a href="#settings/username" className="text-violet-700 hover:text-violet-400 dark:text-violet-400" />]}
            />
          </p>
        </section>

        <section className="mb-4">
          <Group title={t('profile:edit.email.group')}>
            <a href="#settings/email" className={ROW_ACTION_CLASS} onClick={() => Profile._dismissSheet()}>
              {t('profile:edit.email.link')}
            </a>
          </Group>
          <p className={FOOTNOTE_CLASS}>{t('profile:edit.email.note')}</p>
        </section>

        <p
          id="profile-edit-error"
          className={formError ? 'text-sm text-red-700 mb-2 dark:text-red-400' : 'text-sm text-red-700 mb-2 hidden dark:text-red-400'}
        >
          {formError || ''}
        </p>

        <Button
          id="profile-edit-save"
          layout="tapFull"
          variant="tapPrimary"
          size="none"
          ink="solidText"
          className="disabled:opacity-60"
          disabled={saving || !dirty}
          onClick={() => { void onSave(); }}
        >
          {t('core:common.save')}
        </Button>
        <button
          className="w-full px-4 py-2 mt-2 text-sm text-zinc-500 dark:text-zinc-400"
          onClick={() => Profile._dismissSheet()}
        >
          {t('core:common.cancel')}
        </button>
      </div>
      {/*
          LAST, after the card: the card has been lifted into the kit and a
          comment holds its place, so a sibling rendered before it would be
          inserted against a node that is not there. Keyed by the photo, so a
          second pick starts from its own centred square.
      */}
      {cropSource ? (
        <AvatarCropDialog
          key={cropSource.url}
          source={cropSource}
          onAccept={onCropAccept}
          onCancel={() => Profile.cancelAvatarCrop()}
        />
      ) : null}
      {building && !cropSource ? (
        <AvatarBuilderDialog
          initial={initialDesign()}
          seed={builderSeed}
          onUse={onAvatarUse}
          onCancel={() => setBuilding(false)}
        />
      ) : null}
    </div>
  );
}
