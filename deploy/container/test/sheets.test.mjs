// I2 and consult 2 J5: every run sheet handed to the owner or a reviewer names its release only through release.env
// (written once, outside the tree) and holds no deploy line of its own: deploying is deploy/container/deploy.sh, which
// runs the preflight and stops at the first failure. No commit id, no working branch, no image without its tag.
// The sheets live outside the tree; the gate names them in RELEASE_SHEETS (comma-separated paths).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { deployLines } from './deploy-lines.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** A commit id or a prefix of one: 7 to 40 hex characters with a digit and a letter. */
const HEX_ID = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/i;
/** A working branch (the release is `stable` at release.env's commit, never a builder's branch). */
const WORK_BRANCH = /\boss\/[\w-]+(?:\.[\w-]+)*/;

export function sheetProblems(name, text) {
  const out = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((l, i) => {
    const h = HEX_ID.exec(l);
    if (h) out.push(`${name}:${i + 1}: a commit id (${h[0]}): name the release only through release.env`);
    const b = WORK_BRANCH.exec(l);
    if (b) out.push(`${name}:${i + 1}: a working branch (${b[0]}): the release is stable at release.env's commit`);
    if (/localhost\/tensorsquare(?:-drill)?(?![-:\w])|localhost\/tensorsquare(?:-drill)?:latest\b/.test(l)) out.push(`${name}:${i + 1}: an image without its commit tag (bare, or :latest)`);
  });
  for (const [n, what] of deployLines(text)) out.push(`${name}:${n}: ${what}: deploy only with deploy/container/deploy.sh`);
  if (!/release\.env/.test(text)) out.push(`${name}: names no release.env (the release is named only there)`);
  return out;
}

/**
 * Consult 2 T3: a run sheet holds no installer. In its code blocks: no heredoc, no `rm -rf`, no `systemctl`, no
 * `install.sh`, no path under the live code root or the live bin, no `rmi` of the product's image. What a trial installs
 * and removes is a tested script (deploy/test/road-trial.sh, systemd-trial.sh); the sheet only calls it. Prose may name
 * them (to say what the script does); a code block may not run them. Checked on the run sheets (RELEASE_SHEETS) only:
 * the in-tree texts above have their own rules (a restore's private key folder is removed there by design).
 */
const INSTALLER = [
  [/<<-?\s*['"]?[A-Za-z_]/, 'a heredoc'],
  [/\brm\s+-(?:[a-zA-Z]*r[a-zA-Z]*f|[a-zA-Z]*f[a-zA-Z]*r)\b/, '`rm -rf`'],
  [/\bsystemctl\b/, '`systemctl`'],
  [/\binstall\.sh\b/, '`install.sh`'],
  [/\/srv\/tensorsquare\/(?:src|bin)\b/, 'a path under the live code root or the live bin'],
  [/\brmi\b[^\n]*\blocalhost\/tensorsquare\b/, 'an `rmi` of the product image'],
];
export function installerProblems(name, text) {
  const out = [];
  let inBlock = false;
  text.split(/\r?\n/).forEach((l, i) => {
    if (/^\s*```/.test(l)) {
      inBlock = !inBlock;
      return;
    }
    if (!inBlock) return;
    for (const [re, why] of INSTALLER) if (re.test(l)) out.push(`${name}:${i + 1}: ${why} in a code block: a sheet only calls the tested script`);
  });
  return out;
}

test('T3: each installer rule, planted once in a code block, is caught; the same words in prose are not', () => {
  const block = (cmd) => ['# Steps', '', '1. Save `release.env` beside the clone.', '', '```bash', cmd, '```', ''].join('\n');
  const one = (cmd, re) => {
    const p = installerProblems('x.md', block(cmd));
    assert.equal(p.length, 1, `${cmd}: ${p.join('\n')}`);
    assert.match(p[0], re);
  };
  one("cat > /root/setup.sh <<'SETUP'", /a heredoc/);
  one('rm -rf /var/lib/private/tensorsquare/x', /rm -rf/);
  one('rm -fr /tmp/x', /rm -rf/);
  one('systemctl stop tsqab12cd@x', /systemctl/);
  one('TS_UNIT_PREFIX=tsqx bash deploy/install.sh x 7750', /install\.sh/);
  one('sed s/a/b/ /srv/tensorsquare/src/deploy/instance.env.example', /live code root/);
  one('/srv/tensorsquare/bin/tensorsquare x owner:create', /live code root or the live bin/);
  one('podman rmi localhost/tensorsquare:stable', /rmi/);
  const prose = ['# Steps', '', '1. Save `release.env`.', '2. The script runs install.sh, systemctl and rm -rf for you.', ''].join('\n');
  assert.deepEqual(installerProblems('x.md', prose), []);
  assert.deepEqual(installerProblems('x.md', block('sudo bash deploy/test/road-trial.sh up ../release.env')), []);
});

const OK = ['# Steps', '', '1. Save `release.env` beside the clone.', '2. `sh deploy/container/deploy.sh fly ../release.env ../mine/fly.toml --first`.', ''].join('\n');

test('a sheet that names its release through release.env and deploys only with deploy.sh passes', () => {
  assert.deepEqual(sheetProblems('ok.md', OK), []);
  assert.deepEqual(sheetProblems('ok.md', `${OK}Sizes: 1234567 bytes; a word like deadbeef or facade is not an id. podman exec x y; fly launch --no-deploy.\n`), []);
});

test('each rule on a sheet that breaks only that rule', () => {
  const one = (text, re) => {
    const p = sheetProblems('x.md', text);
    assert.equal(p.length, 1, p.join('\n'));
    assert.match(p[0], re);
  };
  one(OK.replace('beside the clone.', 'beside the clone (at 0badc0de).'), /a commit id \(0badc0de\)/);
  one(OK.replace('beside the clone.', 'beside the clone, e88133e8cf503451896e4e9a1d5d899d178f227b.'), /a commit id/);
  one(OK.replace('beside the clone.', 'beside the clone, on oss/j1.'), /a working branch \(oss\/j1\)/);
  one(OK.replace('Save `release.env` beside the clone.', 'Clone it.').replace('../release.env', '../r'), /names no release\.env/);
  one(`${OK}Then \`podman rmi localhost/tensorsquare:latest\`.\n`, /an image without its commit tag/);
  one(`${OK}For localhost/tensorsquare.\n`, /an image without its commit tag/);
  // Consult 2 J5: no deploy line of the sheet's own.
  one(`${OK}3. \`podman run -d --name x img\`\n`, /an engine run, build or volume/);
  one(`${OK}3. \`docker build .\`\n`, /an engine run, build or volume/);
  one(`${OK}3. \`podman volume create v\`\n`, /an engine run, build or volume/);
  one(`${OK}3. \`docker compose -f deploy/container/compose.yaml up -d\`\n`, /a Compose up/);
  one(`${OK}3. \`podman-compose -f deploy/container/compose.yaml up -d\`\n`, /a Compose up/);
  one(`${OK}3. \`bash deploy/test/compose-trial.sh up ../release.env ../trial; podman compose -f x/compose.yaml up\`\n`, /a Compose up/);
  // The Compose trial's tested script is not a Compose up of the sheet's own.
  assert.deepEqual(sheetProblems('x.md', `${OK}3. \`bash deploy/test/compose-trial.sh up ../release.env ../trial\`\n`), []);
  one(`${OK}3. \`fly deploy ../export --ha=false\`\n`, /a fly deploy/);
  one(`${OK}3. \`--build-arg X=1\`\n`, /a build argument/);
});

/** The deploy texts in the tree: always checked, no setting needed. The guide and the two host files that deploy from
 * this clone name deploy.sh for it; Railway builds the owner's own branch, set to a release commit of `stable`, and
 * its README says how to check what runs. */
export const TREE_SHEETS = ['docs/container.md', 'deploy/railway/README.md', 'fly.toml', 'deploy/container/compose.yaml'];

test('the deploy texts in the tree keep the rules, and deploy with deploy.sh (Railway: check what runs)', () => {
  for (const f of TREE_SHEETS) {
    const text = fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.deepEqual(sheetProblems(f, text), [], f);
    if (f === 'deploy/railway/README.md') assert.match(text, /tensorsquare version[^\n]*\|[^\n]*deploy\/preflight\.sh[^\n]*--running/, `${f}: the running check`);
    else assert.match(text, /sh deploy\/container\/deploy\.sh (?:vps|compose|fly|restore) /, `${f}: deploy.sh`);
  }
});

const sheets = (process.env.RELEASE_SHEETS ?? '').split(',').map((s) => s.trim()).filter(Boolean);

/**
 * Round j1-r4 (QC-j1-r4-32 = o8, -33): what a text says deploy.sh does is what it does. A redeploy or a settings change
 * on the same release takes no pinned point (J7): a paragraph that says such a run takes one, without saying it is
 * only when the release changes, is wrong. And a run sheet removes no image by hand, in prose or a code block: what a
 * trial made, its script removes by the id it recorded (T2).
 */
const PIN_CLAIM = /\btakes? (?:the |a )?pinned point\b|\bredeploy\b[^.]*\btakes it\b/i;
const SAME_RELEASE = /\bredeploy|\bsame command\b|\bsame release\b|\bsettings? change|\bchange a setting/i;
const PIN_QUALIFIED = /\bno (?:new )?pinned point\b|\btakes none\b|\btakes no\b|\bwhen the release changes\b/i;
export function claimProblems(name, text, { runSheet = true } = {}) {
  const out = [];
  for (const p of text.split(/\n\s*\n/).map((x) => x.replace(/\s+/g, ' '))) {
    if (PIN_CLAIM.test(p) && SAME_RELEASE.test(p) && !PIN_QUALIFIED.test(p)) out.push(`${name}: a same-release run said to take a pinned point (it takes none; a pin is taken only when the release changes): "${p.slice(0, 90)}"`);
    // QC-j1-r7-17: a pin taken by hand in the steps of a same-release redeploy (a pin is for an upgrade only).
    if (runSheet && /recovery:now --pin/.test(p) && /\bredeploy/i.test(p) && /same release/i.test(p)) out.push(`${name}: a pin taken by hand beside a same-release redeploy (a pin is for an upgrade): "${p.slice(0, 90)}"`);
  }
  if (runSheet) text.split(/\r?\n/).forEach((l, i) => { if (/\brmi\b/.test(l)) out.push(`${name}:${i + 1}: an image removed by hand: a trial's script removes what it recorded`); });
  return out;
}

test('QC-j1-r4-32, -33: a same-release redeploy said to take a pin is caught, a qualified one passes; rmi anywhere in a run sheet is caught', () => {
  const one = (t, re, opts) => {
    const p = claimProblems('x.md', t, opts);
    assert.equal(p.length, 1, `${t}: ${p.join('\n')}`);
    assert.match(p[0], re);
  };
  one("Part 4's redeploy is the same command without `--first` (it takes the pinned point first).", /a same-release run/);
  one('Take a point first. (On Fly the redeploy below takes it.)', /a same-release run/);
  one('A settings change: run the same command again; it takes a pinned point, then restarts.', /a same-release run/);
  one('Leftover layers are removed by id (`podman rmi <id>`), never by a prune.', /removed by hand/);
  one('```bash\npodman rmi abc\n```', /removed by hand/);
  assert.deepEqual(claimProblems('x.md', "Part 4's redeploy is the same command. It runs the same release, so it takes no pinned point: a pin is taken only when the release changes."), []);
  assert.deepEqual(claimProblems('x.md', 'An upgrade: the command takes a pinned point with the running release, then replaces it.'), [], 'an upgrade does take one');
  assert.deepEqual(claimProblems('x.md', 'Prose naming rmi in a guide.', { runSheet: false }), [], 'rmi only on run sheets');
  one('1. Railway: `<ssh> -- tensorsquare recovery:now --pin`.\n2. Redeploy once: it runs the same release.', /beside a same-release redeploy/);
});

/**
 * QC-j1-r6-o3: from Git Bash, an argument starting with / handed to a Windows program (Railway's SSH command) is
 * rewritten into a Windows path before the remote side sees it. So a remote command after `<ssh> -- ` that names a
 * path goes as one quoted argument of `sh -c`; a command with no such argument (or the local side of a pipe) is free.
 */
export function sshPathProblems(name, text) {
  const out = [];
  for (const m of text.matchAll(/<ssh> -- ([^`\n]*)/g)) {
    const cmd = m[1].split('|')[0].replace(/\s+#.*$/, '').trim();
    // QC-j1-r7 (r6-o3's check first): MSYS_NO_PATHCONV=1 before the command works whether Railway passes an argv or joins
    // the words into one line; sh -c with one quoted argument stays accepted.
    if (text.slice(Math.max(0, m.index - 19), m.index) === 'MSYS_NO_PATHCONV=1 ') continue;
    if (/^sh -c (['"]).*\1$/.test(cmd)) continue;
    if (cmd.split(/\s+/).some((t) => t.startsWith('/'))) out.push(`${name}: a bare /… argument to <ssh> (Git Bash rewrites it; use sh -c '…'): ${m[0]}`);
  }
  return out;
}

test('QC-j1-r6-o3: no remote command for <ssh> passes a bare /… argument (Git Bash rewrites it); sh -c with one quoted argument passes', () => {
  assert.equal(sshPathProblems('x.md', '`<ssh> -- cat /data/keys/a.txt`').length, 1);
  assert.equal(sshPathProblems('x.md', "`<ssh> -- grep ' /data ' /proc/self/mountinfo`").length, 1);
  assert.deepEqual(sshPathProblems('x.md', "`<ssh> -- sh -c 'cat /data/keys/a.txt'`"), []);
  assert.deepEqual(sshPathProblems('x.md', '`MSYS_NO_PATHCONV=1 <ssh> -- cat /data/keys/a.txt`'), []);
  assert.equal(sshPathProblems('x.md', '`MSYS_NO_PATHCONV=0 <ssh> -- cat /data/keys/a.txt`').length, 1);
  assert.deepEqual(sshPathProblems('x.md', '`<ssh> -- tensorsquare version | sh deploy/preflight.sh ../release.env --running`'), []);
  assert.deepEqual(sshPathProblems('x.md', '<ssh> -- tensorsquare owner:invite        # prints the name of a file under /data/keys'), []);
  for (const f of ['deploy/railway/README.md', 'docs/hosting.md', 'docs/container.md']) assert.deepEqual(sshPathProblems(f, fs.readFileSync(path.join(ROOT, f), 'utf8')), [], f);
  for (const f of sheets) assert.deepEqual(sshPathProblems(path.basename(f), fs.readFileSync(f, 'utf8')), [], f);
});

test('the tree’s own texts say a same-release run takes no pin', () => {
  for (const f of TREE_SHEETS) assert.deepEqual(claimProblems(f, fs.readFileSync(path.join(ROOT, f), 'utf8'), { runSheet: false }), [], f);
});

test('the run sheets named by the gate (RELEASE_SHEETS) keep the rules', { skip: sheets.length ? false : 'RELEASE_SHEETS not set: the gate names the sheets' }, () => {
  for (const f of sheets) {
    const text = fs.readFileSync(f, 'utf8');
    assert.deepEqual([...sheetProblems(path.basename(f), text), ...installerProblems(path.basename(f), text), ...claimProblems(path.basename(f), text)], [], f);
  }
});
