// The prompt, the page an agent follows and the guides name one address and commands that exist.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { INSTALLER, SETUP_PAGE } from '../src/setup-site.ts';
import { STEPS } from '../src/setup.ts';

const root = path.resolve(import.meta.dirname, '..'), read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r/g, '');
const prompt = (f: string) => /```text\n([\s\S]*?)```/.exec(read(f))![1]!;

test('Every guide names the two addresses that src/setup-site.ts holds', () => {
  for (const [f, wants] of [['README.md', [SETUP_PAGE, INSTALLER]], ['docs/install.md', [INSTALLER]], ['docs/setup-prompt.md', [SETUP_PAGE]], ['docs/setup-for-agents.md', [SETUP_PAGE, INSTALLER]]] as const) {
    const named = [...new Set([...read(f).matchAll(/https:\/\/[^\s"”)`]+?\/(?:setup\.md|setup-for-agents\.md|install\.sh)\b/g)].map((m) => m[0]))].sort();
    assert.deepEqual(named, [...wants].sort(), `${f}: change it there too`);
  }
  assert.ok(INSTALLER.startsWith(/^RELEASE_URL=(\S+\/)/m.exec(read('install.sh'))![1]!), 'the installer lies beside the notice it asks for');
});

test('The prompt is short, the same everywhere, and asks for no secret', () => {
  assert.equal(prompt('README.md'), prompt('docs/setup-prompt.md'));
  assert.ok(prompt('README.md').trim().split('\n').length <= 8);
  assert.match(prompt('README.md'), /Change nothing yet\. Show me one plan first, with every line that needs sudo in it, and start when I say go\./);
});

test('The page for agents speaks only of commands and steps that are there', () => {
  const page = read('docs/setup-for-agents.md'), cmd = read('bin/tensorsquare');
  for (const [, c] of page.matchAll(/`?(?:^|[`\s/])tensorsquare ([a-z][a-z-]+)/gm)) if (!['for', 'agent'].includes(c!)) assert.match(cmd, new RegExp(`^  ${c}\\)`, 'm'), c);
  for (const [, names] of page.matchAll(/^- \*\*([a-z0-9, ]+):\*\*/gm)) for (const n of names!.split(', ')) assert.ok((STEPS as readonly string[]).includes(n), n);
  assert.ok(page.split(/\s+/).length < 2150, 'short enough to be read whole');
  // What waits for a person is named, and so is every place where an agent on a server got stuck.
  for (const x of ['run.waits', 'nohup', 'enable-linger', '~/.tensorsquare/app/bin/tensorsquare', 'presses **Connect**', 'setup again']) assert.ok(page.includes(x), x);
  // Nothing is piped into a shell, and nothing a page says is run as root.
  for (const f of ['docs/setup-for-agents.md', 'docs/setup-prompt.md', 'docs/install.md', 'README.md']) assert.ok(!/(curl|wget)[^\n]*\|\s*(sudo\s+)?(ba)?sh/.test(read(f)), f);
  for (const f of ['docs/setup-for-agents.md', 'docs/setup-prompt.md']) assert.ok(!/\u2014/.test(read(f)), f);
});
