/**
 * THE PROJECT CHARTER (request 7430): what the project is trying to do,
 * read as a page under the Hub the way the first version's plan is. The
 * charter is dapp.json's top-level `charter` line (services/app-manifest.js),
 * so it belongs to the project's code and a change to it is proposed as a
 * vote, decided by the project's own approval rule. The Hub's Charter row
 * opens it.
 *
 * The page's one job is reading: the charter in the project's own words,
 * and how a change to it is decided, from the same rule line the Workshop
 * draws (./community-card.tsx ApprovalLine) and its Rules door. Anyone who
 * may build here sees Propose a new charter; their new text goes to a vote
 * through POST /api/apps/:slug/charter-pr, and until it is decided nobody
 * can propose another — the page says it is waiting and links to the vote.
 *
 * Drawn like the plan page: the round back button, one heading, and
 * plane-coloured cards on the page's ground. The text is React text
 * children, never HTML, with paragraph breaks kept as the manifest reader
 * normalised them.
 */

import { useState, type ReactNode } from 'react';

import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { GroupedList } from '@/components/ui/grouped-list';
import { Textarea } from '@/components/ui/textarea';

import { plainErrorText } from '../../../lib/error-text';
import { useMessages } from '../../../lib/i18n/react';

import { ApprovalLine, reloadCommunity, type CommunityPayload } from './community-card';
import { PageBackButton } from './page-back';

/** The charter's normalised length ceiling, as the reader enforces it. */
const MAX_CHARTER = 600;

export function CharterPage({ slug, name, data, onBack }: {
  slug: string;
  name: string;
  data: CommunityPayload | null;
  onBack: () => void;
}): ReactNode {
  const t = useMessages('project');
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const charter = data?.charter || null;
  const text = charter?.text || null;
  const change = charter?.change || null;
  const canPropose = !!charter?.can_propose;
  const paragraphs = text ? text.split(/\n{2,}/).filter((part) => part.trim()) : [];

  const start = () => {
    setDraft(text || '');
    setError(null);
    setEditing(true);
  };
  const cancel = () => {
    setEditing(false);
    setError(null);
  };
  const submit = async () => {
    const value = draft.trim();
    if (busy || !value) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/apps/${encodeURIComponent(slug)}/charter-pr`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: value }),
      });
      if (!res.ok) {
        let body: { error?: unknown } | null = null;
        try { body = await res.json(); } catch { /* no body to read */ }
        throw new Error(typeof body?.error === 'string' && body.error ? body.error : String(res.status));
      }
      setEditing(false);
      await reloadCommunity(slug);
    } catch (err) {
      setError(plainErrorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="dev-ws-plan" data-ws-charter-page="">
      <div className="dev-ws-planhead">
        <PageBackButton label={t('project:charter.backHub')} onBack={onBack} data-ws-page-back="" />
      </div>
      <div className="dev-ws-plan-head">
        <h2 className="dev-ws-plan-title">{t('project:page.title.charter')}</h2>
      </div>

      <div className="px-4 pb-2 pt-6">
        <span className="dev-ws-head-title">{t('project:charter.intent', { project: name })}</span>
      </div>
      <GroupedList tone="plane" className="mx-0" role="list" aria-label={t('project:charter.intent', { project: name })} data-ws-charter-text="">
        {editing ? (
          <div className="dev-ws-plan-row dev-ws-charter-edit" role="listitem">
            <Textarea
              value={draft}
              onChange={(event) => setDraft(event.target.value.slice(0, MAX_CHARTER))}
              rows={5}
              maxLength={MAX_CHARTER}
              aria-label={t('project:charter.editLabel')}
            />
            <p className="dev-ws-charter-count" data-ws-charter-count="">
              {t('project:charter.count', { count: draft.length, max: MAX_CHARTER })}
            </p>
            {error ? <Alert variant="notice" density="compact" role="alert">{error}</Alert> : null}
            <div className="dev-ws-charter-actions">
              <Button type="button" variant="neutral" ink="neutral" size="sm" disabled={busy} onClick={cancel}>
                {t('project:charter.cancel')}
              </Button>
              <Button type="button" variant="default" size="sm" disabled={busy || !draft.trim()} onClick={submit} data-ws-charter-submit="">
                {t('project:charter.submit')}
              </Button>
            </div>
          </div>
        ) : paragraphs.length ? (
          paragraphs.map((part, index) => (
            <p key={index} className="dev-ws-plan-row dev-ws-charter-text" role="listitem">{part}</p>
          ))
        ) : (
          <p className="dev-ws-plan-row dev-ws-charter-empty" role="listitem">{t('project:hub.charter.none')}</p>
        )}
      </GroupedList>

      {canPropose && !change && !editing ? (
        <div className="dev-ws-charter-actions">
          <Button type="button" variant="default" size="sm" onClick={start} data-ws-charter-propose="">
            {t('project:charter.propose')}
          </Button>
        </div>
      ) : null}

      {change ? (
        <GroupedList tone="plane" className="mx-0" data-ws-charter-waiting="">
          <div className="dev-ws-plan-row dev-ws-charter-waiting-row">
            <span>{t('project:charter.waiting')}</span>
            <a
              className="dev-ws-charter-see"
              href={`#app/${encodeURIComponent(slug)}/dev/proposals/${change.session_id}`}
              data-ws-charter-seeVote=""
            >
              {t('project:charter.seeVote')}
            </a>
          </div>
        </GroupedList>
      ) : null}

      <div className="px-4 pb-2 pt-6">
        <span className="dev-ws-head-title">{t('project:charter.rules')}</span>
      </div>
      <GroupedList tone="plane" className="mx-0" data-ws-charter-rules="">
        <div className="dev-ws-plan-row dev-ws-charter-rule-row">
          <ApprovalLine slug={slug} />
          <p className="dev-ws-charter-note">{t('project:charter.rulesNote')}</p>
        </div>
      </GroupedList>
    </section>
  );
}
