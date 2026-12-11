/**
 * Members, approvers & governance dialog (#members-modal).
 *
 * Sections are shown and hidden per viewer: member list + invite typeahead
 * for collab-private apps, proposal-approval governance, the app-admins
 * roster and the approvers roster. App access lives in App settings.
 *
 * Markup extracted verbatim from Shell.tsx by #1078 chunk A; #1078 chunk I
 * gave it a lifecycle. The render output is still byte-identical to what the
 * shell shipped — same ids, same class strings, same `hidden` semantics, same
 * data-* attributes — and tests/baselines/shell-markup.json plus the
 * image-prerendered public/index.html are the proof.
 *
 * ── What this island owns, and what it does not ───────────────────────
 *
 * It owns the dialog's LIFECYCLE: `open`/`close`, the reveal, the kit lift
 * (`useStaticModal`), the backdrop-dismiss rule and the ghost-click guard —
 * everything `useDialog` provides. It does NOT own anything inside the card.
 *
 * That split is deliberate and it is why the returned tree is CONSTANT: no
 * interpolated state anywhere below the root, so React renders these nodes
 * once at hydration and never reconciles them again. The interior belongs to
 * members-controller.js, which was moved here from public/js/app-view.js in
 * this same chunk and still paints its rosters with `innerHTML` and rebinds
 * its pills with the cloneNode-swap idiom. Converting those ~1,200 lines is a
 * chunk of its own; the header comment on members-controller.js explains why
 * in full. One owner per node is the invariant, and this arrangement keeps it
 * — the same way #admin-section-content and the app-secrets island do.
 */

import { Button } from '@/components/ui/button';
import { DialogCard, DialogRoot } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';

import { useMessages } from '../../lib/i18n/react';
import { useIsomorphicLayoutEffect } from '../../lib/legacy-dom';
import { ControllerText } from './controller-text';
import { init as initMembers, MembersDialog as Members } from './members-controller';
import { useDialog } from './use-dialog';

export function MembersDialog() {
  // Text only React writes follows the language here. The title, which the
  // controller rewrites per app, starts from <ControllerText>; the controls
  // the controller replaces with clones are relabelled by it
  // (`_paintStaticLabels`).
  const t = useMessages('dialogs');
  const dialog = useDialog('members', {
    onOpen: () => { void Members._load(); },
    onClose: () => Members._reset(),
  });

  // Publishes the block onto window.AppView and takes over
  // AppView.openMembersModal. A layout effect, not DOMContentLoaded: the
  // bundle is a deferred module, so that event may already have fired.
  useIsomorphicLayoutEffect(() => { initMembers(); }, []);

  return (
    <DialogRoot
      id="members-modal"
      ref={dialog.rootRef}
      {...dialog.backdropProps}
    >
      <DialogCard size="sm">
        {/*
            Heading is set per app in openMembersModal: "Proposal approvals"
            on the self-app (whose only sections are the approval ones),
            "Members & approvals" everywhere else.
        */}
        <h2 id="members-modal-title" className="text-lg font-bold mb-4">
          <ControllerText id="dialogs:members.title.full" />
        </h2>
        <div id="members-load-error" className="hidden text-sm text-red-700 dark:text-red-400 mb-4">
        </div>
        <div id="members-invite-section" className="hidden mb-4">
          <label
            htmlFor="members-invite-input"
            className="block text-sm font-medium text-zinc-500 dark:text-zinc-400 mb-1"
          >
            {t('dialogs:members.invite.label')}
          </label>
          <div className="relative">
            <Input
              id="members-invite-input"
              type="text"
              autoComplete="off"
              spellCheck="false"
              box="dialog"
              hint="muted"
              ring="seamless"
              placeholder={t('dialogs:members.invite.placeholder')}
            />
            {/* Typeahead dropdown (GET /api/users/search) */}
            <div
              id="members-invite-suggestions"
              className="hidden absolute start-0 end-0 top-full mt-1 z-10 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 shadow-xl overflow-hidden"
            >
            </div>
          </div>
          <div id="members-invite-status" className="text-sm mt-2">
          </div>
          {/*
              #7325: Invite several. A paste of many usernames, each sent as a
              single invite to the same route, with a result row per name and
              a Retry failed that carries only the names that were not sent.
              The controller owns every node in this box; like the rest of the
              card it is rendered once, hidden, and never reconciled.
          */}
          <Button
            type="button"
            id="members-bulk-toggle"
            layout="none"
            variant="unstyled"
            size="inline"
            className="mt-1 font-medium text-start text-violet-600 hover:text-violet-500 dark:text-violet-400 dark:hover:text-violet-300"
          >
            {t('dialogs:members.bulk.toggle')}
          </Button>
          <div id="members-bulk-box" className="hidden mt-2 space-y-2">
            <label
              htmlFor="members-bulk-input"
              className="block text-sm font-medium text-zinc-500 dark:text-zinc-400 mb-1"
            >
              {t('dialogs:members.bulk.label')}
            </label>
            <Textarea
              id="members-bulk-input"
              rows={3}
              autoComplete="off"
              spellCheck="false"
              box="dialog"
              hint="muted"
              ring="seamless"
              placeholder={t('dialogs:members.bulk.placeholder')}
            />
            <Button
              type="button"
              id="members-bulk-send"
              layout="full"
              size="default"
              className="disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {t('dialogs:members.bulk.send')}
            </Button>
            <p id="members-bulk-status" className="text-sm">
            </p>
            <div
              id="members-bulk-results"
              className="hidden max-h-56 overflow-y-auto divide-y divide-zinc-100 dark:divide-zinc-800 rounded-lg border border-zinc-200 dark:border-zinc-800 text-sm"
            >
            </div>
          </div>
        </div>
        <div id="members-list-section" className="hidden mb-4">
          <p className="text-sm font-medium text-zinc-500 dark:text-zinc-400 mb-1">
            {t('dialogs:members.collaborators.heading')}
          </p>
          <div
            id="members-list"
            className="max-h-56 overflow-y-auto divide-y divide-zinc-100 dark:divide-zinc-800 rounded-lg border border-zinc-200 dark:border-zinc-800"
          >
          </div>
        </div>
        {/*
            #4666: on every project but the platform's own, how changes are
            approved (and who can see it) is the Who can see & change it
            sheet's (./who-decides.tsx); this row is the way there, shown by
            the controller to whoever manages the project. The governance
            section below stays for the platform's own project, whose rule is
            its invited approvers.
        */}
        <div id="members-who-decides" className="hidden mb-4 pt-3 border-t border-zinc-200 dark:border-zinc-800">
          <button
            type="button"
            data-members-who-decides=""
            className="flex w-full min-h-[44px] items-center gap-3 text-start"
            onClick={() => {
              const slug = window.AppView?.appData?.slug;
              // Same hand-off as App settings: wait until this dialog's back
              // record is spent, or the queued traversal closes the sheet.
              dialog.closeThen(() => window.UsernodeReact?.dialogs?.whoDecides?.open({ slug }));
            }}
          >
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-semibold">{t('dialogs:members.whoDecides.title')}</span>
              <span className="block text-sm text-zinc-500 dark:text-zinc-400">{t('dialogs:members.whoDecides.sub')}</span>
            </span>
            <span aria-hidden="true" className="text-zinc-500 dark:text-zinc-400">›</span>
          </button>
        </div>
        {/*
            Proposal approvals (issue #646): who can approve proposals +
            how many approvals are needed. Shown to creator/admin; changes
            open a dapp.json governance PR (POST .../governance-pr).
        */}
        <div
          id="members-governance-section"
          className="hidden space-y-3 mb-4 pt-3 border-t border-zinc-200 dark:border-zinc-800"
        >
          {/* Phone review #50: no heading of its own. The section is only ever
              shown on Homeroom's own project, whose dialog is already titled
              "Proposal approvals" (members.title.approvals). */}
          <div>
            <label className="block text-sm font-medium text-zinc-500 dark:text-zinc-400 mb-1">
              {t('dialogs:members.governance.who')}
            </label>
            <div className="flex p-1 rounded-lg bg-zinc-100 dark:bg-zinc-800 border border-zinc-300 dark:border-zinc-700 text-sm font-medium">
              <button
                type="button"
                data-m-approver-policy="anyone"
                className="members-vis-pill flex-1 rounded-md px-3 py-1.5 transition-colors"
              >
                {t('dialogs:members.governance.policy.everyone')}
              </button>
              <button
                type="button"
                data-m-approver-policy="invited"
                className="members-vis-pill flex-1 rounded-md px-3 py-1.5 transition-colors"
              >
                {t('dialogs:members.governance.policy.invited')}
              </button>
            </div>
          </div>
          <div>
            <label className="block text-sm font-medium text-zinc-500 dark:text-zinc-400 mb-1">
              {t('dialogs:members.governance.howMany')}
            </label>
            <div className="flex items-center gap-2">
              <div className="flex p-1 rounded-lg bg-zinc-100 dark:bg-zinc-800 border border-zinc-300 dark:border-zinc-700 text-sm font-medium flex-1">
                <button
                  type="button"
                  data-m-approvals-mode="default"
                  className="members-vis-pill flex-1 rounded-md px-3 py-1.5 transition-colors"
                >
                  {t('dialogs:members.governance.mode.default')}
                </button>
                <button
                  type="button"
                  data-m-approvals-mode="at_least"
                  className="members-vis-pill flex-1 rounded-md px-3 py-1.5 transition-colors"
                >
                  {t('dialogs:members.governance.mode.atLeast')}
                </button>
              </div>
              <Input
                id="members-approvals-n"
                aria-label={t('dialogs:members.governance.approvalsCount')}
                type="number"
                min="1"
                max="50"
                defaultValue="1"
                width="hiddenW16"
                box="tight"
                ring="seamless"
              />
              <Button
                type="button"
                id="members-approvals-propose"
                layout="hidden"
                size="sm"
              >
                {t('dialogs:members.governance.propose')}
              </Button>
            </div>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1">
              {t('dialogs:members.governance.note')}
            </p>
          </div>
          {/*
              Initial-approvers draft step: revealed when "Invited approvers"
              is tapped on an app currently set to Everyone. Display-only
              until Propose (which replaces the confirm dialog for this
              path) — see _showInitialApproversDraft in app-view.js.
          */}
          <div
            id="members-initial-approvers"
            className="hidden space-y-2 rounded-lg border border-zinc-200 dark:border-zinc-800 p-3"
          >
            <p className="text-sm font-medium">
              {t('dialogs:members.initialApprovers.heading')}
            </p>
            <p id="members-initial-approvers-status" className="text-xs text-zinc-500 dark:text-zinc-400">
            </p>
            <div id="members-initial-approvers-list" className="space-y-1">
            </div>
            <div className="relative">
              <Input
                id="members-initial-approver-input"
                aria-label={t('dialogs:members.initialApprovers.fieldName')}
                type="text"
                autoComplete="off"
                spellCheck="false"
                box="dialog"
                hint="muted"
                ring="seamless"
                placeholder={t('dialogs:members.initialApprovers.placeholder')}
              />
              <div
                id="members-initial-approver-suggestions"
                className="hidden absolute start-0 end-0 top-full mt-1 z-10 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 shadow-xl overflow-hidden"
              >
              </div>
            </div>
            <div className="flex gap-2">
              <Button
                type="button"
                id="members-initial-approvers-propose"
                layout="flex"
                size="sm"
              >
                {t('dialogs:members.initialApprovers.propose')}
              </Button>
              <button
                type="button"
                id="members-initial-approvers-cancel"
                className="flex-1 rounded-lg bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 px-3 py-1.5 text-sm font-medium text-zinc-900 dark:text-zinc-100 transition-colors"
              >
                {t('core:common.cancel')}
              </button>
            </div>
          </div>
          <div id="members-governance-error" className="text-red-700 dark:text-red-400 text-sm hidden">
          </div>
        </div>
        {/*
            Approver roster + invite (issue #646). Final visibility is
            decided after the roster fetch (_renderApprovers): shown when
            the policy is 'invited' (creator/admin + collaborators) or —
            for anyone who can see it — when leftover rows exist under
            'anyone', with the dormant-roster note below. An empty roster
            on an 'anyone' app keeps the whole section hidden: approvers
            don't apply there, so "No approvers yet" only misled.
        */}
        <div id="members-approvers-section" className="hidden mb-4">
          <p className="text-sm font-medium text-zinc-500 dark:text-zinc-400 mb-1">
            {t('dialogs:members.approvers.heading')}
          </p>
          <div
            id="members-approvers-list"
            className="max-h-56 overflow-y-auto divide-y divide-zinc-100 dark:divide-zinc-800 rounded-lg border border-zinc-200 dark:border-zinc-800"
          >
          </div>
          <p id="members-approvers-dormant-note" className="hidden text-xs text-zinc-500 dark:text-zinc-400 mt-1">
            {t('dialogs:members.approvers.dormantNote')}
          </p>
          <div id="members-approver-invite" className="hidden relative mt-2">
            <Input
              id="members-approver-invite-input"
              aria-label={t('dialogs:members.approvers.inviteFieldName')}
              type="text"
              autoComplete="off"
              spellCheck="false"
              box="dialog"
              hint="muted"
              ring="seamless"
              placeholder={t('dialogs:members.approvers.invitePlaceholder')}
            />
            <div
              id="members-approver-suggestions"
              className="hidden absolute start-0 end-0 top-full mt-1 z-10 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 shadow-xl overflow-hidden"
            >
            </div>
          </div>
          <div id="members-approver-status" className="text-sm mt-2">
          </div>
        </div>
        {/*
            #788: per-app admins. The roster's only writer is the
            deploy-time reconcile of dapp.json's `admins` block; managers
            (creator / app admin / platform admin) get an editor whose
            Propose opens a PR editing that block (POST .../admins-pr) —
            everyone else keeps the read-only roster, hidden when empty.
            The self-app stays read-only: reconcileAppAdmins skips
            self_hosted apps.
        */}
        <div id="members-appadmins-section" className="hidden mb-4">
          <p className="text-sm font-medium text-zinc-500 dark:text-zinc-400 mb-1">
            {t('dialogs:members.appAdmins.heading')}
          </p>
          <div
            id="members-appadmins-list"
            className="max-h-56 overflow-y-auto divide-y divide-zinc-100 dark:divide-zinc-800 rounded-lg border border-zinc-200 dark:border-zinc-800"
          >
          </div>
          <div id="members-appadmins-edit" className="hidden mt-2">
            <div className="relative">
              <Input
                id="members-appadmins-input"
                aria-label={t('dialogs:members.appAdmins.fieldName')}
                type="text"
                autoComplete="off"
                spellCheck="false"
                box="dialog"
                hint="muted"
                ring="seamless"
                placeholder={t('dialogs:members.appAdmins.placeholder')}
              />
              <div
                id="members-appadmins-suggestions"
                className="hidden absolute start-0 end-0 top-full mt-1 z-10 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 shadow-xl overflow-hidden"
              >
              </div>
            </div>
            <div id="members-appadmins-actions" className="hidden mt-2">
              <div className="flex gap-2">
                <Button
                  type="button"
                  id="members-appadmins-propose"
                  layout="flex"
                  size="sm"
                  className="disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {t('dialogs:members.appAdmins.propose')}
                </Button>
                <button
                  type="button"
                  id="members-appadmins-cancel"
                  className="flex-1 rounded-lg bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 px-3 py-1.5 text-sm font-medium text-zinc-900 dark:text-zinc-100 transition-colors"
                >
                  {t('core:common.cancel')}
                </button>
              </div>
            </div>
          </div>
          <p id="members-appadmins-status" className="text-sm mt-2 hidden">
          </p>
          {/* Placeholder markup, never read: the section is hidden until the
              controller's _renderAppAdmins has rewritten this note from the
              catalog (dialogs:members.appAdmins.note.*). It stays as written
              because the prerendered document is compared byte for byte. */}
          <p id="members-appadmins-note" className="text-xs text-zinc-500 dark:text-zinc-400 mt-1">
            {/* Phone review #50: JSX drops the line breaks round a tag, so
                the spaces are written out; the section also shows with this
                note when its list could not be read. */}
            {'Set in '}
            <code>dapp.json</code>
            {'. To change them, open a pull request that edits the '}
            <code>admins</code>
            {' list. That proposal needs real Yes votes and won\u2019t merge on a timer.'}
          </p>
        </div>
        <div className="flex gap-3">
          <button
            type="button"
            id="members-close"
            className="flex-1 rounded-lg bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 px-4 py-2 text-sm font-medium text-zinc-900 dark:text-zinc-100 transition-colors"
            onClick={() => dialog.close()}
          >
            {t('core:common.close')}
          </button>
        </div>
      </DialogCard>
    </DialogRoot>
  );
}
