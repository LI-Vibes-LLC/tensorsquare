import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';

// QC-b2-rc3-1 and rc3-14 (B2 consult 3, class T): install.sh's vault-key check, run as the script runs it (bash, set
// -euo pipefail), on a first install (no env file yet) and with the plan's files under a quoted TS_SECRETS_DIR. The
// block is taken from the script itself; only the two helpers that need root or a database are stood in for.

const SCRIPT = fs.readFileSync(path.resolve(import.meta.dirname, '../../../deploy/install.sh'), 'utf8');
const start = SCRIPT.indexOf('if [ ! -s "$TS/keys/$handle/vault.key" ]; then');
const BLOCK = SCRIPT.slice(start, SCRIPT.indexOf('\nfi\n', start) + 4);

let dir = '';
afterEach(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

function run(o: { env?: string; planIn?: 'default' | 'custom' }) {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-install-'));
  const ts = path.join(dir, 'ts');
  const state = path.join(dir, 'state');
  const custom = path.join(dir, 'my secrets');
  fs.mkdirSync(path.join(ts, 'keys', 'demo'), { recursive: true });
  fs.mkdirSync(path.join(ts, 'config'), { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  const envFile = path.join(ts, 'config', 'demo.env');
  if (o.env !== undefined) fs.writeFileSync(envFile, o.env.replaceAll('<custom>', custom));
  if (o.planIn) {
    const plan = path.join(o.planIn === 'custom' ? custom : path.join(state, 'secrets'), 'plan');
    fs.mkdirSync(plan, { recursive: true });
    fs.writeFileSync(path.join(plan, 'tokens.v1'), 'sealed');
  }
  const prog = ['set -euo pipefail', 'sealed_count() { echo 0; }', 'publish_key() { echo published; }', `TS=${JSON.stringify(ts)}; handle=demo; state=${JSON.stringify(state)}; env_file=${JSON.stringify(envFile)}`, BLOCK, 'echo reached-the-end'].join('\n');
  const r = spawnSync('bash', ['-c', prog], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

// The script runs on Linux hosts; a native Windows test run has no bash with these paths (rc4-26).
describe.skipIf(process.platform === 'win32')('install.sh: the vault-key check (QC-b2-rc3-1, rc3-14)', () => {
  it('the block was found in the script', () => {
    expect(start).toBeGreaterThan(0);
    expect(BLOCK).toContain('publish_key');
  });

  it('a first install (no env file yet, nothing sealed) makes the key and goes on', () => {
    const r = run({});
    expect(r, r.err).toMatchObject({ code: 0 });
    expect(r.out).toContain('published');
    expect(r.out).toContain('reached-the-end');
  });

  it('an env file without TS_SECRETS_DIR: the default folder is checked', () => {
    expect(run({ env: 'TS_HANDLE=demo\n' })).toMatchObject({ code: 0 });
    const r = run({ env: 'TS_HANDLE=demo\n', planIn: 'default' });
    expect(r.code).toBe(1);
    expect(r.err).toContain('refusing to make a new one');
  });

  for (const [name, line] of [
    ['plain', 'TS_SECRETS_DIR=<custom>'],
    ['double-quoted', 'TS_SECRETS_DIR="<custom>"'],
    ['single-quoted', "TS_SECRETS_DIR='<custom>'"],
  ])
    it(`the plan's files under a ${name} TS_SECRETS_DIR (with a space in it): refused`, () => {
      const r = run({ env: `TS_HANDLE=demo\n${line}\n`, planIn: 'custom' });
      expect(r.code, r.err).toBe(1);
      expect(r.err).toContain('refusing to make a new one');
    });

  it('every grep assigned in the block (which runs before the env file is written) is guarded under pipefail', () => {
    for (const l of BLOCK.split('\n')) if (/=\$\(.*\bgrep\b/.test(l) && !/^\s*#/.test(l)) expect(l, l.trim()).toMatch(/\|\| true/);
  });
});
