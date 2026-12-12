// The licence (decided: Apache-2.0): the Apache License 2.0 text unchanged at the root, a NOTICE that covers the
// Square and its TensorBank fork, and both in the image (the drill's a2.image.licence).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (p) => fs.readFileSync(path.join(ROOT, p));

test('LICENSE is the Apache License 2.0, word for word (apache.org/licenses/LICENSE-2.0.txt)', () => {
  assert.equal(createHash('sha256').update(read('LICENSE')).digest('hex'), 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30');
});

test('NOTICE names the licence, the Square and the TensorBank fork in bank/', () => {
  const n = read('NOTICE').toString('utf8');
  assert.match(n, /^TensorSquare\n/);
  // (the publication brief: the copyright holder's one line, the second; its name appears nowhere else in the tree)
  const c = n.split('\n')[1];
  assert.match(c, /^Copyright 2026 \S/);
  assert.doesNotMatch(c, /authors/);
  assert.equal(n.split('\n').filter((l) => /^Copyright /.test(l)).length, 1);
  assert.match(n, /Apache License, Version 2\.0/);
  assert.match(n, /bank\//);
  assert.match(n, /TensorBank/);
  assert.equal(JSON.parse(read('package.json')).license, 'Apache-2.0');
});

test('the image carries both (the Dockerfile copies them into /app)', () => {
  const d = read('Dockerfile').toString('utf8');
  assert.match(d, /for p in LICENSE NOTICE package\.json /);
});
