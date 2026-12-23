// Somebody who begins today sees less, and somebody who was here before keeps what they had.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { serve } from '../src/main.ts';

test('The side features are hidden in a new Square, stay as the owner set them, and stay on where they were', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-begins-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const open = async (name: string, prepare?: Parameters<typeof serve>[0]['prepare']) => serve({ dataDir: path.join(dir, name), port: 0, botPort: 0, prepare });
  let s = await open('new');
  assert.equal(s.parts.settings.get('more'), false);
  const what = await s.agents.here('how', { question: 'How do I publish a page on my website?' }, '');
  assert.match(what, /hidden now/);
  s.parts.settings.set({ more: true });
  await s.stop();
  s = await open('new');
  assert.equal(s.parts.settings.get('more'), true, 'what the owner chose is not chosen again');
  // One from before this switch: it has steps already, and nothing said about it.
  s.parts.db.run("DELETE FROM settings WHERE key = 'more'");
  await s.stop();
  s = await open('new');
  assert.equal(s.parts.settings.get('more'), true);
  await s.stop();
});
