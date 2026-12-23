import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { listBackups } from '../src/backup.ts';
import { sendCopy } from '../src/copy.ts';
import { shop } from './square-parts.ts';

test('A download that breaks off is no copy, and does not wait for ever', async (t) => {
  const { p, post } = await shop(t, { demo: false }) as any, dir = path.dirname(p.db.file);
  assert.equal((await post('copy/make', {})).status, 200);
  const { file } = listBackups(dir)[0]!;
  fs.appendFileSync(file, Buffer.alloc(400_000)); // large enough to need more than one piece
  // A browser that stops reading, and then is gone.
  const res = Object.assign(new EventEmitter(), { destroyed: false, writeHead() {}, write() { setTimeout(() => { res.destroyed = true; res.emit('close'); }, 20); return false; }, end() {} }) as any;
  assert.equal(await Promise.race([sendCopy(res, dir, {}), new Promise((ok) => setTimeout(ok, 3000, 'it hangs'))]), false);
});
