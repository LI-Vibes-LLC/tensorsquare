import { execFileSync } from 'node:child_process';
import test from 'node:test';

test('technical tables match the source', () => {
  execFileSync(process.execPath, ['scripts/reference.mjs', '--check']);
});
