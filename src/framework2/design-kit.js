'use strict';

// Homeroom's design kit in a React tables project. The kit, its Tailwind
// config, the "## Design" notes and the frontend-design skill are v1's own
// (shared/design-kit.js, shared/starter-page.js, templates/app-scaffold):
// nothing here restyles them. This module only says where things are in a
// React project, and every such change of words is a swap that throws when
// v1's wording moves (tests/framework2-design.test.js).
//
// A project never holds the kit. Its build writes it to KIT_PATH, which Git
// ignores, and src/styles.css imports it, so every build has today's kit and
// a project keeps only its own token values and styles. A stylesheet without
// that import compiles as it always did.

const fs = require('node:fs');
const path = require('node:path');
const { DESIGN_KIT_CSS, DESIGN_CLAUDE_SECTION } = require('../shared/design-kit');
const { tailwindConfig } = require('../shared/starter-page');

const KIT_PATH = '.homeroom/design-kit.css';
const KIT_IMPORT = `@import '../${KIT_PATH}';`;
const STYLES_PATH = 'src/styles.css';
const SKILL_DIR = '.claude/skills/frontend-design';

/** `text` with each v1 wording replaced everywhere it appears. Throws when one is gone. */
function reword(text, pairs) {
  return pairs.reduce((out, [from, to]) => {
    if (!out.includes(from)) throw new Error(`Design wording not found: ${from.slice(0, 60)}`);
    return out.replaceAll(from, to);
  }, text);
}

const KIT_CSS = `/* Homeroom's design kit. Homeroom's build writes this file, so an edit here
 * is lost. This project's own colours and styles are in ${STYLES_PATH}, which
 * imports this file first and wins over it. */
@tailwind base;
@tailwind components;
@tailwind utilities;
${reword(DESIGN_KIT_CSS, [
    ['defined once. Each value is "R G B"; tailwind.config.js\n * names them', `with the kit's defaults. Each value is "R G B"; the\n * build names them`],
    ['public/index.html', 'index.html'],
    ['Re-theme the app HERE: change the values, keep the names. The defaults\n * (warm', `Re-theme the app in ${STYLES_PATH}: set the values there, keep the\n * names. The defaults (warm`],
    ['add to them sparingly, and change a component here\n * rather than one copy of it.', `add to them sparingly, and change a component in\n * ${STYLES_PATH} rather than one copy of it.`],
    ['text-small (tailwind.config.js), nothing in between.', 'text-small, nothing in between.'],
  ])}`;

const CLAUDE_SECTION = reword(DESIGN_CLAUDE_SECTION, [
  ['_(change their sizes in `tailwind.config.js` if you must, not their number)_', `_(change their sizes in \`${STYLES_PATH}\` if you must, not their number)_`],
  ['The kit is in `styles/tailwind-input.css`: colour tokens with a light and\na dark value (named in `tailwind.config.js`), and a few components',
    `The kit is Homeroom's own: its build writes it to \`${KIT_PATH}\`,\nwhich \`${STYLES_PATH}\` imports first. Never edit or commit that file. It has\ncolour tokens with a light and a dark value, and a few components`],
  ['Re-theme by changing the token values there, keeping every text pair at\n4.5:1 or more in both looks.', `Re-theme by setting the token values in \`${STYLES_PATH}\`, keeping every text\npair at 4.5:1 or more in both looks.`],
  ['- Seed obviously fake staging demo data so the populated screen can be seen\n  ("Staging mock data" in the platform conventions).',
    '- Show obviously fake sample data at `?demo=1` on staging, kept in local React\n  state, so the populated screen can be seen.'],
  [', and never `brand/icon.png`, which the app does not serve.', ', and never `brand/icon.png`, which the app does not serve.\n- While the blanks above are still blank, a change that is not about looks uses\n  the kit\'s defaults and leaves them blank: it copies nothing from the starter\'s\n  placeholder screens and restyles nothing else. A request about looks sets them.'],
]);

// How a React project names and changes what v1 keeps in tailwind.config.js.
const CONFIG_WORDS = 'Any `:root` variable you give an `R G B` value is a colour of that name (`--ripe: 200 60 40` is `bg-ripe`, `text-ripe`).';

/** The frontend-design skill's text, worded for a React project. */
function skillText(text) {
  return reword(text, [
    ['`tailwind.config.js` names them (`bg-ground`', 'The kit names them (`bg-ground`'],
    ['is a new token added in both files, with both looks.', `is a new token added there, with both looks. ${CONFIG_WORDS}`],
    ['You may change their sizes, weights and line heights in `tailwind.config.js`, never their number.',
      `You may change their sizes, weights and line heights in \`${STYLES_PATH}\` (\`--text-title\`, \`--text-title-weight\`, \`--text-title-line\` on \`:root\`), never their number.`],
    ['set once in `tailwind.config.js` (`fontFamily`): for example', `set once in \`${STYLES_PATH}\` (\`--font-sans\` on \`:root\` for the whole app, and a name of your own such as \`--font-display\` for the class \`font-display\`): for example`],
    ['styles/tailwind-input.css', STYLES_PATH],
  ]);
}

/** The skill's files, as a new React project's first commit has them. */
function skillFiles() {
  const from = path.join(__dirname, '..', 'templates', 'app-scaffold', 'frontend-design');
  return ['LICENSE.txt', 'SKILL.md'].map((name) => {
    const text = fs.readFileSync(path.join(from, name), 'utf8');
    return { path: `${SKILL_DIR}/${name}`, content: name === 'SKILL.md' ? skillText(text) : text };
  });
}

/** The kit's default token values, as a project's stylesheet starts with them: v1's :root and .dark blocks. */
function tokenBlocks() {
  const block = (selector) => {
    const start = DESIGN_KIT_CSS.indexOf(`  ${selector} {\n`);
    const end = DESIGN_KIT_CSS.indexOf('\n  }\n', start);
    if (start < 0 || end < 0) throw new Error(`The design kit has no ${selector} tokens`);
    return DESIGN_KIT_CSS.slice(start, end + 4).replace(/^ {2}/gm, '');
  };
  return `${block(':root')}\n${block('.dark')}`;
}

/** Writes the kit where src/styles.css imports it from. */
function writeKit(root) {
  const file = path.join(root, KIT_PATH);
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === KIT_CSS) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, KIT_CSS);
}

function starterConfig() {
  const module = { exports: {} };
  new Function('module', tailwindConfig)(module);
  return module.exports;
}

// v1's config, with what a project may change in its own copy of it read off
// the :root variables of its stylesheet instead: colours, typefaces and the
// four type sizes. With none of them set the config compiles as v1's does.
function configFor(root, css) {
  const config = starterConfig();
  const { colors, fontSize } = config.theme.extend;
  const fontFamily = {};
  const set = new Set();
  css.walkDecls(/^--/, ({ parent, prop, value }) => {
    if (!parent.selectors?.includes(':root')) return;
    const name = prop.slice(2);
    set.add(prop);
    if (/^\d{1,3}\s+\d{1,3}\s+\d{1,3}$/.test(value.trim())) colors[name] ||= `rgb(var(${prop}) / <alpha-value>)`;
    if (name.startsWith('font-')) fontFamily[name.slice(5)] = `var(${prop})`;
  });
  for (const [name, [size, { lineHeight, fontWeight }]] of Object.entries(fontSize)) {
    const own = (part, value) => (set.has(`--text-${name}${part}`) ? `var(--text-${name}${part})` : value);
    const weight = own('-weight', fontWeight);
    fontSize[name] = [own('', size), { lineHeight: own('-line', lineHeight), ...(weight ? { fontWeight: weight } : {}) }];
  }
  return {
    ...config,
    content: [path.join(root, 'index.html'), path.join(root, 'src/**/*.{ts,tsx}')],
    theme: { ...config.theme, extend: { ...config.theme.extend, colors, fontSize, fontFamily } },
  };
}

/** PostCSS plugins for a project's stylesheets. Nothing happens to one without the kit. */
function postcssPlugins(root) {
  return [async function designKit(css, result) {
    let used = false;
    css.walkAtRules(/^(tailwind|apply)$/, () => { used = true; return false; });
    if (!used) return;
    for (const run of require('tailwindcss')(configFor(root, css)).plugins) await run(css, result);
  }];
}

module.exports = {
  KIT_PATH, KIT_IMPORT, STYLES_PATH, KIT_CSS, CLAUDE_SECTION,
  skillText, skillFiles, tokenBlocks, writeKit, postcssPlugins,
};
