'use strict';

// The platform's own PUBLIC origin, for the app's platform LINKS — an
// "Open in Homeroom" CTA, a landing page's sign-up button. That is the one
// thing a relative path cannot express, because the platform is a different
// origin from the app. The three hosted ASSETS do not need it: they are
// served from the app's own hostname (services/kubernetes.js), precisely so
// no app has to know this value.
//
// Read from USERNODE_DOMAIN, the same single source caddy.js, template.js
// and config.js already read, so a self-hosted fork and a domain move both
// carry through with no app edit.
//
// Omitted rather than defaulted when the domain is unset. A baked-in
// fallback is the exact failure this key exists to end: apps scaffolded
// before the last platform domain move still carry that era's hostname
// as a literal, and it no longer answers.
function platformOrigin() {
  const domain = String(process.env.USERNODE_DOMAIN || '').trim().replace(/\/+$/, '');
  return domain ? `https://${domain}` : null;
}

module.exports = { platformOrigin };
