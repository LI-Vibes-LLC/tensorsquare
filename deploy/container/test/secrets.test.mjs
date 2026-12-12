// QC-j1-r2-6: one list of the names a secret or an owner's data goes by, as the products write them. Each is kept out of
// any build by the ignore file (after the packaged paths come back), none is a tracked file, and the drill plants one of
// each and proves the real engine keeps it out (i1.context.allow-list).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

export const SECRET_NAMES = [
  ['**/*.tbbk', 'a Bank backup'],
  ['**/*.key', 'a key file (seal.key, bank.key, the recovery key, the Bank’s keys)'],
  ['**/*.pem', 'the Square’s identity key (square-identity.pem)'],
  ['**/*.gpg', 'a sealed recovery point'],
  ['**/history-keys.json', 'the history’s signing keys'],
  ['**/recovery-key-once', 'the Square’s one copy of the recovery key'],
  ['**/*recovery-key*', 'a downloaded recovery key (tensorsquare-<handle>-recovery-key.txt)'],
  ['**/tensorsquare-*.json.gz', 'an owner’s export download (tensorsquare-<handle>-<id>.json.gz)'],
  ['**/exp_*.json.gz', 'an owner’s export as the Square keeps it (exp_<id>.json.gz)'],
  ['**/owner-invite-*.txt', 'a first owner’s setup link (owner-invite-<time>-<id>.txt)'],
  ['**/owner-reset-*.txt', 'an owner’s reset link (owner-reset-<time>-<id>.txt)'],
  ['**/.env', 'settings'],
  ['**/*.env', 'settings'],
  ['**/*.db', 'a database'],
  ['**/*.db-wal', 'a database’s log'],
  ['**/*.db-shm', 'a database’s shared memory'],
  ['**/keys', 'a keys folder'],
  ['**/secrets', 'a secrets folder'],
  ['**/data', 'a data folder'],
  ['**/backups', 'a backups folder'],
  ['**/custody', 'the history’s custody folder'],
];
/** Tracked files a name above matches, and why each is no secret. */
const NOT_SECRET = { 'bank/deploy/tensorbank.env': 'the Bank’s example settings (no value is a secret); bank/deploy is never admitted to a build' };

/** A `**​/x` ignore pattern as a path test: x, with * within one name, as a whole name anywhere in the path. */
const asRegex = (p) => new RegExp(`(^|/)${p.replace(/^\*\*\//, '').replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')}(/|$)`);

test('every secret name is kept out by the ignore file, after the packaged paths come back', () => {
  const lines = fs.readFileSync(path.join(ROOT, '.dockerignore'), 'utf8').split('\n').map((l) => l.trim());
  const lastAllow = lines.map((l, i) => (l.startsWith('!') ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
  for (const [p, what] of SECRET_NAMES) {
    const at = lines.indexOf(p);
    assert.ok(at > lastAllow, `${p} (${what}) is not excluded after the last allow line`);
  }
});

test('no tracked file is one of them', () => {
  const r = spawnSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' });
  if (r.status !== 0) return;
  const hits = r.stdout.split('\n').filter(Boolean).filter((f) => SECRET_NAMES.some(([p]) => asRegex(p).test(f)) && !Object.hasOwn(NOT_SECRET, f));
  assert.deepEqual(hits, []);
});

test('the drill plants one of each and the real engine must keep it out', () => {
  const src = fs.readFileSync(path.join(ROOT, 'deploy/test/container-drill.sh'), 'utf8');
  const block = /for f in (package\.json[\s\S]*?); do/.exec(src)?.[1] ?? '';
  const planted = block.replace(/\\\n/g, ' ').split(/\s+/).filter(Boolean);
  for (const [p, what] of SECRET_NAMES) assert.ok(planted.some((f) => asRegex(p).test(f)), `the drill plants nothing for ${p} (${what})`);
});

test('the matcher itself', () => {
  assert.ok(asRegex('**/*.pem').test('apps/x/square-identity.pem'));
  assert.ok(asRegex('**/keys').test('bank/keys/vault.key'));
  assert.ok(!asRegex('**/keys').test('apps/x/monkeys/a'));
  assert.ok(asRegex('**/tensorsquare-*.json.gz').test('tensorsquare-sq-bak_1.json.gz'));
  assert.ok(!asRegex('**/*.db').test('apps/x/a.dbx'));
});
