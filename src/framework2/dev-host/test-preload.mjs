// Loaded before an app's tests by `social-vibecoding app test` (node
// --import): `homeroom/test` resolves to the dev host's test module, and a
// project file is read as ESM when it has import or export statements, as
// the build reads it, whatever package.json says or lacks.

import fs from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const acorn = require('acorn');
const TEST_MODULE = new URL('./test-module.mjs', import.meta.url).href;
const project = process.env.HOMEROOM_DEV_PROJECT ? pathToFileURL(process.env.HOMEROOM_DEV_PROJECT).href.replace(/\/?$/, '/') : null;

function formatOf(source) {
  try {
    const tree = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
    return tree.body.some((n) => /^(Import|Export)/.test(n.type)) ? 'module' : 'commonjs';
  } catch {
    return 'commonjs';
  }
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'homeroom/test') return { url: TEST_MODULE, format: 'module', shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (project && url.startsWith(project) && !url.includes('/node_modules/') && url.endsWith('.js')) {
      const source = fs.readFileSync(fileURLToPath(url), 'utf8');
      return { format: formatOf(source), source, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});
