import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

test('Every press on a screen is sent as a press: a call to something the owner does always has a body', () => {
  const root = path.join(import.meta.dirname, '..'), server = fs.readFileSync(path.join(root, 'src/app.ts'), 'utf8'), acts = new Set([...server.slice(server.indexOf('const acts:')).matchAll(/^ {4}'([a-z0-9]+\/[a-z0-9]+)': /gm)].map((m) => m[1]!));
  assert.ok(acts.size > 80, String(acts.size));
  const wrong: string[] = [], unknown: string[] = [];
  for (const f of fs.readdirSync(path.join(root, 'web')).filter((x) => x.endsWith('.js'))) for (const m of fs.readFileSync(path.join(root, 'web', f), 'utf8').matchAll(/\bapi\('([\w]+\/[\w]+)'(\)|,)/g)) {
    if (m[2] === ')') wrong.push(`${f}: ${m[1]}`);
    if (!acts.has(m[1]!)) unknown.push(`${f}: ${m[1]}`);
  }
  assert.deepEqual(wrong, [], 'sent as a question, and answered with "There is nothing at that address"');
  assert.deepEqual(unknown, [], 'not known on the server');
});
