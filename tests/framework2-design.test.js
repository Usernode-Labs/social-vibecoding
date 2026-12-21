'use strict';

// A React tables project gets v1's design features from v1's own source: the
// kit, the "## Design" notes, the frontend-design skill, and every design
// instruction in the bot's prompts. What is pinned here:
//
//   1. THE KIT. The same markup compiles to the same utilities and
//      components in both, and a project changes colours, typefaces and type
//      sizes from its own stylesheet.
//   2. THE PROMPTS. A v2 prompt lacks no line of v1's but the ones about a
//      server, its database and its staging data, listed below. A design line
//      added to v1 alone therefore fails here, and so does design text of
//      v2's own.
//   3. THE STARTER uses only the kit.
//   4. A RELEASE applies the logo and the card picture v1's deploy does.
//
// Run with: node --test tests/framework2-design.test.js
// test:changed: when src/shared/design-kit.js (the kit both starters use)
// test:changed: when src/shared/starter-page.js (its Tailwind config)
// test:changed: when src/services/homeroom-bot-live.js (v1's design lines)
// test:changed: when src/framework2-creation (what v2's prompts add)
// test:changed: when src/templates/app-scaffold/frontend-design (the skill)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const postcss = require('postcss');
const tailwind = require('tailwindcss');

const { getTemplateFiles } = require('../src/services/template');
const kit = require('../src/framework2/design-kit');
const starter = require('../src/framework2/starter');
const live = require('../src/services/homeroom-bot-live');
const guide = require('../src/framework2-creation/guidance');
const skill = require('../src/services/design-skill');
const prompts = require('../src/services/prompts');

const REACT = { framework: 2, tables_starter: 'react-vite' };
const v1Files = getTemplateFiles('Demo', 'demo-abc123', 'postgres://x', null, {});
const v2Files = starter.starterFiles();
const read = (files, name) => {
  const found = files.find((f) => f.path === name);
  assert.ok(found, `${name} is generated`);
  return String(found.content);
};

// ── 1. The kit ──────────────────────────────────────────────────────────

/** A project folder whose one screen holds `markup`, with src/styles.css as given. */
function project(t, { markup, styles = read(v2Files, 'src/styles.css') }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-design-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of ['src/routes', 'public', 'styles']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  fs.writeFileSync(path.join(root, 'index.html'), '<body></body>');
  fs.writeFileSync(path.join(root, 'public/index.html'), markup);
  fs.writeFileSync(path.join(root, 'src/routes/index.tsx'), markup);
  kit.writeKit(root);
  return { root, styles };
}

/** src/styles.css as the build compiles it, its import of the kit already in place (Vite's own step). */
async function compileV2({ root, styles }) {
  const css = styles.replace(kit.KIT_IMPORT, fs.readFileSync(path.join(root, kit.KIT_PATH), 'utf8'));
  return (await postcss(kit.postcssPlugins(root)).process(css, { from: path.join(root, kit.STYLES_PATH) })).root;
}

async function compileV1({ root }) {
  const module = { exports: {} };
  new Function('module', read(v1Files, 'tailwind.config.js'))(module);
  const config = { ...module.exports, content: [path.join(root, 'public/index.html')] };
  return (await postcss([tailwind(config)]).process(read(v1Files, 'styles/tailwind-input.css'), { from: undefined })).root;
}

/** Every class rule of a stylesheet: "media | selector" to its declarations. */
function classRules(root) {
  const rules = new Map();
  root.walkRules(/\./, (rule) => {
    if (rule.selector === '.dark') return;
    const at = rule.parent.type === 'atrule' ? `@${rule.parent.name} ${rule.parent.params} ` : '';
    const key = at + rule.selector;
    rules.set(key, (rules.get(key) || '') + rule.nodes.filter((n) => n.type === 'decl').map(String).join(';'));
  });
  return rules;
}

const COMPONENTS = [...read(v1Files, 'styles/tailwind-input.css').matchAll(/^ {2}\.([a-z][a-z-]*)/gm)].map((m) => m[1]);
const CLASSES = [...new Set(COMPONENTS), 'min-h-screen', 'bg-ground', 'text-fg', 'bg-accent', 'text-on-accent', 'border-line',
  'text-title', 'text-heading', 'text-body', 'text-small', 'bg-surface/50', 'dark:bg-raised', 'md:grid-cols-2', 'hover:bg-raised'];

test('the same markup compiles to the same kit in both frameworks', async (t) => {
  assert.ok(COMPONENTS.includes('btn-primary') && COMPONENTS.includes('state-empty'), COMPONENTS.join(' '));
  const p = project(t, { markup: `<div className="${CLASSES.join(' ')}" class="${CLASSES.join(' ')}"></div>` });
  const [v1, v2] = [classRules(await compileV1(p)), classRules(await compileV2(p))];
  assert.ok(v1.size >= CLASSES.length, `${v1.size} rules`);
  assert.deepEqual(new Map([...v2].filter(([k]) => v1.has(k))), v1);
});

test('a v2 project starts on the kit\'s own colours', async (t) => {
  const values = (root, selector) => {
    const out = new Map();
    root.walkRules((rule) => {
      if (rule.selectors.includes(selector)) rule.walkDecls(/^--(?!tw-|un-)/, (d) => { out.set(d.prop, d.value); });
    });
    return out;
  };
  const p = project(t, { markup: '<html class="dark" className="dark"></html>' });
  const [v1, v2] = [await compileV1(p), await compileV2(p)];
  for (const selector of [':root', '.dark']) {
    assert.ok(values(v1, selector).size > 8, selector);
    assert.deepEqual(values(v2, selector), values(v1, selector));
  }
});

test('a project names colours, typefaces and type sizes in its own stylesheet', async (t) => {
  const styles = `${kit.KIT_IMPORT}
:root { --accent: 1 2 3; --ripe: 200 60 40; --font-display: Georgia, serif; --text-title: 3rem; --text-title-weight: 800; }
.ribbon { @apply bg-ripe font-display; }`;
  const css = (await compileV2(project(t, { markup: '<h1 className="text-title text-ripe"></h1>', styles }))).toString();
  assert.match(css, /\.text-ripe\s*\{[^}]*rgb\(var\(--ripe\)/);
  assert.match(css, /\.text-title\s*\{[^}]*font-size: var\(--text-title\)[^}]*font-weight: var\(--text-title-weight\)/);
  assert.match(css, /\.ribbon\s*\{[^}]*rgb\(var\(--ripe\)[^}]*font-family: var\(--font-display\)/);
  assert.ok(css.lastIndexOf('--accent: 1 2 3') > css.lastIndexOf('--accent: ', css.indexOf('--accent: 1 2 3') - 1), 'the project\'s value comes last');
});

test('a stylesheet without the kit compiles as it was', async (t) => {
  const styles = 'body { color: red; }\n.a { margin: 0 }\n';
  assert.equal((await compileV2(project(t, { markup: '<p className="btn-primary">', styles }))).toString(), styles);
});

// ── 2. The prompts ──────────────────────────────────────────────────────

const base = { seed: 'S', buildNote: 'N', spec: 'SPEC', firstVersion: true, readsImages: true, guidance: skill.NUDGE };
const react = { ...base, framework: 2, tablesStarter: 'react-vite', reactGuide: true };
const lines = (text) => text.split('\n').filter((l) => l.trim());
const missing = (from, to) => { const had = new Set(lines(to)); return lines(from).filter((l) => !had.has(l)); };

// What v1 tells a build that has a server: how to run it, its state, its AI
// proxy, its browser loop. None of it says how an app should look.
const SERVER_LINES = new Set([
  ...live.appRuntimeLines(1), ...live.PICTURE_PLAN_LINES, ...live.browserLines({ readsImages: true }),
  // What a short plan leaves to a server's build, worded for tables in v2.
  ...live.LEAN_PLAN_SCOPE_LINES,
].join('\n').split('\n'));

// v1's design lines a React tables project reads in other words: where the
// tokens are, and sample data without a database.
const REWORDED = [
  /^it with the starter's design kit \(`styles\/tailwind-input\.css`\)/,
  /^in the name of its list, not on each row, and rows the app seeds on boot/,
  /^row stays obviously made up\. On staging and with `\?demo=1` only/,
  /^"Staging mock data" says\.$/,
  /^- DESIGN BRIEF \(FIRST VERSION\)/,
  /^draw it \(the starter's main screen and the design kit, a few reads\)/,
];

const PROMPTS = new Map([
  ['a first version\'s build', live.buildPrompt],
  ['a first version\'s spec', live.specPrompt],
  ['a first version\'s drawn spec', (o) => live.specPrompt({ ...o, html: true })],
  ['a short plan\'s drawn spec', (o) => live.specPrompt({ ...o, html: true, tweaks: ['lean_plan'] })],
  ['a later build', (o) => live.buildPrompt({ ...o, firstVersion: false })],
  ['a revision', live.revisionDesignText],
  ['a plan', (o) => require('../src/services/homeroom-bot').triagePromptFor({
    firstVersion: true, seed: 'S', issueNumber: 1, readsImages: true, creationContext: o.reactGuide ? { version: 2, reactGuide: true } : null,
  })],
]);

for (const [name, prompt] of PROMPTS) {
  test(`${name}: v2 lacks none of v1's design instructions and adds none`, () => {
    const [v1, v2] = [prompt(base), prompt(react)];
    const gone = missing(v1, v2).filter((l) => !SERVER_LINES.has(l) && !REWORDED.some((re) => re.test(l)));
    assert.deepEqual(gone, [], 'v1 says this and v2 does not');
    // The kit is quoted whole for a turn that starts before a build wrote it.
    const own = missing(v2.replace(guide.kit.join('\n'), ''), v1).filter((l) => /palette|typograph|gradient|hierarch|whitespace|\bshadow|rounded|nested card|card inside/i.test(l));
    assert.deepEqual(own.filter((l) => !/set its colour tokens to this app's palette|^- DESIGN BRIEF/.test(l)), [], 'v2 has design text of its own');
  });
}

test('the design brief differs only in how sample data is kept', () => {
  const v1 = live.specDesignBrief(true);
  const v2 = live.specDesignBrief(true, null, true);
  const swap = 'using local React state isolated from actual table reads and writes';
  const at = v2.indexOf(swap);
  assert.ok(at > 0);
  assert.ok(v1.startsWith(v2.slice(0, at)) && v1.endsWith(v2.slice(at + swap.length)));
});

test('a React first version draws, records its look and makes its pictures as v1\'s does', () => {
  const spec = live.specPrompt({ ...react, html: true });
  const build = live.buildPrompt(react);
  for (const prompt of [spec, build]) {
    assert.ok(prompt.includes(kit.KIT_CSS.trim()));
    assert.match(prompt, /\.claude\/skills\/frontend-design\/SKILL\.md/);
  }
  assert.ok(spec.includes(live.firstVersionScreensBrief({})));
  assert.ok(build.includes(live.FIRST_VERSION_PICTURES_LINES.join('\n')));
  assert.match(build, /fill\s+in the "## Design" section/);
  for (const prompt of [spec, build]) assert.doesNotMatch(prompt, /tailwind-input|tailwind\.config|server\.js|Staging mock data/);
});

test('the prompts\' references resolve for a React project', () => {
  const sections = prompts.getConventionSections(REACT).map((s) => prompts.getConventionSection(s.slug, REACT).content).join('\n');
  assert.match(sections, /Icon style: one set on the home screen/);
  assert.match(sections, /## Games: draw the play area on a canvas/);
  const icon = prompts.getConventionSection('the-app-icon-and-the-icon-style', REACT);
  assert.match(icon.content, /rsvg-convert/);
  assert.doesNotMatch(icon.content, /Per-field rules|process\.env/);
  assert.match(sections, /\.homeroom\/design-kit\.css/);
});

// ── 3. The starter ──────────────────────────────────────────────────────

test('a new React project has v1\'s design notes and skill, worded for its files', () => {
  const claude = read(v2Files, 'CLAUDE.md');
  assert.ok(claude.includes(kit.CLAUDE_SECTION));
  for (const text of [claude, read(v2Files, '.claude/skills/frontend-design/SKILL.md')]) {
    assert.doesNotMatch(text, /tailwind-input|tailwind\.config|public\/index\.html/);
  }
  const v1Skill = read(v1Files, '.claude/skills/frontend-design/SKILL.md');
  assert.ok(missing(v1Skill, read(v2Files, '.claude/skills/frontend-design/SKILL.md')).length < 12);
  assert.ok(read(v2Files, 'src/styles.css').startsWith(kit.KIT_IMPORT));
  assert.equal(v2Files.some((f) => f.path === kit.KIT_PATH), false, 'the kit is never committed');
});

test('the starter\'s screens use only the kit', () => {
  const recovery = starter.starterFiles();
  require('../src/framework2-creation/starter').addRecovery(recovery);
  for (const files of [v2Files, recovery]) {
    for (const file of files.filter((f) => /^src\/routes\/.*\.tsx$/.test(f.path))) {
      assert.doesNotMatch(file.content, /#[0-9a-f]{3,8}\b|style=|un-group|un-pressable/i, file.path);
      assert.doesNotMatch(file.content, /\b(?:bg|text|border)-(?:zinc|gray|slate|neutral|stone|violet|indigo|blue|red|green|white|black)\b/, file.path);
      assert.doesNotMatch(file.content, /\btext-(?:xs|sm|base|lg|xl|\dxl)\b/, file.path);
    }
  }
});

// ── 4. A release's pictures ─────────────────────────────────────────────

test('a release applies the icon and the card picture of its own commit, and never fails on them', async (t) => {
  const manifest = require('../src/services/app-manifest');
  const release = require('../src/framework2-platform/release');
  const pictures = require('../src/services/first-version-pictures');
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(40)]);
  const seen = [];
  t.mock.method(release.io, 'readCommit', async (_config, app, { sha }) => {
    seen.push(['read', app.slug, sha]);
    return { sha, files: [
      { path: 'dapp.json', content: Buffer.from(JSON.stringify({ icon: { image: './brand/icon.png', color: '#FFA552' } })) },
      { path: 'brand/icon.png', content: png }, { path: 'src/other.ts', content: Buffer.from('x') },
    ] };
  });
  const pool = { query: async (sql) => {
    if (/FROM apps WHERE id = \$1/.test(sql) && /repo_url/.test(sql)) return { rows: [{ id: 7, slug: 'pears', name: 'Pears', repo_url: 'r' }] };
    if (/SELECT icon_emoji/.test(sql)) return { rows: [{ icon_emoji: '🍐', icon_image_id: null, icon_color: null }] };
    if (/homeroom_bot_first_versions/.test(sql)) return { rows: [] };
    if (/INSERT INTO app_icons/.test(sql)) seen.push(['icon']);
    return { rows: [], rowCount: 0 };
  } };
  assert.equal(manifest.read(os.tmpdir()).icon, null);
  await pictures.applyReleasePictures({}, pool, { appId: 7, sha: 'a'.repeat(40) });
  assert.deepEqual(seen, [['read', 'pears', 'a'.repeat(40)], ['icon']]);
  release.io.readCommit.mock.mockImplementation(async () => { throw new Error('host down'); });
  await pictures.applyReleasePictures({}, pool, { appId: 7, sha: 'a'.repeat(40) });
});
