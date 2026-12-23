// The check inside the site's own build: what does not fit the agreement stops it, so a half page never goes live.
// Cloudflare runs only the build. A check in a test would stop nothing.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { leaks, LOOP, problems, sources, squareJson, squareJsonProblem, type Cuts, type Item, type Reveals, type Test } from './shape.ts';

const DATA = path.join('src', 'data', 'square');
const MOST = 5 * 1024 * 1024;
const walk = (dir: string): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.relative(dir, path.join(e.parentPath, e.name)).replaceAll('\\', '/')).sort() : []);

/** Every file the Square put into this site, and everything that is wrong with them. No folder yet: nothing published, nothing wrong. */
export function read(root: string): { files: Record<string, unknown>; wrong: string[] } {
  const files: Record<string, unknown> = {}, wrong: string[] = [];
  for (const f of walk(path.join(root, DATA))) {
    try {
      files[f] = JSON.parse(fs.readFileSync(path.join(root, DATA, f), 'utf8'));
    } catch {
      wrong.push(`${f}: the file is not JSON.`);
    }
  }
  wrong.push(...problems(files));
  for (const [f, data] of Object.entries(files)) for (const src of sources(data)) {
    const at = fs.statSync(path.join(root, 'public', src), { throwIfNoEntry: false });
    if (!at?.isFile()) wrong.push(`${f}: public${src} is not there.`);
    else if (at.size > MOST) wrong.push(`${f}: public${src} is over 5 MB.`);
    else if (src.endsWith('.mp4') && at.size > LOOP.bytes) wrong.push(`${f}: public${src} is over 2 MB.`);
  }
  return { files, wrong };
}

/**
 * What the built site says about one test: every file whose address has its slug in it, with its text. And from all other
 * files the piece where the names file itself got in, as happens when a page or a script imports the whole data folder.
 */
function about(dist: string, test: Test): Record<string, string> {
  const inside = new RegExp(`${test.id}["'\\\\]*\\s*:\\s*\\{[^}]{0,300}`), out: Record<string, string> = {};
  for (const f of walk(dist)) {
    const text = /\.(html|json|xml|txt|md|js|mjs|css|svg|map)$/i.test(f) ? fs.readFileSync(path.join(dist, f), 'utf8') : '';
    const mine = f.split('/').some((part) => part === test.slug || part.startsWith(`${test.slug}.`)), piece = mine ? text : inside.exec(text)?.[0];
    if (piece !== undefined) out[f] = piece;
  }
  return out;
}
/** Names of open tests in the built site. `more` gives what other pages say about this test: its card, its lines in lists, search and JSON. */
export function leaked(dist: string, files: Record<string, unknown>, more: (test: Test) => Record<string, string> = () => ({})): string[] {
  const names = files['reveals.json'] as Reveals | undefined;
  if (!names) return [];
  return Object.entries(files).filter(([f]) => f.startsWith('tests/')).flatMap(([, d]) => leaks(d as Test, names, { ...about(dist, d as Test), ...more(d as Test) }));
}

const stop = (wrong: string[]) => { if (wrong.length) throw new Error(`The Square's files do not fit, so the build stops:\n- ${wrong.join('\n- ')}`); };

/** For `integrations` in astro.config.ts, after the one that writes _headers. `url` says where a published thing stands on this site, so the Square can open its page. `loops`: the cut this site wants for the loop of each letter. */
export function square(more?: (test: Test) => Record<string, string>, url?: (item: Item) => string | null | undefined, loops?: Cuts) {
  let files: Record<string, unknown> = {};
  return {
    name: 'square',
    hooks: {
      'astro:config:setup': ({ config }: { config: { root: URL } }) => {
        const root = fileURLToPath(config.root), now = read(root);
        stop(now.wrong);
        files = now.files;
        // The mailbox cannot read folders on Cloudflare, so it gets the checked files as one module.
        const at = path.join(root, 'functions', '_files.ts'), text = `// Written by the build. Not for the repository, and never for a page: it holds the names of open tests.\nexport const files: Record<string, unknown> = JSON.parse(${JSON.stringify(JSON.stringify(files))});\n`;
        fs.mkdirSync(path.dirname(at), { recursive: true });
        if (!fs.existsSync(at) || fs.readFileSync(at, 'utf8') !== text) fs.writeFileSync(at, text);
      },
      'astro:build:done': ({ dir }: { dir: URL }) => {
        const dist = fileURLToPath(dir), headers = path.join(dist, '_headers');
        stop(leaked(dist, files, more));
        const said = squareJson(files, process.env.CF_PAGES_COMMIT_SHA || 'local', url, loops), bad = squareJsonProblem(said);
        stop(bad ? [bad] : []);
        fs.writeFileSync(path.join(dist, 'square.json'), JSON.stringify(said));
        fs.appendFileSync(headers, '\n/square.json\n  Cache-Control: no-store\n');
      },
    },
  };
}

// By hand, or in the site's own checks: node build.ts <folder of the site>
if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  const { files, wrong } = read(process.argv[2] ?? '.');
  console.log(wrong.length ? wrong.join('\n') : `${Object.keys(files).length} files, and all of them fit.`);
  process.exitCode = wrong.length ? 1 : 0;
}
