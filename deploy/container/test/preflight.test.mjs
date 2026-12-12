// I2 (one release identity): deploy/preflight.sh, the check every sheet starts with. The release is named once, in a
// release.env outside the tree; a checkout must be exactly that commit with nothing else in it, and a running Square
// must report that commit (`tensorsquare version`).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const PREFLIGHT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../preflight.sh');

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

/** A checkout with one commit and an ignore rule; release.env beside it (outside the tree). */
function checkout() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-'));
  const repo = path.join(base, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q');
  fs.writeFileSync(path.join(repo, 'README.md'), 'x\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored/\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'one');
  const commit = git(repo, 'rev-parse', 'HEAD');
  const env = path.join(base, 'release.env');
  fs.writeFileSync(env, `RELEASE_COMMIT=${commit}\nRELEASE_IMAGE=localhost/tensorsquare:${commit}\n`);
  return { base, repo, commit, env };
}

const run = (cwd, args, input) => spawnSync('sh', [PREFLIGHT, ...args], { cwd, input, encoding: 'utf8' });

test('a checkout at the release commit with nothing else in it passes', () => {
  const c = checkout();
  const r = run(c.repo, [c.env]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(c.commit));
});

test('another commit, a changed, untracked or ignored file, each refused before anything is written', () => {
  const cases = [
    ['another commit', (c) => { fs.writeFileSync(path.join(c.repo, 'b'), 'b'); git(c.repo, 'add', 'b'); git(c.repo, 'commit', '-q', '-m', 'two'); }, /not the release/],
    ['a changed file', (c) => fs.writeFileSync(path.join(c.repo, 'README.md'), 'changed\n'), /changed, untracked or ignored/],
    ['a staged file', (c) => { fs.writeFileSync(path.join(c.repo, 'README.md'), 'staged\n'); git(c.repo, 'add', 'README.md'); }, /changed, untracked or ignored/],
    ['an untracked file', (c) => fs.writeFileSync(path.join(c.repo, 'new.txt'), 'n'), /changed, untracked or ignored/],
    ['an ignored file (a build would still see it)', (c) => { fs.mkdirSync(path.join(c.repo, 'ignored')); fs.writeFileSync(path.join(c.repo, 'ignored', 'x.tbbk'), 'secret'); }, /changed, untracked or ignored/],
  ];
  for (const [name, change, msg] of cases) {
    const c = checkout();
    change(c);
    const r = run(c.repo, [c.env]);
    assert.notEqual(r.status, 0, name);
    assert.match(r.stdout + r.stderr, msg, name);
  }
});

test('release.env must name one full commit (the image is derived from it: consult 2); CRLF is read', () => {
  const c = checkout();
  for (const [text, msg] of [
    ['', /names no RELEASE_COMMIT/],
    [`RELEASE_COMMIT=${c.commit.slice(0, 12)}\n`, /names no RELEASE_COMMIT/],
    ['RELEASE_COMMIT=stable\n', /names no RELEASE_COMMIT/],
    [`RELEASE_COMMIT=${c.commit}\nRELEASE_COMMIT=${'0'.repeat(40)}\n`, /more than one/],
  ]) {
    fs.writeFileSync(c.env, text);
    const r = run(c.repo, [c.env]);
    assert.notEqual(r.status, 0, text);
    assert.match(r.stdout + r.stderr, msg, text);
  }
  fs.writeFileSync(c.env, `RELEASE_COMMIT=${c.commit}\r\n`);
  assert.equal(run(c.repo, [c.env]).status, 0, 'a release.env saved on Windows');
  fs.writeFileSync(c.env, `RELEASE_COMMIT=${c.commit}\nRELEASE_IMAGE=anything\n`);
  assert.equal(run(c.repo, [c.env]).status, 0, 'an old RELEASE_IMAGE line is ignored: the image is derived from the commit');
  assert.notEqual(run(c.repo, [path.join(c.base, 'missing.env')]).status, 0);
  assert.notEqual(run(c.repo, []).status, 0);
});

test('--running: a running Square must report the release commit (tensorsquare version on stdin)', () => {
  const c = checkout();
  const ok = run(c.base, [c.env, '--running'], `commit ${c.commit}\nimage localhost/tensorsquare:${c.commit}\n`);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  for (const input of [`commit ${'0'.repeat(40)}\n`, 'commit unknown\n', '', `image x\n`, `commit ${c.commit}\ncommit ${'0'.repeat(40)}\n`]) {
    const r = run(c.base, [c.env, '--running'], input);
    assert.notEqual(r.status, 0, input);
    assert.match(r.stdout + r.stderr, /not the release/, input);
  }
  // Outside any checkout: --running needs none, the checkout form refuses.
  assert.notEqual(run(c.base, [c.env]).status, 0);
  assert.notEqual(run(c.repo, [c.env, '--other']).status, 0);
});

test('QC-j1-r3-23: a clone holding a replaced commit (refs/replace) is refused, and the check never follows one', () => {
  const c = checkout();
  // Another tree under the release's id: git replace <release> <other commit>.
  fs.writeFileSync(path.join(c.repo, 'README.md'), 'another tree\n');
  git(c.repo, 'commit', '-q', '-am', 'other');
  const other = git(c.repo, 'rev-parse', 'HEAD');
  git(c.repo, 'reset', '-q', '--hard', c.commit);
  git(c.repo, 'replace', c.commit, other);
  const r = run(c.repo, [c.env]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /replaced objects/);
});

test('QC-j1-r8-26: a file the index marks assume-unchanged or skip-worktree, changed, is refused, naming git update-index; unmarked it is caught as changed', () => {
  for (const [flag, undo, tag] of [['--assume-unchanged', '--no-assume-unchanged', /^h README\.md$/m], ['--skip-worktree', '--no-skip-worktree', /^S README\.md$/m]]) {
    const c = checkout();
    git(c.repo, 'update-index', flag, 'README.md');
    fs.writeFileSync(path.join(c.repo, 'README.md'), 'changed, unseen by git status\n');
    assert.equal(git(c.repo, 'status', '--porcelain', '--ignored', '--untracked-files=all'), '', `${flag}: git status itself sees nothing`);
    const r = run(c.repo, [c.env]);
    assert.notEqual(r.status, 0, flag);
    assert.match(r.stderr, /tells git not to check some files for changes .*git update-index --no-assume-unchanged <file> or git update-index --no-skip-worktree <file>/, flag);
    assert.match(r.stderr, tag, flag);
    git(c.repo, 'update-index', undo, 'README.md');
    const again = run(c.repo, [c.env]);
    assert.notEqual(again.status, 0);
    assert.match(again.stderr, /changed, untracked or ignored/, `${flag}: unmarked, the change is seen`);
  }
});

test('QC-j1-r9-27: git is the checkout\u2019s own: variables pointing at another clean clone of the release, or a run below the top, are refused', () => {
  const c = checkout();
  const other = path.join(c.base, 'other');
  git(c.base, 'clone', '-q', `file://${c.repo}`, other);
  fs.writeFileSync(path.join(c.repo, 'README.md'), 'changed here\n');
  for (const env of [{ GIT_DIR: path.join(other, '.git'), GIT_WORK_TREE: other }, { GIT_DIR: path.join(other, '.git'), GIT_WORK_TREE: other, GIT_INDEX_FILE: path.join(other, '.git', 'index') }]) {
    const r = spawnSync('sh', [PREFLIGHT, c.env], { cwd: c.repo, encoding: 'utf8', env: { ...process.env, ...env } });
    assert.notEqual(r.status, 0, JSON.stringify(env) + r.stdout);
    assert.match(r.stderr, /changed, untracked or ignored/, 'this checkout is the one looked at');
  }
  fs.mkdirSync(path.join(c.repo, 'sub'));
  const r = run(path.join(c.repo, 'sub'), [c.env]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /run this from the top of the release's checkout/);
});

test('QC-j1-r10-9: every GIT_* setting is dropped: core.fileMode=false through GIT_CONFIG_COUNT doesn\u2019t hide a lost executable bit', () => {
  const c = checkout();
  fs.writeFileSync(path.join(c.repo, 'run.sh'), '#!/bin/sh\n', { mode: 0o755 });
  git(c.repo, 'add', 'run.sh');
  git(c.repo, 'commit', '-q', '-m', 'two');
  const commit = git(c.repo, 'rev-parse', 'HEAD');
  const env = path.join(c.base, 'release2.env');
  fs.writeFileSync(env, `RELEASE_COMMIT=${commit}\n`);
  assert.equal(run(c.repo, [env]).status, 0, 'the release as it is');
  fs.chmodSync(path.join(c.repo, 'run.sh'), 0o644);
  const vars = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.fileMode', GIT_CONFIG_VALUE_0: 'false' };
  assert.equal(spawnSync('git', ['status', '--porcelain'], { cwd: c.repo, encoding: 'utf8', env: { ...process.env, ...vars } }).stdout, '', 'git itself sees nothing with them');
  const r = spawnSync('sh', [PREFLIGHT, env], { cwd: c.repo, encoding: 'utf8', env: { ...process.env, ...vars } });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /changed, untracked or ignored/);
});

test('QC-j1-r11-10: a clone\u2019s own core.fileMode=false doesn\u2019t hide a lost executable bit', () => {
  const c = checkout();
  fs.writeFileSync(path.join(c.repo, 'run.sh'), '#!/bin/sh\n', { mode: 0o755 });
  git(c.repo, 'add', 'run.sh');
  git(c.repo, 'commit', '-q', '-m', 'two');
  const env = path.join(c.base, 'release2.env');
  fs.writeFileSync(env, `RELEASE_COMMIT=${git(c.repo, 'rev-parse', 'HEAD')}\n`);
  git(c.repo, 'config', 'core.fileMode', 'false');
  fs.chmodSync(path.join(c.repo, 'run.sh'), 0o644);
  assert.equal(git(c.repo, 'status', '--porcelain'), '', 'git itself sees nothing');
  const r = run(c.repo, [env]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /changed, untracked or ignored/);
});

test('QC-j1-r7-o2: a shallow clone is refused, naming git fetch --unshallow; a full clone of it passes', () => {
  const c = checkout();
  fs.writeFileSync(path.join(c.repo, 'README.md'), 'y\n');
  git(c.repo, 'commit', '-q', '-am', 'two');
  const commit = git(c.repo, 'rev-parse', 'HEAD');
  const env = path.join(c.base, 'release2.env');
  fs.writeFileSync(env, `RELEASE_COMMIT=${commit}\n`);
  const shallow = path.join(c.base, 'shallow');
  git(c.base, 'clone', '-q', '--depth', '1', `file://${c.repo}`, shallow);
  const r = run(shallow, [env]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /this clone is shallow .*git fetch --unshallow/);
  git(shallow, 'fetch', '-q', '--unshallow');
  assert.equal(run(shallow, [env]).status, 0);
});
