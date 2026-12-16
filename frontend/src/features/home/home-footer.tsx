/**
 * The foot of the signed-in Home in version H (7 Dec 2026): Homeroom's
 * logotype, the line it stands for, the month's figures centred under it
 * (round 1 of the home page, #7528: "50 people built here this month", which
 * sat beside More apps before), "Build an app" for anyone who may make one,
 * a green hill, and the band of Homeroom's own links. It is the last
 * thing in Home's column (app.css orders anything unnamed last), and it
 * draws nothing that loads: the hill is CSS and the logotype is the brand
 * file the sidebar already shows.
 */
import type { ReactNode } from 'react';

import { useMessages } from '../../lib/i18n/react';
import { useStoreState } from '../../lib/use-store-state';
import { gridStore } from './grid-store';

/** Homeroom's own pages, in the order the website's footer names them. */
const SOCIAL = [
  ['home:foot.link.x', 'https://x.com/onhomeroom'],
  ['home:foot.link.discord', 'https://discord.gg/ZunMeNpEp'],
  ['home:foot.link.linkedin', 'https://www.linkedin.com/company/homeroom-apps/'],
  ['home:foot.link.blog', 'https://onhomeroom.com/blog'],
  ['home:foot.link.contact', 'https://onhomeroom.com/contact'],
] as const;
const LEGAL = [
  ['home:foot.link.privacy', 'https://onhomeroom.com/legal/privacy-notice'],
  ['home:foot.link.terms', 'https://onhomeroom.com/legal/terms-of-service'],
  ['home:foot.link.childSafety', 'https://onhomeroom.com/legal/child-safety-standards'],
  ['home:foot.link.deleteAccount', 'https://onhomeroom.com/legal/account-deletion'],
  // Request 6049, item 3: the signed-out report form, on the platform itself.
  ['home:foot.link.report', '/report'],
] as const;

/**
 * `people` is the signed-in Home's: the month's figures (./home-join.tsx
 * HomeMonth), between the motto and the hill. The signed-out Home keeps them
 * in its Browse menu and passes none.
 *
 * `id`, `actions` and `small` are the signed-out Home's
 * (../guest/guest-home.tsx): its own id, so the two footers are never one id
 * twice in the document, its own buttons under the motto in place of Build
 * an app, and the changelog's link before the legal ones.
 *
 * `hill` is what stands in place of the CSS green hill at the foot when a
 * page has its own (the page about private communities passes its grass,
 * ../guest/guest-grass.tsx). Without it the hill is today's, unchanged.
 */
export function HomeFooter({ id = 'home-footer', actions, small, people, hill }: { id?: string; actions?: ReactNode; small?: ReactNode; people?: ReactNode; hill?: ReactNode } = {}) {
  const t = useMessages('home');
  const grid = useStoreState(gridStore);
  const canCreate = Boolean(grid.ready && grid.create);
  return (
    <footer id={id} className="home-h-foot">
      <div className="home-h-foot-top">
        <img className="home-h-foot-logo" src="/brand/homeroom-logotype-silver.webp" alt={t('home:foot.logo')} width="1240" height="310" loading="lazy" />
        <p className="home-h-foot-motto">{t('home:foot.motto')}</p>
        {people ? <div className="home-h-foot-people">{people}</div> : null}
        {actions ? <div className="home-h-foot-actions">{actions}</div> : canCreate ? (
          <button type="button" className="home-h-foot-cta" data-home-foot-make="" onClick={() => { (window as any).App?.showCreateModal?.(); }}>
            {t('home:open.make')}
          </button>
        ) : null}
      </div>
      {hill !== undefined ? hill : (
        <div className="home-h-hill" aria-hidden="true">
          <img src="/brand/landing-people.webp" alt="" width="572" height="410" loading="lazy" />
        </div>
      )}
      <div className="home-h-band">
        <div className="home-h-band-row home-h-band-top">
          <img className="home-h-band-logo" src="/brand/homeroom-logotype-black.png" alt="" width="108" height="28" loading="lazy" />
          <nav className="home-h-band-links" aria-label={t('home:foot.social')}>
            {SOCIAL.map(([key, href]) => (
              <a key={key} href={href} target="_blank" rel="noopener noreferrer">{t(key)}</a>
            ))}
          </nav>
        </div>
        <div className="home-h-band-row home-h-band-small">
          <span>{t('home:foot.copyright')}</span>
          <nav aria-label={t('home:foot.legal')} className="home-h-band-legal">
            {small}
            {LEGAL.map(([key, href]) => (
              <a key={key} href={href} target="_blank" rel="noopener noreferrer">{t(key)}</a>
            ))}
          </nav>
        </div>
      </div>
    </footer>
  );
}
