// Consult 2 J6 (QC-j1-r2-1 = o3): the drill's evidence names the release. container-drill.sh takes release.env first,
// runs the preflight before anything else (a clean checkout of exactly that commit), and prints `release <commit>
// <tree>` as its first line. No HEAD, DRILL_COMMIT or DRILL_TAG decides what is drilled. These cases stop before any
// container, volume or port is touched (a stand-in podman on PATH would log a call). Each run is cut off at 20 s: a drill
// script that ignored its release.env would otherwise run on.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const DRILL = path.join(ROOT, 'deploy/test/container-drill.sh');

const made = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

function stubbed() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'drill-entry-'));
  made.push(d);
  const log = path.join(d, 'calls.log');
  for (const b of ['podman', 'ss', 'curl']) fs.writeFileSync(path.join(d, b), `#!/bin/sh\necho "${b} $*" >> ${log}\n`, { mode: 0o755 });
  return { d, log, env: { ...process.env, PATH: `${d}:${process.env.PATH}`, DRILL_PODMAN: path.join(d, 'podman') } };
}

test('no release.env: refused with its usage, before anything', () => {
  const s = stubbed();
  const r = spawnSync('bash', [DRILL], { cwd: ROOT, encoding: 'utf8', env: s.env, timeout: 20_000 });
  assert.equal(r.status, 2);
  assert.match(r.stdout + r.stderr, /usage: bash deploy\/test\/container-drill\.sh <release\.env>/);
  assert.doesNotMatch(r.stdout, /^release /m);
  assert.equal(fs.existsSync(s.log), false, 'nothing was called');
});

test('a release.env this checkout is not: refused by the preflight, before anything; nothing printed as the release', () => {
  const s = stubbed();
  const env = path.join(s.d, 'release.env');
  fs.writeFileSync(env, `RELEASE_COMMIT=${'0'.repeat(40)}\n`);
  const r = spawnSync('bash', [DRILL, env], { cwd: ROOT, encoding: 'utf8', env: s.env, timeout: 20_000 });
  assert.equal(r.status, 2);
  assert.match(r.stdout + r.stderr, /preflight:/);
  assert.doesNotMatch(r.stdout, /^release /m);
  assert.equal(fs.existsSync(s.log), false, 'nothing was called');
});

test('the drill names what it drills only through release.env: no HEAD, DRILL_COMMIT or DRILL_TAG; the release line first', () => {
  const src = fs.readFileSync(DRILL, 'utf8');
  assert.doesNotMatch(src, /DRILL_COMMIT|DRILL_TAG|rev-parse HEAD/);
  const first = src.indexOf('echo "release $COMMIT');
  assert.ok(first > 0, 'prints the release');
  for (const later of ['drill_init container-drill', 'port_free ||', 'build.sh --drill']) assert.ok(src.indexOf(later) > first, `${later} comes after the release line`);
  assert.ok(src.indexOf('deploy/preflight.sh') < first, 'the preflight comes before it');
});
