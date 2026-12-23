// What the guides say has to be so: their links lead somewhere, their commands exist, their numbers are the ones in the code, and nothing in here is meant for the people who built it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { FIRST_WORDS } from '../src/bank/bank.ts';

const root = path.join(import.meta.dirname, '..'), read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r/g, '');
const guides = ['README.md', 'CONTRIBUTING.md', 'SECURITY.md', 'site-kit/README.md', ...fs.readdirSync(path.join(root, 'docs')).filter((f) => f.endsWith('.md')).map((f) => `docs/${f}`)];
/** The name GitHub gives a heading. */
const anchors = (f: string) => [...read(f).matchAll(/^#{1,6} (.+)$/gm)].map((m) => m[1]!.toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, '').replace(/ /g, '-'));

test('every link in a guide leads to a file that is here, and to a heading that is in it', () => {
  for (const f of guides) for (const [, to] of read(f).matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^[a-z]+:/i.test(to!) || to === '...') continue;
    const [file, at] = to!.split('#'), there = file ? path.posix.join(path.posix.dirname(f), file) : f;
    assert.ok(fs.existsSync(path.join(root, there)), `${f}: ${to}`);
    if (at) assert.ok(anchors(there).includes(at), `${f}: ${to}`);
  }
});
test('every command a guide names is one the command knows, with that option', () => {
  const cmd = read('bin/tensorsquare'), known = new Set([...cmd.slice(cmd.lastIndexOf('case ')).matchAll(/^ {2}([a-z|-]+)\)/gm)].flatMap((m) => m[1]!.split('|')));
  assert.ok(known.has('go-back') && known.has('uninstall'));
  for (const f of guides) for (const [all, name, option] of read(f).matchAll(/(?:^|`|\s)tensorsquare ([a-z][a-z-]*)(?: (--[a-z-]+))?(?=[\s`.,;:)]|$)/gm)) {
    if (!/`|^tensorsquare|\n/.test(all[0]!) && !all.startsWith('tensorsquare')) continue; // in a sentence it is only the name
    assert.ok(known.has(name!), `${f}: ${all.trim()}`);
    if (option) assert.ok(['bin/tensorsquare', 'bin/cli.ts', 'uninstall.sh', 'install.sh'].some((x) => read(x).includes(option)), `${f}: ${all.trim()}`);
  }
});
test('The guides say how much an agent reads first, as it is', () => {
  const n = FIRST_WORDS.toLocaleString('en-US'), t3 = read('docs/connect-t3.md');
  assert.ok(t3.includes(`about ${n} characters`), `connect-t3.md names ${n}`);
  assert.match(t3, /longer than 500 characters is only named/);
  assert.match(read('src/bank/bank.ts'), /whole\.length <= 500 \?/, 'and that is the number in the code');
  for (const f of guides) assert.doesNotMatch(read(f), /all you settled, with the first message|Up to about 50 decisions go along whole|you need no terminal/, f);
});
test('A signature is promised only for what has one, and the way back from a saved copy is there step by step', () => {
  assert.doesNotMatch(read('docs/updates.md'), /Every version is signed/);
  assert.match(read('docs/updates.md'), /not covered by this[\s\S]*tensorsquare upgrade <folder>/);
  assert.match(read('src/copy.ts'), /tensorsquare-copy\//);
  const b = read('docs/backup.md');
  for (const x of ['tar -xf tensorsquare-copy-', 'tensorsquare-copy/square-', 'cat > ~/.tensorsquare/data/keys/backup.key', 'chmod 600 ~/.tensorsquare/data/keys/backup.key', 'Leave the two beside each other']) assert.ok(b.includes(x), x);
  assert.ok(!/nohup/.test(b));
});
test('Nothing in the repository speaks to the people who built it', () => {
  const text = (d: string): string[] => fs.readdirSync(path.join(root, d), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? text(`${d}/${e.name}`) : /\.(ts|js|mjs|sh|md)$|^tensorsquare$/.test(e.name) ? [`${d}/${e.name}`] : []));
  // This line is part of a step that was released, so it stays as it is. The other one goes with the next change to that file.
  const stays = [/Who was given which version \(A13\)/];
  for (const f of ['README.md', 'CHANGELOG.md', 'CONTRIBUTING.md', 'install.sh', 'uninstall.sh', ...['docs', 'src', 'web', 'bin', 'scripts', 'connector', 'site-kit'].flatMap(text)]) for (const [i, line] of read(f).split('\n').entries()) {
    if (stays.some((x) => x.test(line))) continue;
    assert.doesNotMatch(line, /\((?:[FAGH]\d{1,3}|QC\d+)(?:, |\))|\bround \d\)|not published yet\. Until|\bis not published yet\b.*(?:0\.2|install)|\bbuilder [ABC]\b|src\/lib\/(?!square)|12-site-agreement|branch `?next`?/, `${f}:${i + 1}`);
  }
});
