// TensorBank's places for the Square's palette and signposts (B24): read from the Bank's own registry
// (bank/apps/web/src/destinations.ts, never retyped), as a Bank inside a Square has it, written to
// apps/web/src/bank-destinations.json. Run after a Bank upstream pull, where Node is installed:
//   node dev/bank-destinations.mjs           writes the file
//   node dev/bank-destinations.mjs --print   prints it (the staleness test compares this with the file: b24.test.ts)
// The registry is bundled with the esbuild Vite already brings, built as the Square builds it (base /bank/): the fork's
// Square mode is its own places.ts (bank/apps/web/src/square/places.ts, which leaves out the places the Square owns or
// refuses, QC77-2, QC77-4), so the Bank's own registry and this one leave out the same. Its other app imports are
// stubbed: the router (never called here) and the icons (types only).
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = 'bank/apps/web/src/destinations.ts';
const OUT = 'apps/web/src/bank-destinations.json';

const PLACES = 'bank/apps/web/src/square/places.ts';

const STUBS = {
  './router': 'export function navigate() {}',
  './components/Icon': 'export {};',
};

/** esbuild, as Vite (apps/web's) has it: pnpm keeps it beside vite, not at the root. */
function esbuild() {
  const vite = fs.realpathSync(path.join(root, 'apps/web/node_modules/vite'));
  return createRequire(path.join(vite, 'package.json'))('esbuild');
}

/** The JSON, ASCII only (anything else as \u escapes), so it reads the same through any shell or copy. */
function ascii(json) {
  return json.replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

export async function bankDestinations() {
  const out = await esbuild().build({
    entryPoints: [path.join(root, SOURCE)],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'neutral',
    target: 'es2022',
    logLevel: 'silent',
    // The Square's build of the Bank (vite build --base /bank/): Square mode.
    define: { 'import.meta.env.BASE_URL': '"/bank/"' },
    plugins: [
      {
        name: 'square-stubs',
        setup(b) {
          // The fork's Square mode without its React parts: places.ts, which square.tsx re-exports.
          b.onResolve({ filter: /^\.\/square\/square$/ }, () => ({ path: path.join(root, PLACES) }));
          b.onResolve({ filter: /^\.\/(router|components\/Icon)$/ }, (a) => ({ path: a.path, namespace: 'stub' }));
          b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: STUBS[a.path], loader: 'js' }));
        },
      },
    ],
  });
  const module = { exports: {} };
  new Function('module', 'exports', out.outputFiles[0].text)(module, module.exports);
  const { DESTINATIONS, SECTIONS } = module.exports;
  const sectionLabel = (id) => SECTIONS.find((s) => s.id === id)?.label ?? id;
  // Already without the places the Square owns or refuses (places.ts inSquarePlace, destinations.ts's own filter).
  const places = DESTINATIONS.map((d) => ({
    id: d.id,
    label: d.label,
    path: d.path,
    group: d.group ?? null,
    to: d.to,
    verb: d.verb ?? null,
    description: d.description,
    synonyms: d.synonyms,
    kind: d.kind,
    section: sectionLabel(d.section),
    icon: d.icon,
  }));
  return `${ascii(JSON.stringify({ source: SOURCE, places }, null, 2))}\n`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const text = await bankDestinations();
  if (process.argv.includes('--print')) process.stdout.write(text);
  else {
    fs.writeFileSync(path.join(root, OUT), text);
    console.log(`wrote ${OUT}`);
  }
}
