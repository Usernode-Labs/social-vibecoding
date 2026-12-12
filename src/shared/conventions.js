'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { platformOrigin } = require('./platform-origin');

function createConventions(log) {
  const CONVENTIONS_PATH = path.join(__dirname, '..', 'prompts', 'app-conventions.md');

  // The doc names the platform's own origin in a handful of places — the three
  // centrally hosted assets, the conventions URL. It is injected verbatim into
  // every build agent's system prompt and published at /claude.md, so a literal
  // hostname in the file is a literal hostname in every agent's prompt: that is
  // how the last platform domain move left this document telling agents to
  // load three files from a host that no longer answers, and inviting them to
  // write that host into the apps they were building. The file carries a token
  // instead, resolved here from the same USERNODE_DOMAIN every other caller
  // reads. Unset (local dev, tests) it resolves to the empty string, leaving
  // the relative path — which Kubernetes deployments serve from the app's own
  // origin, and which is in any case the better failure than a dead host.
  const PLATFORM_ORIGIN_TOKEN = '{{PLATFORM_ORIGIN}}';

  let cached = null;

  // App framework v2, step 2: an app made on the new framework (apps.framework
  // = 2, set only by the platform when it makes the project) is built by
  // different rules: no server, tables declared in dapp.json.
  // Its agents read src/framework2/conventions.md instead of this document.
  // This is the one hand-off: every loader below takes the app (anything with
  // a `framework`) as an optional last argument, and without one, or for an
  // app of framework 1, answers exactly what it answered before.
  function isFramework2(app) {
    return !!app && typeof app === 'object' && Number(app.framework) === 2;
  }

  function framework2() {
    return require('../framework2/conventions');
  }

  function getAppConventions(app) {
    if (isFramework2(app)) {
      const doc = framework2().getConventions(null, app);
      if (app.tables_starter !== 'react-vite') return doc;
      const shared = sectionsFor(app).filter(section => framework2().SHARED_SLUGS.includes(section.slug));
      return [doc.trimEnd(), ...shared.map(section => section.content)].join('\n\n') + '\n';
    }
    if (cached !== null) return cached;
    try {
      const raw = fs.readFileSync(CONVENTIONS_PATH, 'utf-8');
      cached = raw.split(PLATFORM_ORIGIN_TOKEN).join(platformOrigin() || '');
    } catch (err) {
      log.error('prompts', 'Failed to read app-conventions.md', { err: err.message });
      cached = '';
    }
    return cached;
  }

  // The offline excerpt carried inside a connector work order.
  //
  // Every app's notes tell a coding agent to fetch these conventions from the
  // Homeroom site at the start of a session. A hosted agent's container blocks
  // that host, so it never reads them — and then reasons its way to the very
  // things the document forbids (vendoring the hosted assets, "fixing" the
  // styling, shipping a screen with no test). The work order therefore carries
  // a compact excerpt with it.
  //
  // The excerpt is a REGION OF THE SAME FILE, delimited by the markers below,
  // rather than a second document: a copy would drift, and a drifted copy of
  // platform rules is worse than none. Cached alongside getAppConventions().
  const WORK_ORDER_BEGIN = '<!-- work-order:begin -->';
  const WORK_ORDER_END = '<!-- work-order:end -->';

  let cachedEssentials = null;

  function getWorkOrderEssentials(app) {
    if (isFramework2(app)) return framework2().getWorkOrderEssentials(app);
    if (cachedEssentials !== null) return cachedEssentials;
    const doc = getAppConventions();
    const start = doc.indexOf(WORK_ORDER_BEGIN);
    const end = doc.indexOf(WORK_ORDER_END);
    if (start < 0 || end < 0 || end < start) {
      // Never fatal: the work order loses background guidance, not the base
      // commit or the push commands.
      log.warn('prompts', 'work-order markers missing from app-conventions.md');
      cachedEssentials = '';
      return cachedEssentials;
    }
    cachedEssentials = doc.slice(start + WORK_ORDER_BEGIN.length, end).trim();
    return cachedEssentials;
  }

  // ── Section index — the connector's conventions lookup ──────────────────
  //
  // The offline excerpt above is ~6 KB of the document's 116 KB. It is what a
  // work order can afford to carry, and it is deliberately the eleven rules an
  // agent working blind gets WORST. It is not the native UI kit's component
  // list, the LLM proxy's request shape, or the `secrets` declaration format —
  // and an agent that needs one of those still has nowhere to read it, because
  // its own container cannot reach this host.
  //
  // MCP connector traffic can: it egresses through the chat product's
  // infrastructure rather than the sandbox's. So the same document is also
  // served section by section over the connector (get_platform_conventions in
  // services/mcp-tools.js). These helpers do the slicing.
  //
  // The parse is one line of intent: the document's own `## ` headings ARE the
  // index, so there is no second table of contents to keep in step. Slugs are
  // kebab-cased heading text, computed once with the split and cached beside
  // the two caches above, so a tool call is a map lookup rather than a
  // re-parse of 116 KB.
  let cachedSections = null;

  // Heading text → slug. Backticks, emphasis markers and apostrophes are
  // dropped rather than turned into separators, so "Don't `git push` yourself"
  // is `dont-git-push-yourself` and not `don-t-git-push-yourself`; every other
  // run of non-alphanumerics collapses to a single dash.
  function slugifyHeading(title) {
    return String(title)
      .replace(/[`*’']/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  }

  function parseSections() {
    if (cachedSections !== null) return cachedSections;
    const doc = getAppConventions();
    const sections = [];
    if (!doc) {
      // Same posture as the excerpt: an unreadable document costs the lookup
      // tool its answer, never a whole turn.
      cachedSections = sections;
      return cachedSections;
    }
    const heads = [];
    const re = /^## (.+)$/gm;
    for (let m; (m = re.exec(doc)) !== null; ) {
      heads.push({ title: m[1].trim(), start: m.index });
    }
    const used = new Set();
    heads.forEach((head, i) => {
      const end = i + 1 < heads.length ? heads[i + 1].start : doc.length;
      // The heading line travels WITH its body: a section handed to an agent
      // on its own should still say what it is.
      const content = doc.slice(head.start, end).trim();
      let slug = slugifyHeading(head.title) || `section-${i + 1}`;
      if (used.has(slug)) {
        let n = 2;
        while (used.has(`${slug}-${n}`)) n += 1;
        slug = `${slug}-${n}`;
      }
      used.add(slug);
      sections.push({
        slug,
        title: head.title,
        bytes: Buffer.byteLength(content, 'utf8'),
        content,
      });
    });
    cachedSections = sections;
    return cachedSections;
  }

  // The index: one entry per H2 section, without the bodies. `bytes` lets the
  // caller (and the model) see what a section costs before asking for it.
  function getConventionSections(app) {
    return sectionsFor(app).map(({ slug, title, bytes }) => ({ slug, title, bytes }));
  }

  // A new-framework app's sections: its own document's, then the general
  // sections that apply to every app (framework2/conventions.js SHARED_SLUGS).
  function sectionsFor(app) {
    if (!isFramework2(app)) return parseSections();
    return framework2().sections((slug) => parseSections().find((s) => s.slug === slug) || null, slugifyHeading, app);
  }

  // One section by slug, or null when the slug is unknown. Returns
  // { slug, title, bytes, content } — `content` includes the heading line.
  function getConventionSection(slug, app) {
    const want = typeof slug === 'string' ? slug.trim().toLowerCase() : '';
    if (!want) return null;
    return sectionsFor(app).find((s) => s.slug === want) || null;
  }

  // Exported for the tests, which pin the slug list so a heading edit that
  // silently breaks a slug an agent has already learned shows up as a failure.
  function getConventionSlugs(app) {
    return sectionsFor(app).map((s) => s.slug);
  }

  return {
    isFramework2, getAppConventions, getWorkOrderEssentials, getConventionSections,
    getConventionSection, getConventionSlugs, WORK_ORDER_BEGIN, WORK_ORDER_END,
  };
}

module.exports = { createConventions };
