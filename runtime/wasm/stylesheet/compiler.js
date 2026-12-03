'use strict';
// Tailwind 3.4.17 as its CLI runs for `tailwindcss -c <config> -i <input>
// -o public/tailwind.css [--minify]` (lib/cli/build/plugin.js): postcss-import
// (with the CLI's own handling of `@import "tailwindcss/..."`), tailwindcss,
// the CLI's formatting when not minified, autoprefixer and, with --minify,
// cssnano, the last two the copies the CLI carries (tailwindcss/peers). The
// project's files are read from the job, never from a disk (shims/fs.js),
// and its config is the runner's bundle of tailwind.config.js, evaluated
// here, inside this instance: the only project code that runs.
//
// The job: { files: { "<path from the root>": "<text>" }, config: "<CommonJS
// source>" | null, input: "<path>" | null, minify, autoprefixer }.

const fsShim = require('./shims/fs.js');
const postcss = require('postcss');
const tailwind = require('tailwindcss');
const peers = require('tailwindcss/peers/index.js');
const { formatNodes } = require('tailwindcss/lib/cli/build/utils.js');
const preflight = require('tailwindcss/lib/css/preflight.css');

const ROOT = '/app';
// Where the bundle tells Tailwind it lives (__dirname, build.sh): its preflight is read there.
const OWN = '/tailwindcss/lib';
// What a config may require: Tailwind's own modules, as its CLI resolves them.
const PROVIDED = new Map([
  ['tailwindcss/colors', () => require('tailwindcss/colors')],
  ['tailwindcss/defaultTheme', () => require('tailwindcss/defaultTheme')],
  ['tailwindcss/defaultConfig', () => require('tailwindcss/defaultConfig')],
  ['tailwindcss/plugin', () => require('tailwindcss/plugin')],
  ['tailwindcss/resolveConfig', () => require('tailwindcss/resolveConfig')],
]);

function evalConfig(source) {
  const module = { exports: {} };
  const req = (name) => {
    const key = String(name).replace(/\.js$/, '');
    const get = PROVIDED.get(key);
    if (!get) throw new Error(`tailwind.config.js requires ${name}, which the stylesheet build does not have (it has ${[...PROVIDED.keys()].join(', ')})`);
    return get();
  };
  new Function('module', 'exports', 'require', source)(module, module.exports, req);
  const c = module.exports;
  return c && c.__esModule ? c.default : c;
}

// The CLI's own: an `@import "tailwindcss/..."` is kept for Tailwind, not inlined.
const IMPORT_COMMENT = '__TAILWIND_RESTORE_IMPORT__: ';
const keepTailwindImports = (root) => {
  root.walkAtRules('import', (rule) => {
    if (rule.params.slice(1).startsWith('tailwindcss/')) {
      rule.after(postcss.comment({ text: IMPORT_COMMENT + rule.params }));
      rule.remove();
    }
  });
};
const restoreTailwindImports = (root) => {
  root.walkComments((rule) => {
    if (rule.text.startsWith(IMPORT_COMMENT)) {
      rule.after(postcss.atRule({ name: 'import', params: rule.text.replace(IMPORT_COMMENT, '') }));
      rule.remove();
    }
  });
};

async function compile(job) {
  const files = new Map();
  for (const [rel, text] of Object.entries(job.files || {})) files.set(`${ROOT}/${rel}`, text);
  files.set(`${OWN}/css/preflight.css`, preflight);
  fsShim.mount(files);
  const config = job.config ? evalConfig(job.config) : {};
  const input = job.input ? `${ROOT}/${job.input}` : null;
  const css = input ? files.get(input) : '@tailwind base; @tailwind components; @tailwind utilities';
  if (css == null) throw new Error(`the stylesheet's input ${job.input} is not in the project`);
  const plugins = [
    keepTailwindImports,
    require('postcss-import')(),
    restoreTailwindImports,
    tailwind(config),
    !job.minify && formatNodes,
    job.autoprefixer !== false && peers.lazyAutoprefixer(),
    job.minify && peers.lazyCssnano()({ preset: ['default', { cssDeclarationSorter: false }] }),
  ].filter(Boolean);
  const result = await postcss(plugins).process(css, { from: input || undefined, to: `${ROOT}/public/tailwind.css` });
  return result.css;
}

module.exports = { compile };
