// I1, consult 2 J1 + J2: a build sees only the tracked files of one commit, and the commit rides in that build folder
// (RELEASE: the commit, then the image's name), never as an argument. One tag per build; the drill's images have a name
// of their own; nothing is tagged :latest. --export writes the same folder for a host that builds one. Planted private
// files never leave the checkout. The engine's own ignore file is proven by the drill (i1.context.allow-list).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const BUILD = path.join(ROOT, 'deploy/container/build.sh');
const git = (cwd, ...a) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...a], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
const PRIVATE = ['bank/x.tbbk', 'bank/playbooks/data/s', 'bank/keys/vault.key', 'recovery/p.tar.gpg', '.env', 'apps/a/data/square.db'];

function checkout() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'build-'));
  const repo = path.join(base, 'repo');
  for (const f of ['package.json', 'apps/a/src/a.ts', 'bank/playbooks/p.md']) {
    fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    fs.writeFileSync(path.join(repo, f), f);
  }
  git(repo, 'init', '-q');
  fs.writeFileSync(path.join(repo, '.gitignore'), '*.tbbk\nkeys/\ndata/\nrecovery/\n.env\n*.db\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'one');
  for (const f of PRIVATE) {
    fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    fs.writeFileSync(path.join(repo, f), 'private');
  }
  fs.writeFileSync(path.join(repo, 'apps/a/src/a.ts'), 'changed, not committed');
  fs.writeFileSync(path.join(repo, 'untracked.txt'), 'u');
  return { base, repo, commit: git(repo, 'rev-parse', 'HEAD') };
}
const files = (d) => {
  const out = [];
  const walk = (x, rel) => { for (const e of fs.readdirSync(x, { withFileTypes: true })) { const r = rel ? `${rel}/${e.name}` : e.name; if (e.isDirectory()) walk(path.join(x, e.name), r); else out.push(r); } };
  walk(d, '');
  return out.sort();
};
/** A stand-in engine: logs each build's arguments, the folder's files, its RELEASE and whether it holds DRILL. */
function engine(base) {
  const bin = path.join(base, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const log = path.join(base, 'engine.log');
  fs.writeFileSync(path.join(bin, 'fake-engine'), `#!/bin/sh
if [ "$1" = build ]; then
  for a; do last=$a; done
  { echo "args $*"; echo "dir $last"; (cd "$last" && find . -type f | sort); echo "release $(tr '\\n' ' ' < "$last/RELEASE")"; [ -f "$last/DRILL" ] && echo drill; echo end; } >> ${log}
else echo sha256:0; fi
`, { mode: 0o755 });
  return { env: { ...process.env, ENGINE: path.join(bin, 'fake-engine') }, log: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '') };
}
const run = (c, args, env) => spawnSync('sh', [BUILD, ...args], { cwd: c.repo, encoding: 'utf8', env: env ?? process.env });

test('--export: exactly the commit’s tracked files and RELEASE (the commit, then the image’s name); nothing else', () => {
  const c = checkout();
  const out = path.join(c.base, 'export');
  const r = run(c, ['--export', c.commit, out]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(files(out), ['.gitignore', 'RELEASE', 'apps/a/src/a.ts', 'bank/playbooks/p.md', 'package.json']);
  assert.equal(fs.readFileSync(path.join(out, 'RELEASE'), 'utf8'), `${c.commit}\nlocalhost/tensorsquare:${c.commit}\n`);
  assert.equal(fs.readFileSync(path.join(out, 'apps/a/src/a.ts'), 'utf8'), 'apps/a/src/a.ts', 'the committed text, not the working copy');
});

test('refused: a short id, a branch name, an unknown id, a tag object’s own id, an existing or unmakeable folder, any extra argument', () => {
  const c = checkout();
  git(c.repo, 'tag', '-a', 'v1', '-m', 'v1');
  const tagObject = git(c.repo, 'rev-parse', 'v1');
  assert.notEqual(tagObject, c.commit);
  const e = engine(c.base);
  fs.mkdirSync(path.join(c.base, 'there'));
  for (const args of [
    ['--export', c.commit.slice(0, 12), path.join(c.base, 'x1')],
    ['--export', 'stable', path.join(c.base, 'x2')],
    ['--export', '0'.repeat(40), path.join(c.base, 'x3')],
    ['--export', tagObject, path.join(c.base, 'x4')],
    ['--export', c.commit, path.join(c.base, 'there')],
    ['--export', c.commit, path.join(c.base, 'no', 'such', 'parent')],
    ['--export', c.commit, path.join(c.base, 'x5'), 'extra'],
    [c.commit, '--build-arg', 'TS_COMMIT=0'],
    [c.commit, '-t', 'localhost/tensorsquare'],
    ['--drill', c.commit, 'x'],
    [tagObject],
    [c.commit.slice(0, 7)],
    [],
  ]) {
    const r = run(c, args, e.env);
    assert.notEqual(r.status, 0, args.join(' '));
  }
  assert.equal(e.log(), '', 'nothing was built');
  assert.ok(!fs.existsSync(path.join(c.base, 'x5')));
});

test('a build: the engine is handed a fresh folder holding RELEASE, no build argument, and exactly one tag, by commit', () => {
  const c = checkout();
  const e = engine(c.base);
  const r = run(c, [c.commit], e.env);
  assert.equal(r.status, 0, r.stderr);
  const got = e.log();
  assert.ok(!got.includes(`dir ${c.repo}\n`), 'not the checkout');
  for (const f of PRIVATE) assert.ok(!got.includes(`./${f}\n`), f);
  assert.match(got, /\.\/apps\/a\/src\/a\.ts/);
  assert.match(got, /\.\/RELEASE\n/);
  assert.match(got, new RegExp(`release ${c.commit} localhost/tensorsquare:${c.commit} `));
  assert.doesNotMatch(got, /--build-arg/);
  assert.doesNotMatch(got, /\ndrill\n/);
  const tags = [...got.matchAll(/-t (\S+)/g)].map((m) => m[1]);
  assert.deepEqual(tags, [`localhost/tensorsquare:${c.commit}`]);
});

test('--drill: the drill’s own name and a DRILL marker, one tag; never a production name or :latest', () => {
  const c = checkout();
  const e = engine(c.base);
  const r = run(c, ['--drill', c.commit], e.env);
  assert.equal(r.status, 0, r.stderr);
  const got = e.log();
  assert.match(got, new RegExp(`release ${c.commit} localhost/tensorsquare-drill:${c.commit} `));
  assert.match(got, /\.\/DRILL\n/);
  assert.match(got, /\ndrill\n/);
  assert.deepEqual([...got.matchAll(/-t (\S+)/g)].map((m) => m[1]), [`localhost/tensorsquare-drill:${c.commit}`]);
  assert.doesNotMatch(got, /:latest|tensorsquare\s/);
});

test('the Dockerfile takes no build argument but the stable-branch host’s own commit; RELEASE and DRILL are admitted, never tracked', () => {
  const df = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
  assert.deepEqual(df.split('\n').filter((l) => /^\s*ARG\b/.test(l)).map((l) => l.trim()), ['ARG RAILWAY_GIT_COMMIT_SHA=']);
  assert.doesNotMatch(df, /TS_COMMIT|TS_IMAGE|TS_DRILL_BUILD|^\s*LABEL\b/m);
  const di = fs.readFileSync(path.join(ROOT, '.dockerignore'), 'utf8').split('\n');
  for (const f of ['!RELEASE', '!DRILL']) assert.ok(di.includes(f), f);
  const gi = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8').split('\n');
  for (const f of ['/RELEASE', '/DRILL']) assert.ok(gi.includes(f), `${f}: a checkout holding one fails the preflight`);
  const tracked = spawnSync('git', ['ls-files', '--', 'RELEASE', 'DRILL'], { cwd: ROOT, encoding: 'utf8' });
  if (tracked.status === 0) assert.equal(tracked.stdout.trim(), '');
});

test('QC-j1-r3-23: a clone holding a replaced commit (refs/replace) builds nothing', () => {
  const c = checkout();
  const e = engine(c.base);
  const other = git(c.repo, 'commit-tree', '-m', 'other', `${c.commit}^{tree}`);
  git(c.repo, 'replace', c.commit, other);
  const r = run(c, ['--export', c.commit, path.join(c.base, 'x')], e.env);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /replaced objects/);
  assert.equal(fs.existsSync(path.join(c.base, 'x')), false);
  assert.equal(run(c, [c.commit], e.env).status === 0, false);
  assert.equal(e.log(), '', 'nothing was built');
});

test('QC-j1-r4-29: what git archive takes from outside the commit (info/attributes, the clone’s settings) is refused: nothing built, no folder made', () => {
  const cases = [
    ['an export-ignore line in info/attributes', (c) => fs.writeFileSync(path.join(c.repo, '.git/info/attributes'), 'bank/playbooks/p.md export-ignore\n')],
    ['an export-subst line in info/attributes', (c) => {
      fs.writeFileSync(path.join(c.repo, '.git/info/attributes'), 'package.json export-subst\n');
    }],
    ['a smudge filter from the clone’s settings', (c) => {
      fs.writeFileSync(path.join(c.repo, '.git/info/attributes'), '*.ts filter=swap\n');
      git(c.repo, 'config', 'filter.swap.smudge', 'sed s/a/b/');
    }],
    ['line ends converted by the clone’s settings', (c) => {
      fs.writeFileSync(path.join(c.repo, '.git/info/attributes'), '*.md text eol=crlf\n');
    }],
  ];
  for (const [name, plant] of cases) {
    const c = checkout();
    // export-subst only changes a file that asks for it: give package.json a $Format$ the commit holds.
    if (name.includes('export-subst')) {
      fs.writeFileSync(path.join(c.repo, 'package.json'), '{"v":"$Format:%H$"}\n');
      git(c.repo, 'add', 'package.json');
      git(c.repo, 'commit', '-q', '-m', 'subst');
      c.commit = git(c.repo, 'rev-parse', 'HEAD');
    }
    // A line-end conversion only shows on a file with line ends.
    if (name.includes('line ends')) {
      fs.writeFileSync(path.join(c.repo, 'notes.md'), 'one\ntwo\n');
      git(c.repo, 'add', 'notes.md');
      git(c.repo, 'commit', '-q', '-m', 'notes');
      c.commit = git(c.repo, 'rev-parse', 'HEAD');
    }
    plant(c);
    const e = engine(c.base);
    const r = run(c, ['--export', c.commit, path.join(c.base, 'out')], e.env);
    assert.notEqual(r.status, 0, name);
    assert.match(r.stderr, /git archive wrote other (?:files|bytes) than the commit holds/, `${name}: ${r.stderr}`);
    assert.equal(fs.existsSync(path.join(c.base, 'out')), false, `${name}: no folder made`);
    assert.notEqual(run(c, [c.commit], e.env).status, 0, `${name}: build refused too`);
    assert.equal(e.log(), '', `${name}: nothing built`);
  }
});

test('the commit’s own tree passes, executable bits and links included', () => {
  const c = checkout();
  fs.writeFileSync(path.join(c.repo, 'run.sh'), '#!/bin/sh\necho x\n', { mode: 0o755 });
  fs.symlinkSync('package.json', path.join(c.repo, 'link.json'));
  git(c.repo, 'add', 'run.sh', 'link.json');
  git(c.repo, 'commit', '-q', '-m', 'modes');
  c.commit = git(c.repo, 'rev-parse', 'HEAD');
  const e = engine(c.base);
  const r = run(c, ['--export', c.commit, path.join(c.base, 'out')], e.env);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.statSync(path.join(c.base, 'out', 'run.sh')).mode & 0o100, 'executable kept');
  assert.equal(fs.readlinkSync(path.join(c.base, 'out', 'link.json')), 'package.json');
});

/**
 * A stand-in tar ahead of the real one: TAR_MODE=gitbash sets each extracted file's executable bit from its first bytes
 * (as Git Bash's noacl mount does), flip shows package.json executable in the listing, cut stops a pack part way.
 */
function tarStandIn(base) {
  const real = spawnSync('sh', ['-c', 'command -v tar'], { encoding: 'utf8' }).stdout.trim();
  const bin = path.join(base, 'tarbin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'tar'), `#!/bin/sh
REAL=${real}
case " $* " in
  *" -tvf "*) if [ "$TAR_MODE" = flip ]; then "$REAL" "$@" | sed '/package\\.json$/s/^-rw-/-rwx/'; exit 0; fi ;;
  *" -cf "*|*" -rf "*) if [ "$TAR_MODE" = cut ]; then if [ "$2" = - ]; then "$REAL" "$@" | head -c 3000; else "$REAL" "$@"; head -c 3000 "$2" > "$2.cut"; mv "$2.cut" "$2"; fi; exit 1; fi ;;
esac
"$REAL" "$@"; rc=$?
if [ "$TAR_MODE" = gitbash ]; then
  case " $* " in *" -x"*)
    dir=.; prev=; for a; do [ "$prev" = -C ] && dir=$a; prev=$a; done
    find "$dir" -type f | while IFS= read -r f; do if [ "$(head -c 2 "$f")" = '#!' ]; then chmod +x "$f"; else chmod -x "$f"; fi; done ;;
  esac
fi
exit $rc
`, { mode: 0o755 });
  return bin;
}
function modesCheckout() {
  const c = checkout();
  fs.writeFileSync(path.join(c.repo, 'run.sh'), '#!/bin/sh\necho x\n', { mode: 0o755 });
  fs.writeFileSync(path.join(c.repo, 'plain.sh'), '#!/bin/sh\n# sourced, never run\n', { mode: 0o644 });
  fs.writeFileSync(path.join(c.repo, 'tool.bin'), 'not a script\n', { mode: 0o755 });
  fs.symlinkSync('package.json', path.join(c.repo, 'link.json'));
  git(c.repo, 'add', 'run.sh', 'plain.sh', 'tool.bin', 'link.json');
  git(c.repo, 'commit', '-q', '-m', 'modes');
  c.commit = git(c.repo, 'rev-parse', 'HEAD');
  return c;
}

test('QC-j1-r5-14 = o9: the executable bits and links come from the archive’s listing, so a Git Bash checkout exports the release', () => {
  const c = modesCheckout();
  const e = engine(c.base);
  const bin = tarStandIn(c.base);
  const r = run(c, ['--export', c.commit, path.join(c.base, 'out')], { ...e.env, PATH: `${bin}:${process.env.PATH}`, TAR_MODE: 'gitbash' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(c.base, 'out', 'RELEASE'), 'utf8').split('\n')[0], c.commit);
  // A listing that says another bit than the commit: refused, no folder.
  const d = modesCheckout();
  const f = run(d, ['--export', d.commit, path.join(d.base, 'out')], { ...engine(d.base).env, PATH: `${tarStandIn(d.base)}:${process.env.PATH}`, TAR_MODE: 'flip' });
  assert.notEqual(f.status, 0);
  assert.match(f.stderr, /executable bits or links aren't the commit's/);
  assert.equal(fs.existsSync(path.join(d.base, 'out')), false);
});

test('QC-j1-r5-16: the export is the folder that was checked: a pack that stops part way is refused, and leaves no folder', () => {
  const c = modesCheckout();
  const e = engine(c.base);
  const r = run(c, ['--export', c.commit, path.join(c.base, 'out')], { ...e.env, PATH: `${tarStandIn(c.base)}:${process.env.PATH}`, TAR_MODE: 'cut' });
  assert.notEqual(r.status, 0);
  assert.equal(fs.existsSync(path.join(c.base, 'out')), false, 'no folder left');
});

test('QC-j1-r9-27, -18: build.sh is the clone\u2019s own (no git variable taken; run at its top); --check takes the commit\u2019s tree and refuses any change', () => {
  const c = checkout();
  // Another clone holding a commit this one doesn't: through GIT_DIR it would be exported. Refused here.
  const other = path.join(c.base, 'other');
  git(c.base, 'clone', '-q', `file://${c.repo}`, other);
  fs.writeFileSync(path.join(other, 'extra.txt'), 'x');
  git(other, 'add', 'extra.txt');
  git(other, 'commit', '-q', '-m', 'two');
  const two = git(other, 'rev-parse', 'HEAD');
  let r = run(c, ['--export', two, path.join(c.base, 'out')], { ...process.env, GIT_DIR: path.join(other, '.git'), GIT_WORK_TREE: other });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /is not a commit in this clone/);
  assert.ok(!fs.existsSync(path.join(c.base, 'out')));
  r = spawnSync('sh', [BUILD, '--export', c.commit, path.join(c.base, 'out2')], { cwd: path.join(c.repo, 'apps'), encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /run build\.sh at the top of the release's clone/);
  // --check: an export passes; a changed byte and an extra file are refused.
  const out = path.join(c.base, 'exp');
  assert.equal(run(c, ['--export', c.commit, out]).status, 0);
  assert.equal(run(c, ['--check', c.commit, out]).status, 0, 'the export as it is');
  fs.writeFileSync(path.join(out, 'package.json'), 'changed after the check');
  r = run(c, ['--check', c.commit, out]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /other bytes than the commit holds/);
  fs.writeFileSync(path.join(out, 'package.json'), 'package.json');
  fs.writeFileSync(path.join(out, 'added.js'), 'x');
  r = run(c, ['--check', c.commit, out]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /other files than the commit holds/);
  // An extra directory, empty or nested, is refused too; the export as it is passes again
  fs.rmSync(path.join(out, 'added.js'));
  assert.equal(run(c, ['--check', c.commit, out]).status, 0, 'the export as it is, again');
  for (const d of ['empty-dir', 'apps/empty-nested']) {
    fs.mkdirSync(path.join(out, d), { recursive: true });
    r = run(c, ['--check', c.commit, out]);
    assert.notEqual(r.status, 0, d);
    assert.match(r.stderr, new RegExp(`the folder holds other directories than the commit's \\(> ${d.replace('/', '\\/')}\\): nothing built`), r.stderr);
    fs.rmdirSync(path.join(out, d));
  }
  assert.equal(run(c, ['--check', c.commit, out]).status, 0, 'and once more as it is');
});

test('QC-j1-r10-7: --check refuses a DRILL marker and a RELEASE that isn\u2019t the export\u2019s', () => {
  const c = checkout();
  const out = path.join(c.base, 'exp');
  assert.equal(run(c, ['--export', c.commit, out]).status, 0);
  assert.equal(run(c, ['--check', c.commit, out]).status, 0);
  fs.writeFileSync(path.join(out, 'DRILL'), '');
  let r = run(c, ['--check', c.commit, out]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /holds a DRILL marker/);
  fs.rmSync(path.join(out, 'DRILL'));
  fs.writeFileSync(path.join(out, 'RELEASE'), `${c.commit}\nlocalhost/tensorsquare-drill:${c.commit}\n`);
  r = run(c, ['--check', c.commit, out]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /RELEASE isn't the export's/);
});

test('QC-j1-r5-14: a path a listing can’t give back as it is (a space) is refused before anything is built', () => {
  const c = checkout();
  fs.writeFileSync(path.join(c.repo, 'a name.txt'), 'x');
  git(c.repo, 'add', 'a name.txt');
  git(c.repo, 'commit', '-q', '-m', 'space');
  c.commit = git(c.repo, 'rev-parse', 'HEAD');
  const e = engine(c.base);
  const r = run(c, ['--export', c.commit, path.join(c.base, 'out')], e.env);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /a path this build can't check from its listing/);
  assert.equal(fs.existsSync(path.join(c.base, 'out')), false);
});
