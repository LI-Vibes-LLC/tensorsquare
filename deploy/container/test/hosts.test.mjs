// A4: the host files (fly.toml, deploy/railway/) hold to the image's own rules. No network: Railway's SDK check of
// railway.ts is a recorded one-off, not part of this test (OS-2).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { HOST_SETTINGS, STOP_GRACE_MS } from '../supervisor.mjs';
import { KEEP } from '../recovery.mjs';
import { deployLines } from './deploy-lines.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

/** The TOML fly.toml uses: comments, [table], [[array of tables]], key = "string" | integer | true | false. */
export function parseToml(text) {
  const root = {};
  let at = root;
  for (const [i, raw] of text.split('\n').entries()) {
    const line = raw.replace(/^\s+|\s+$/g, '');
    if (!line || line.startsWith('#')) continue;
    let m;
    if ((m = /^\[\[([a-z_.]+)\]\]$/.exec(line))) {
      const keys = m[1].split('.');
      let t = root;
      for (const k of keys.slice(0, -1)) t = Array.isArray(t[k]) ? t[k][t[k].length - 1] : (t[k] ??= {});
      const last = keys[keys.length - 1];
      (t[last] ??= []).push((at = {}));
    } else if ((m = /^\[([a-z_.]+)\]$/.exec(line))) {
      let t = root;
      for (const k of m[1].split('.')) t = Array.isArray(t[k]) ? t[k][t[k].length - 1] : (t[k] ??= {});
      at = t;
    } else if ((m = /^([A-Za-z_][A-Za-z0-9_]*) = (?:"([^"\\]*)"|(-?\d+)|(true|false))(?:\s+#.*)?$/.exec(line))) {
      assert.equal(Object.hasOwn(at, m[1]), false, `line ${i + 1}: ${m[1]} set twice`);
      at[m[1]] = m[2] ?? (m[3] !== undefined ? Number(m[3]) : m[4] === 'true');
    } else {
      throw new Error(`fly.toml line ${i + 1}: not in the subset this test reads: ${line}`);
    }
  }
  return root;
}

/** Every setting the supervisor passes on, plus the address and the port it reads itself. */
const ACCEPTED = new Set([...HOST_SETTINGS.square, ...HOST_SETTINGS.bank, 'TS_PUBLIC_URL', 'PORT', 'TS_PORT']);
const accepted = (k) => ACCEPTED.has(k);
const SECRETISH = /KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL/;

test('fly.toml: an ordinary app with one volume at /data, on the image, its health path, always on, stopped by SIGTERM', () => {
  const f = parseToml(read('fly.toml'));
  assert.equal(f.build.dockerfile, 'Dockerfile');
  assert.ok(fs.existsSync(path.join(ROOT, 'Dockerfile')));
  assert.equal(f.kill_signal, 'SIGTERM', "Fly's default is SIGINT");
  assert.ok(f.kill_timeout >= 30 && f.kill_timeout <= 300, 'longer than the supervisor’s 10 s per process; Fly allows 300');
  assert.equal(f.mounts.destination, '/data');
  assert.equal(f.mounts.processes, undefined, 'every Machine mounts it');
  assert.equal(f.mounts.scheduled_snapshots, false, 'a4-1: no whole-disk snapshots (plan sign-ins beside the vault key; no restore rules)');
  assert.doesNotMatch(read('fly.toml').replace(/^#.*snapshots are off.*$/m, ''), /snapshots? as (the )?backups/i, 'never recommended as backups');
  // QC-j1-r2-16: the port the Square listens on is the one Fly's proxy and its check use, set side by side.
  assert.equal(f.env?.PORT, String(f.http_service.internal_port), 'PORT in [env] equals internal_port');
  assert.equal(f.http_service.force_https, true);
  assert.equal(f.http_service.auto_stop_machines, 'off', 'the worker must keep running');
  assert.equal(f.http_service.min_machines_running, 1);
  assert.equal(f.http_service.checks.length, 1);
  assert.equal(f.http_service.checks[0].path, '/healthz');
  assert.equal(f.deploy.strategy, 'rolling', 'canary and bluegreen cannot be used with a volume');
  assert.equal(f.processes, undefined, 'one process group');
  assert.equal(f.services, undefined, 'only http_service');
  const env = f.env ?? {};
  for (const k of Object.keys(env)) {
    assert.ok(accepted(k), `${k}: the supervisor doesn't pass it on`);
    assert.ok(!SECRETISH.test(k), `${k}: a secret is never in fly.toml`);
  }
  assert.equal(env.TS_CLIENT_IP_HEADER, 'fly-client-ip');
  assert.equal(env.TS_TRUST_PROXY, undefined, 'the Square refuses both');
  assert.equal(env.TS_PUBLIC_URL, undefined, 'unset: the app’s own address (supervisor.mjs publicUrl)');
  assert.match(read('fly.toml'), /--ha=false/, 'the steps keep it to one Machine');
});

test('a4-2: the image declares no VOLUME (an engine would make an anonymous one that passes the volume check)', () => {
  assert.doesNotMatch(read('Dockerfile'), /^\s*VOLUME\b/m);
  assert.match('VOLUME /data', /^\s*VOLUME\b/m, 'the pattern itself finds one (a4-rc-15)');
});

// ---- The owner-text guard (a4-qc3, consult 3, class HF) ----
// Each owner instruction has one canonical home: docs/container.md (custody, rollback, the volume, the address header)
// and the Railway README's "Create the project". Every other copy is a pointer. OWNER_TEXTS is every owner-facing text
// about the container and its hosts; any file under deploy/ or a top-level docs/*.md that mentions recovery or /data
// must be on it, or on NOT_OWNER_TEXTS with its reason.
export const OWNER_TEXTS = [
  'docs/container.md',
  'docs/first-job.md',
  // B4's hosted-custody text (J1): read by the same rules.
  'docs/hosting.md',
  'deploy/railway/README.md',
  'deploy/railway/.railway/railway.ts',
  'fly.toml',
  'Dockerfile',
  'deploy/container/compose.yaml',
  // The one deploy (consult 2 J3): the guard reads it as it reads the texts that call it.
  'deploy/container/deploy.sh',
  'deploy/container/entrypoint.sh',
  'deploy/container/supervisor.mjs',
  'deploy/container/recovery.mjs',
  'deploy/container/keys.mjs',
  'deploy/container/point.mjs',
  'apps/web/src/screens/Backups.tsx',
  'apps/square-server/src/backup/recovery.ts',
];
const SYSTEMD = 'the systemd install, documented on its own and frozen with its restore (not the container guide)';
export const NOT_OWNER_TEXTS = {
  'docs/fork-ledger.md': 'the fork’s record of its divergences, for maintainers',
  'deploy/bank.env.example': SYSTEMD,
  'deploy/bin/tensorsquare': SYSTEMD,
  'deploy/check-isolation.sh': SYSTEMD,
  'deploy/hold.sh': SYSTEMD,
  'deploy/install.sh': SYSTEMD,
  'deploy/promote.sh': SYSTEMD,
  'deploy/recovery.sh': SYSTEMD,
  'deploy/transient.sh': SYSTEMD,
  'deploy/systemd/tensor-commons.service': SYSTEMD,
  'deploy/systemd/tensor-embed.service': SYSTEMD,
  'deploy/systemd/tensor-gateway.service': SYSTEMD,
  'deploy/systemd/tensorsquare-bank-backup@.service': SYSTEMD,
  'deploy/systemd/tensorsquare-bank@.service': SYSTEMD,
  'deploy/systemd/tensorsquare-worker@.service': SYSTEMD,
  'deploy/systemd/tensorsquare@.service': SYSTEMD,
};
/** A run sheet (an operator's procedure for a trial, kept outside the tree): checked when the gate names it (A4_RUN_SHEET). */
const RUN_SHEET = process.env.A4_RUN_SHEET;
/** Prose the paragraph rules read; code files (the Dockerfile and the screen included) get the forbidden phrases, the
 * numbers and their own required lines only. */
const PROSE = /\.(md|toml|yaml)$/;
/** Each code file's one owner sentence, which must stay (the screen can't link to the guide). */
/**
 * Each key warning in its home (J1, owner's decision): every line a home must keep, and how many times. A home that
 * loses one fails, whatever else it says. The homes are the guide's custody and restore text, and the Backups screen
 * (which can't link to the guide, so it says them itself).
 */
/** The text between two markers (the first `start`, then the first `end` after it), whitespace folded; '' if either is missing. */
const between = (start, end) => (raw) => {
  const a = raw.indexOf(start);
  const b = a < 0 ? -1 : raw.indexOf(end, a + start.length);
  return a < 0 || b < 0 ? '' : raw.slice(a, b).replace(/\s+/g, ' ');
};
/** The downloaded state's own sentence on the Backups screen. */
const downloadedState = (raw) => /v\.key\.state === 'downloaded'\s*\?\s*'([^']*)'/.exec(raw)?.[1] ?? '';
const KEY_WARNINGS = {
  // Each warning is looked for in its own section or state only (QC-j1-r1-11): moved elsewhere, it counts as missing.
  'docs/container.md': [
    [/keep the recovery key in a password manager, then delete the downloaded key file/, 'custody: the key in a password manager, the downloaded file deleted', between('**The recovery key.**', '**Restore onto')],
    [/keep it somewhere else, apart from the key/, 'custody: a downloaded point kept apart from the key', between('**The recovery key.**', '**Restore onto')],
    [/Never copy `\/data` itself/, 'custody: never a raw copy of /data', between('**The recovery key.**', '**Restore onto')],
    [/keep `recovery\.key` off the host except while you restore, and delete it from there afterwards/, 'restore: the key file deleted after (a4-rc4-1)', between('**Restore onto', '**What the restore does:**')],
    [/Never put it in the folder the points are in/, 'restore: never beside the points (a4-rc4-1)', between('**Restore onto', '**What the restore does:**')],
  ],
  'apps/web/src/screens/Backups.tsx': [
    // The older Backups card points to Recovery points for a copy off the server (a4-rc3-1, a4-rc4-10).
    [/For a copy off this server, use Recovery points/, 'the older Backups card: its pointer to Recovery points', between('export function BackupsCard', 'export function RecoveryCard')],
    // The card's text, the download's message and the downloaded state (a4-rc4-5): each says it, in its own place.
    [/keep the recovery key apart from it, in a password manager, then delete the downloaded key file/, 'the card: the key apart, the downloaded file deleted', between('A sealed copy of this Square', '</p>')],
    [/delete the downloaded key file/, "the download's message: delete the downloaded key file", between('const saveKey', 'return (')],
    [/delete the downloaded key file/, 'the downloaded state: delete the downloaded key file', downloadedState],
  ],
};
/** The branch a host deploys from (J1, owner's decision): `stable`, moved only after a release passes review. */
const STABLE = /`stable`[^.]*\bonly after\b[^.]*review/;
/** I7: a deploy or a build starts here (consult 2 J5: only these are left); such a text names `stable`. */
const DEPLOY_OR_BUILD = /\bdeploy\.sh\b|\bbuild\.sh\b|\bfly launch\b|\brailway up\b|Deploy from GitHub/;
/** Consult 2 J5: lines Builder B rewords onto deploy.sh (consult 2, B's step 2), named until then. */
const J5_PENDING = {};

const asText = (f, raw, prose) => ({ f, raw, prose, paras: raw.split(/\n\s*\n/).map((p) => p.replace(/\s+/g, ' ')) });

function ownerTexts() {
  const out = OWNER_TEXTS.map((f) => asText(f, read(f), PROSE.test(f)));
  if (RUN_SHEET) out.push(asText('the run sheet', fs.readFileSync(RUN_SHEET, 'utf8'), true));
  return out;
}

const FORBIDDEN = [
  [/with (the|its) (recovery )?key\b/i, 'a point kept with its key (keep the key apart)'],
  [/\/data`? whole/i, 'a raw /data copy'],
  [/copy of `?\/data/i, 'a raw /data copy'],
  [/railway link/i, '`railway link` (a populated project: an apply removes what the file does not name)'],
  [/snapshots? as (the )?backups/i, 'host snapshots as backups'],
  // a4-rc3-7: a bare `railway ssh -- …` reaches whatever the folder was linked to (or nothing): the service's own SSH
  // command (dashboard: Copy SSH Command), or one naming --project, --environment and --service.
  [/railway ssh -- /i, 'a bare `railway ssh --` (use the service’s own SSH command)'],
  // a4-rc3-6: apply exactly the plan read, never a fresh one.
  // (rc4-11: the apply's own --plan file, checked in ownerTextProblems against the plan's --out, flags in any order)
  // Consult 2 J2: an image is named by its commit tag, never bare (which is :latest) and never :latest.
  [/localhost\/tensorsquare(?:-drill)?(?![-:\w])|localhost\/tensorsquare(?:-drill)?:latest\b/, 'an image without its commit tag (bare, or :latest)'],
  // I1: the image is built only by deploy/container/build.sh, from one commit's export: never from a working tree.
  [/\b(?:podman|docker) build\b/i, 'a build other than deploy/container/build.sh (a working tree’s other files reach it)'],
  [/--build(?![-\w])/, 'a Compose --build (it builds the working tree): build with deploy/container/build.sh'],
  [/(?:^|\s)context: /, 'a Compose build context: Compose runs the image build.sh made'],
  [/\brailway up\b/i, '`railway up` (uploads the working tree): Railway builds the stable branch from GitHub'],
  // QC-j1-r2-22: a template is made from the project above, never by the CLI with no project bound.
  [/railway templates create/i, '`railway templates create` (a template from no project: use Generate Template from Project)'],
  // a4-rc3-1: the older Backups card left copying a key-holding backup "up to you".
  [/copying it elsewhere is up to you/i, 'a key-holding backup left to be copied anywhere'],
];

/** The rest of a command from `from`: up to an unquoted backtick, comma, semicolon or line end (QC-j1-r2-23). */
export function commandTail(s, from) {
  let q = null;
  let i = from;
  for (; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === q) q = null;
    } else if (c === "'" || c === '"') q = c;
    else if ('`,;\n'.includes(c)) break;
  }
  return s.slice(from, i);
}

/** Words as a POSIX shell splits them: whitespace apart, '…' and "…" quotes removed (no expansion). */
export function shellWords(s) {
  const out = [];
  let cur = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (/\s/.test(c)) {
      if (cur !== null) out.push(cur);
      cur = null;
    } else if (c === "'" || c === '"') {
      const j = s.indexOf(c, i + 1);
      cur = (cur ?? '') + s.slice(i + 1, j < 0 ? s.length : j);
      i = j < 0 ? s.length : j;
    } else cur = (cur ?? '') + c;
  }
  if (cur !== null) out.push(cur);
  return out;
}

/** What the guard finds wrong in one text. Every rule is proven on a planted line below. */
export function ownerTextProblems(t) {
  const out = [];
  const whole = t.paras.join(' ');
  for (const [re, why] of FORBIDDEN) if (re.test(whole)) out.push(`${t.f}: ${why}`);
  for (const [re, what, within] of Object.hasOwn(KEY_WARNINGS, t.f) ? KEY_WARNINGS[t.f] : []) {
    if (!re.test(within(t.raw))) out.push(`${t.f}: a key warning is missing from its home (${what})`);
  }
  // I6, QC-j1-r2-24: a restore takes the key from its own private folder, made in the same text (keydir=$(mktemp -d)),
  // and never takes the point from there. The key's source is checked itself: spellings of one folder aren't compared.
  const src = (dest) => [...t.raw.matchAll(new RegExp(`-v\\s+"?([^\\s:"]+)"?:/restore/${dest}\\b`, 'g'))].map((m) => m[1]);
  // QC-j1-r3-27: one name inside the folder itself ("$keydir/../x" is another folder).
  const fromKeydir = (p) => /^\$\{?keydir\}?\/[^/]+$/.test(p) && !/\/\.\.?$/.test(p);
  const keydirMade = /\bkeydir=\$\(mktemp -d\b/.test(t.raw);
  for (const k of src('key')) if (!fromKeydir(k) || !keydirMade) out.push(`${t.f}: a restore's key must come from its own private folder ("$keydir/…", made by keydir=$(mktemp -d)), not ${k}`);
  for (const b of src('bundle')) if (fromKeydir(b)) out.push(`${t.f}: a restore takes the point from the key's folder (${b})`);
  if (DEPLOY_OR_BUILD.test(t.raw) && !STABLE.test(whole)) out.push(`${t.f}: a deploy or build without \`stable\` (moved only after a release passes review)`);
  if (t.f === 'deploy/railway/README.md' && !/\/tree\/stable\b/.test(whole)) out.push('deploy/railway/README.md: the template\'s source is not the /tree/stable address');
  if (t.f === 'fly.toml' && !/(?:checkout|clone) of `?stable`?/.test(whole)) out.push('fly.toml: never says to deploy from a clone of stable');
  // The owner's run sheet (rc4-3): a staged edit counts too.
  if (t.f === 'the run sheet' && /git diff fly\.toml/.test(whole)) out.push('the run sheet: `git diff fly.toml` misses a staged edit (use `git diff HEAD -- fly.toml`)');
  if (t.prose) {
    for (const p of t.paras) {
      if (/download/i.test(p) && /\bpoints?\b/i.test(p) && !/apart|The recovery key/.test(p)) out.push(`${t.f}: download advice without the key apart: "${p.slice(0, 90)}"`);
      if (t.f !== 'docs/container.md' && /recovery:now/.test(p) && !/Rolling back an upgrade/.test(p)) out.push(`${t.f}: recovery:now without its section: "${p.slice(0, 90)}"`);
    }
    const init = whole.indexOf('railway init');
    const apply = whole.indexOf('railway config apply');
    if (apply >= 0 && (init < 0 || init > apply)) out.push(`${t.f}: railway config apply without railway init before it`);
    // a4-rc4-11, QC-j1-r1-12: every apply applies the plan that was read: --plan <the very file a plan's --out wrote
    // before it>, read in order, as the shell reads it (quotes, --flag=value), flags in any order.
    const written = new Set();
    for (const m of whole.matchAll(/railway config (plan|apply)\b/g)) {
      const words = shellWords(commandTail(whole, m.index + m[0].length));
      const values = (flag) => words.flatMap((w, i) => (w === flag ? [words[i + 1] ?? ''] : w.startsWith(`${flag}=`) ? [w.slice(flag.length + 1)] : []));
      if (m[1] === 'plan') {
        for (const v of values('--out')) written.add(v);
        continue;
      }
      const plans = values('--plan');
      if (plans.length === 0) out.push(`${t.f}: \`railway config apply\` without \`--plan\` (apply the plan you read)`);
      else if (plans.length > 1) out.push(`${t.f}: \`railway config apply\` names more than one --plan`);
      else if (!written.has(plans[0])) out.push(`${t.f}: \`railway config apply --plan ${plans[0]}\` names no plan this text wrote before it (--out)`);
    }
  }
  for (const m of whole.matchAll(/newest (\d+)/gi)) if (Number(m[1]) !== KEEP) out.push(`${t.f}: "newest ${m[1]}" but ${KEEP} are kept`);
  const floor = (3 * STOP_GRACE_MS) / 1000;
  for (const re of [/kill_timeout = (\d+)/g, /stop_grace_period: (\d+)s/g, /--stop-timeout (\d+)/g, /drainingSeconds: (\d+)/g, /stop -t (\d+)/g]) {
    for (const m of t.raw.matchAll(re)) if (Number(m[1]) < floor) out.push(`${t.f}: ${m[0]} under ${floor} s (three stops of ${STOP_GRACE_MS / 1000} s)`);
  }
  if (t.f === 'Dockerfile' && /^[ \t]*volume\b/im.test(t.raw)) out.push('Dockerfile: a VOLUME instruction (any case)');
  // Consult 2 J5: no deploy line outside the scripts that are the deploy.
  if (!/^deploy\/container\/[^/]+\.sh$/.test(t.f)) {
    const pending = J5_PENDING[t.f] ?? [];
    for (const [n, what, line] of deployLines(t.raw)) if (!pending.some((p) => p.test(line))) out.push(`${t.f}:${n}: a deploy line (${what}): deploy only with deploy/container/deploy.sh`);
  }
  return out;
}

test('a4-qc3: every owner text keeps to its canonical home: nothing forbidden, the key apart, sections named, numbers from the code', () => {
  assert.deepEqual(ownerTexts().flatMap(ownerTextProblems), []);
});

/** A restore as the deploy script runs it (consult 2 J3): the key from a private folder of its own (I6). */
const RESTORE_SCRIPT = [
  'keydir=$(mktemp -d) && chmod 700 "$keydir"',
  'podman run --rm -v restored:/data \\',
  '  -v ./points/20261122T030000Z.tar.gpg:/restore/bundle:ro -v "$keydir/recovery.key":/restore/key:ro \\',
  '  localhost/tensorsquare:<commit> restore',
].join('\n');
/** A correct container guide, in the real file's sections (custody, restore), for the planted proofs. */
const GUIDE = [
  '## Build and run',
  'Build and deploy from a checkout of `stable`, which moves only after a release passes review.',
  '`sh deploy/container/build.sh "$(git rev-parse HEAD)"`',
  '## Backups and restore',
  '**The recovery key.** Points are sealed under it.',
  '- **Copies off this host:** keep the recovery key in a password manager, then delete the downloaded key file. Now and then, download a point from Settings → Recovery points and keep it somewhere else, apart from the key. Never copy `/data` itself.',
  '',
  '**Restore onto a new, empty volume**, as the container’s own command:',
  '',
  '```sh',
  'sh deploy/container/deploy.sh restore ../release.env ../square.env ./points/20261122T030000Z.tar.gpg restored',
  '```',
  '',
  '- **The key file:** keep `recovery.key` off the host except while you restore, and delete it from there afterwards. Never put it in the folder the points are in.',
  '',
  '**What the restore does:**',
].join('\n');
/** A correct Backups screen, in the real file's states (the older card, the download's message, the card, the downloaded state). */
const SCREEN = [
  'export function BackupsCard() {',
  '  return <p>It stays on the server. For a copy off this server, use Recovery points (below).</p>;',
  '}',
  'export function RecoveryCard() {',
  '  const saveKey = () =>',
  "    void run('key', async () => {}, 'Recovery key saved. Put it in a password manager, then delete the downloaded key file.');",
  '  return (',
  '      <p className="small">',
  '        A sealed copy of this Square. Now and then, download one and keep it somewhere else; keep the recovery key apart from it, in a password manager, then delete the downloaded key file.',
  '      </p>',
  '      <p>',
  "        {v.key.state === 'downloaded'",
  "            ? 'Keep it in a password manager, then delete the downloaded key file from this computer.'",
  "            : 'x'}",
  '      </p>',
  '  );',
  '}',
].join('\n');

test('a4-qc3: the guard’s own rules each catch a planted bad line', () => {
  const caught = (f, text) => ownerTextProblems(asText(f, text, true)).length > 0;
  assert.ok(caught('x.md', 'Keep the points elsewhere with the key.'));
  assert.ok(ownerTextProblems(asText('deploy/railway/README.md', 'New Project → Deploy from GitHub repo, from main.', true)).some((p) => /a deploy or build without `stable`/.test(p)));
  assert.ok(!ownerTextProblems(asText('deploy/railway/README.md', 'New Project → Deploy from GitHub repo. The branch it deploys: `stable`, which moves only after a release passes review (https://github.com/<owner>/<repository>/tree/stable).', true)).some((p) => /stable/.test(p)));
  assert.ok(ownerTextProblems(asText('fly.toml', '# deploy from any checkout', true)).some((p) => /stable/.test(p)));
  // I7: any owner text that starts a deploy or a build names `stable` (QC-j1-r1-o4); the template's source is /tree/stable (-21).
  const STABLE_LINE = 'From a checkout of `stable`, which moves only after a release passes review.';
  for (const cmd of ['sh deploy/container/deploy.sh vps ../release.env ../square.env', 'deploy/container/build.sh', 'railway up', 'New Project → Deploy from GitHub repo']) {
    assert.ok(ownerTextProblems(asText('deploy/container/compose.yaml', `# ${cmd}\n`, true)).some((p) => /a deploy or build without `stable`/.test(p)), cmd);
    assert.ok(!ownerTextProblems(asText('deploy/container/compose.yaml', `# ${STABLE_LINE}\n# ${cmd}\n`, true)).some((p) => /a deploy or build without `stable`/.test(p)), cmd);
  }
  assert.ok(ownerTextProblems(asText('deploy/railway/README.md', `${STABLE_LINE}\n\nSource: this repository on GitHub.`, true)).some((p) => /tree\/stable/.test(p)));
  assert.ok(!ownerTextProblems(asText('deploy/railway/README.md', `${STABLE_LINE}\n\nSource: https://github.com/<owner>/<repository>/tree/stable.`, true)).some((p) => /tree\/stable/.test(p)));
  assert.ok(ownerTextProblems(asText('the run sheet', 'Then `git diff fly.toml` shows only app.', true)).some((p) => /staged/.test(p)));
  assert.ok(caught('x.md', 'Then `railway ssh -- tensorsquare owner:invite`.'));
  // QC-j1-r2-22: a template is made from the project (Generate Template from Project), never by the CLI with none bound.
  assert.ok(caught('x.md', 'Or `railway templates create`.'));
  // Consult 2 J2: an image is always named by its commit tag: never bare (that is :latest), never :latest.
  for (const bad of ['podman run localhost/tensorsquare', 'the image `localhost/tensorsquare`.', 'localhost/tensorsquare:latest', 'localhost/tensorsquare-drill:latest']) assert.ok(caught('x.md', bad), bad);
  for (const ok of ['localhost/tensorsquare:<commit>', 'localhost/tensorsquare:"$c"', 'localhost/tensorsquare-drill:<commit>']) assert.ok(!caught('x.md', ok), ok);
  // Consult 2 J5: no owner text holds a deploy line; deploy.sh and build.sh themselves are the deploy.
  for (const bad of ['podman run -d x', 'docker volume create v', 'docker compose -f c.yaml up -d', 'then fly deploy dir', 'with --build-arg X=1']) assert.ok(ownerTextProblems(asText('x.md', bad, true)).some((p) => /a deploy line/.test(p)), bad);
  for (const ok of ['sh deploy/container/deploy.sh vps ../release.env ../square.env', 'podman exec tensorsquare tensorsquare version', 'fly launch --copy-config --no-deploy']) assert.ok(!ownerTextProblems(asText('x.md', ok, true)).some((p) => /a deploy line/.test(p)), ok);
  assert.ok(!ownerTextProblems(asText('deploy/container/deploy.sh', 'podman run -d x', false)).some((p) => /a deploy line/.test(p)), 'the scripts are the deploy');
  // I1: no owner text builds any other way than the script (a working tree's ignored files would reach the build).
  for (const bad of ['podman build -t x .', 'docker build .', 'docker compose up -d --build', 'build:\n  context: ../..', '`railway up`']) assert.ok(caught('x.md', bad), bad);
  assert.ok(!ownerTextProblems(asText('x.md', 'fly deploy ../export --ha=false --build-arg TS_COMMIT=c', true)).some((p) => /Compose --build/.test(p)), '--build-arg is not --build');
  assert.ok(!caught('x.md', 'Then `<the service’s SSH command> -- tensorsquare owner:invite`.'));
  // Each rule on a line that breaks only that rule (a4-rc4-12): the rest of the line is correct.
  const ok = 'railway init, railway config plan --out p.json, railway config apply --plan p.json';
  assert.deepEqual(ownerTextProblems(asText('x.md', ok, true)), []);
  assert.deepEqual(ownerTextProblems(asText('x.md', 'railway init, railway config plan --out p.json, railway config apply --yes --plan p.json', true)), [], 'flags in any order');
  assert.ok(ownerTextProblems(asText('x.md', 'railway init, railway config plan --out p.json, railway config apply', true)).some((p) => /without `--plan`/.test(p)));
  assert.ok(ownerTextProblems(asText('x.md', 'railway init, railway config plan --out p.json, railway config apply --plan q.json', true)).some((p) => /names no plan/.test(p)));
  assert.ok(!caught('x.md', 'railway init, railway config plan --out p.json, railway config apply --plan p.json'));
  assert.ok(caught('x.md', 'It holds the keys; copying it elsewhere is up to you.'));
  assert.ok(ownerTextProblems(asText('docs/container.md', 'Keep the key in a password manager.', true)).some((p) => /custody: the key in a password manager/.test(p)));
  assert.ok(caught('x.md', 'Keep it somewhere else, with the recovery key.'));
  assert.ok(!caught('x.md', 'The pair with its keys, sealed into one file.'));
  assert.ok(ownerTextProblems(asText('apps/web/src/screens/Backups.tsx', 'download one and keep it somewhere else.', false)).length > 0, 'the screen’s sentence is required');
  // Each key warning in its own home and state (J1 c; QC-j1-r1-11, -o5): a correct text passes; dropping one warning,
  // or moving it to another section or state, is caught by that rule alone.
  const only = (f, text, prose, re) => {
    const p = ownerTextProblems(asText(f, text, prose));
    assert.equal(p.length, 1, `${f}: ${p.join(' | ')}`);
    assert.match(p[0], re);
  };
  assert.deepEqual(ownerTextProblems(asText('apps/web/src/screens/Backups.tsx', SCREEN, false)), []);
  only('apps/web/src/screens/Backups.tsx', SCREEN.replace('For a copy off this server, use Recovery points (below).', 'Kept on the server.'), false, /older Backups card/);
  only('apps/web/src/screens/Backups.tsx', SCREEN.replace("'Recovery key saved. Put it in a password manager, then delete the downloaded key file.'", "'Recovery key saved.'"), false, /the download's message/);
  only('apps/web/src/screens/Backups.tsx', SCREEN.replace("? 'Keep it in a password manager, then delete the downloaded key file from this computer.'", "? 'Keep it in a password manager.'"), false, /the downloaded state/);
  only('apps/web/src/screens/Backups.tsx', SCREEN.replace('keep the recovery key apart from it, in a password manager, then delete the downloaded key file.', 'keep the recovery key in a password manager.'), false, /the card: the key apart/);
  // Moved, not dropped: the three deletion lines together in one state still fail the other two.
  const moved = SCREEN.replace("'Recovery key saved. Put it in a password manager, then delete the downloaded key file.'", "'Recovery key saved.'").replace("A sealed copy", 'delete the downloaded key file. A sealed copy');
  only('apps/web/src/screens/Backups.tsx', moved, false, /the download's message/);
  only('apps/web/src/screens/Backups.tsx', SCREEN.replace('For a copy off this server, use Recovery points (below).', 'Kept on the server.').replace('A sealed copy', 'For a copy off this server, use Recovery points (below). A sealed copy'), false, /older Backups card/);
  assert.deepEqual(ownerTextProblems(asText('docs/container.md', GUIDE, true)), []);
  only('docs/container.md', GUIDE.replace(', then delete the downloaded key file', ''), true, /custody: the key in a password manager/);
  only('docs/container.md', GUIDE.replace('keep it somewhere else, apart from the key', 'keep it somewhere else'), true, /a downloaded point kept apart/);
  only('docs/container.md', GUIDE.replace('Never copy `/data` itself.', ''), true, /never a raw copy/);
  only('docs/container.md', GUIDE.replace(', and delete it from there afterwards', ''), true, /the key file deleted after/);
  only('docs/container.md', GUIDE.replace(' Never put it in the folder the points are in.', ''), true, /never beside the points/);
  // The restore's warning moved into custody (whole-file counting passed this): caught.
  only('docs/container.md', GUIDE.replace(' Never put it in the folder the points are in.', '').replace('Never copy `/data` itself.', 'Never copy `/data` itself. Never put it in the folder the points are in.'), true, /never beside the points/);
  only('docs/container.md', GUIDE.replace('`stable`, which moves only after a release passes review', 'main'), true, /stable/);
  // I6: the restore takes the key from a folder of its own, never the points' folder.
  assert.deepEqual(ownerTextProblems(asText('deploy/container/deploy.sh', RESTORE_SCRIPT, false)), [], 'the script’s restore passes');
  only('deploy/container/deploy.sh', RESTORE_SCRIPT.replace('-v "$keydir/recovery.key":/restore/key:ro', '-v ./points/recovery.key:/restore/key:ro'), false, /its own private folder/);
  only('deploy/container/deploy.sh', RESTORE_SCRIPT.replace('-v ./points/20261122T030000Z.tar.gpg:/restore/bundle:ro', '-v ./20261122T030000Z.tar.gpg:/restore/bundle:ro').replace('-v "$keydir/recovery.key":/restore/key:ro', '-v ./recovery.key:/restore/key:ro'), false, /its own private folder/);
  assert.ok(caught('x.md', 'Keep a copy of /data somewhere.'));
  assert.ok(caught('x.md', 'Or restore /data whole.'));
  assert.ok(ownerTextProblems(asText('x.md', ok.replace('railway init,', 'railway init, railway link,'), true)).some((p) => /railway link/.test(p)));
  assert.ok(caught('x.md', 'Keep the daily snapshots as the backups.'));
  assert.ok(caught('x.md', 'Now and then, download a point and keep it elsewhere.'));
  assert.ok(!caught('x.md', 'Now and then, download a point and keep it elsewhere, apart from its key.'));
  assert.ok(caught('x.md', 'Before a new image:\n<the service’s SSH command> -- tensorsquare recovery:now'));
  assert.ok(!caught('x.md', 'Before a new image (docs/container.md, Rolling back an upgrade):\n<the service’s SSH command> -- tensorsquare recovery:now'));
  assert.ok(ownerTextProblems(asText('x.md', 'railway config plan --out p.json, railway config apply --plan p.json, then railway init', true)).some((p) => /without railway init before it/.test(p)));
  // QC-j1-r2-24: the key comes from the restore's own private folder, made in the same text; spellings of one points
  // folder (./points, points) are not told apart by comparing them, so the key's source itself is checked.
  only('deploy/container/deploy.sh', RESTORE_SCRIPT.replace('-v ./points/20261122T030000Z.tar.gpg:/restore/bundle:ro', '-v points/20261122T030000Z.tar.gpg:/restore/bundle:ro').replace('-v "$keydir/recovery.key":/restore/key:ro', '-v ./points/recovery.key:/restore/key:ro'), false, /its own private folder/);
  only('deploy/container/deploy.sh', RESTORE_SCRIPT.replace('keydir=$(mktemp -d) && chmod 700 "$keydir"', 'keydir=./points'), false, /its own private folder/);
  only('deploy/container/deploy.sh', RESTORE_SCRIPT.replace('-v ./points/20261122T030000Z.tar.gpg:/restore/bundle:ro', '-v "$keydir/20261122T030000Z.tar.gpg":/restore/bundle:ro'), false, /the point from the key's folder/);
  // QC-j1-r3-27: a path that leaves the key's folder is not from it.
  only('deploy/container/deploy.sh', RESTORE_SCRIPT.replace('-v "$keydir/recovery.key":/restore/key:ro', '-v "$keydir/../points/recovery.key":/restore/key:ro'), false, /its own private folder/);
  // QC-j1-r2-23: a quoted file name keeps its commas and semicolons: two such names that differ after one are two files.
  assert.ok(ownerTextProblems(asText('x.md', "railway init, `railway config plan --out 'plan,reviewed.json'` then `railway config apply --plan 'plan,old.json'`", true)).some((p) => /names no plan/.test(p)));
  assert.deepEqual(ownerTextProblems(asText('x.md', "railway init, `railway config plan --out 'plan;reviewed.json'` then `railway config apply --plan \"plan;reviewed.json\"`", true)), [], 'the same quoted name');
  assert.equal(commandTail("a 'b,c' d, e", 0), "a 'b,c' d");
  // QC-j1-r1-12: the apply names the very file a plan wrote before it: whole paths, shell quotes read, in order.
  const rw = (a) => ownerTextProblems(asText('x.md', `railway init, ${a}`, true));
  assert.deepEqual(rw("railway config plan --out 'release+reviewed.json', railway config apply --plan \"release+reviewed.json\""), [], 'quoted names');
  assert.deepEqual(rw('railway config plan --out=p.json, railway config apply --yes --plan=p.json'), [], '--flag=value');
  assert.ok(rw('railway config plan --out release+reviewed.json, railway config apply --plan release+other.json').some((p) => /names no plan/.test(p)), 'a common prefix is not the same file');
  assert.ok(rw('railway config apply --plan p.json, railway config plan --out p.json').some((p) => /names no plan/.test(p)), 'an apply before its plan');
  assert.ok(rw('railway config plan --out p.json, railway config apply --plan p.json --plan q.json').some((p) => /more than one/.test(p)));
  assert.ok(caught('x.md', 'the newest 47 are kept'));
  assert.ok(caught('x.toml', 'kill_timeout = 5'));
  assert.ok(caught('x.ts', 'deploy: { drainingSeconds: 10 }'));
  assert.ok(caught('Dockerfile', 'FROM x\nvolume /data\n'));
  assert.ok(caught('Dockerfile', 'FROM x\n  VOLUME ["/data"]\n'));
  assert.ok(!caught('Dockerfile', '# No VOLUME line here\nFROM x\n'));
});

test('a4-qc3: every file under deploy/ or docs/*.md that speaks of recovery or /data is an owner text, or named as not one', () => {
  const walk = (d) =>
    fs.readdirSync(path.join(ROOT, d), { withFileTypes: true }).flatMap((e) => {
      const p = `${d}/${e.name}`;
      if (e.isDirectory()) return ['node_modules', 'test'].includes(e.name) ? [] : walk(p);
      return [p];
    });
  const docs = fs.readdirSync(path.join(ROOT, 'docs')).filter((n) => n.endsWith('.md')).map((n) => `docs/${n}`);
  const speaks = [...walk('deploy'), ...docs].filter((f) => /recovery|\/data/i.test(read(f)));
  assert.deepEqual(speaks.filter((f) => !OWNER_TEXTS.includes(f) && !Object.hasOwn(NOT_OWNER_TEXTS, f)), []);
  for (const f of [...OWNER_TEXTS, ...Object.keys(NOT_OWNER_TEXTS)]) assert.ok(fs.existsSync(path.join(ROOT, f)), `${f} is listed but gone`);
});

// I5 (QC-j1-r1-o1): every promise has a cell per host. "Rolling back an upgrade" is a table, four steps by three hosts;
// each cell is a command or says plainly "not on this host", and each host file points at its own column.
/** The rollback table's columns, and the host file that points at each (the VPS's home is the guide itself). */
const HOSTS = { VPS: null, Compose: 'deploy/container/compose.yaml', Railway: 'deploy/railway/README.md', Fly: 'fly.toml' };
export function rollbackTable(md) {
  const at = md.indexOf('**Rolling back an upgrade**');
  const rows = md.slice(at).split('\n').filter((l) => l.startsWith('|')).slice(0, 6);
  const head = rows[0]?.split('|').slice(2, -1).map((c) => c.trim()) ?? [];
  return { head, steps: rows.slice(2).map((r) => r.split('|').slice(1, -1).map((c) => c.trim())) };
}

test('I5: rollback is a table, four steps by four hosts (Compose its own, the owner’s yes), no cell empty; each host file points at its column', () => {
  const md = read('docs/container.md');
  const { head, steps } = rollbackTable(md);
  assert.deepEqual(head, Object.keys(HOSTS));
  assert.equal(steps.length, 4);
  for (const row of steps) {
    assert.equal(row.length, 5, row[0]);
    for (const cell of row) assert.ok(cell.length > 0, `${row[0]}: an empty cell`);
  }
  // The last step, going back: in place where a restore can run (a VPS, Compose); elsewhere said plainly.
  const back = steps[3];
  assert.match(back[0], /Go back/);
  assert.match(back[2], /deploy\.sh restore [^`]*`[\s\S]*deploy\.sh compose [^`]*--move/, 'Compose goes back onto the restored volume (QC-j1-r2-14), by --move (consult 3 J10)');
  assert.match(back[3], /not on this host/);
  assert.match(back[4], /not on this host/);
  assert.match(md, /\*\*No rollback in place on Railway or Fly\*\*/, 'in the accepted limits');
  for (const [host, file] of Object.entries(HOSTS)) if (file) assert.match(read(file), new RegExp(`Rolling back an upgrade[^\\n]*\\(the ${host} column\\)`), file);
  // The reader itself.
  assert.deepEqual(rollbackTable('**Rolling back an upgrade**\n\n| Step | A | B |\n|---|---|---|\n| s1 | x | y |\n'), { head: ['A', 'B'], steps: [['s1', 'x', 'y']] });
});

test('consult 2 J5: the lines Builder B rewords onto deploy.sh are still there (remove each from J5_PENDING once done)', () => {
  for (const [f, pats] of Object.entries(J5_PENDING)) {
    const lines = read(f).split('\n');
    for (const p of pats) assert.ok(lines.some((l) => p.test(l)), `${f}: no line matches ${p} any more: take it out of J5_PENDING`);
  }
});

test('consult 2 J5, Q4: steps 3 and 4 are deploy.sh lines or "not on this host"; no cell says "as usual" or points elsewhere; the hosted limits named', () => {
  const md = read('docs/container.md');
  const { steps } = rollbackTable(md);
  for (const row of steps) for (const cell of row.slice(1)) assert.doesNotMatch(cell, /as usual|\((?:below|above)\)|Build and run/, `${row[0]}: ${cell}`);
  // QC-j1-r3-2 (J9): the deploy is step 2, and step 1 is what it does first; nothing is downloaded before the step that
  // makes it. Step 3 keeps the copy step 2 made; step 4 restores from that copy.
  const [, vps2, co2, rw2, fly2] = steps[1];
  assert.match(vps2, /sh deploy\/container\/deploy\.sh vps /);
  assert.match(co2, /sh deploy\/container\/deploy\.sh compose /);
  assert.match(fly2, /sh deploy\/container\/deploy\.sh fly /);
  assert.match(rw2, /`stable`/);
  assert.match(steps[0][1], /step 2's command/);
  assert.match(steps[0][2], /step 2's command/);
  assert.match(steps[0][4], /step 2's command/);
  assert.match(steps[0][3], /recovery:now --pin`, then download/);
  for (const row of steps.slice(1)) for (const cell of row.slice(1)) assert.doesNotMatch(cell, /download (?:it|the pinned)/i, `${row[0]}: a download after the deploy`);
  assert.match(steps[3][1], /\.\.\/points\//, 'the restore takes the copy from ../points, outside the clone');
  assert.match(steps[3][1], /deploy\.sh restore [^`]*`[\s\S]*deploy\.sh vps [^`]*--move/);
  assert.match(md, /\*\*On hosts that build \(Railway, Fly\), the commit is checked only after the start\*\*/);
  assert.match(md, /\*\*On Railway, a variable of your own can misstate the commit\*\*/);
});

test('fly.toml: the subset reader refuses what it does not know', () => {
  assert.throws(() => parseToml("x = 'single'"), /not in the subset/);
  assert.throws(() => parseToml('a = 1\na = 2'), /set twice/);
  assert.deepEqual(parseToml('[[a.b]]\nx = 1\n[[a.b]]\nx = 2'), { a: { b: [{ x: 1 }, { x: 2 }] } });
});

test('Railway: the IaC file and the template record name the same settings, all ones the supervisor takes', () => {
  const ts = read('deploy/railway/.railway/railway.ts');
  assert.match(ts, /healthcheck: '\/healthz'/);
  assert.match(ts, /replicas: 1,/);
  const drain = Number(/deploy: \{ drainingSeconds: (\d+) \}/.exec(ts)?.[1]);
  assert.ok(drain >= 30 && drain <= 300, 'a4-3: longer than the supervisor’s stop (Railway’s default is 0 s)');
  const md0 = read('deploy/railway/README.md');
  assert.ok(/Draining time/.test(md0) && md0.includes(`**${drain} s**`), 'the template record says the same');
  assert.match(ts, /volumeMounts: \{ '\/data': data \}/);
  const envBlock = /env: \{([\s\S]*?)\n {4}\},/.exec(ts)?.[1] ?? '';
  const tsVars = [...envBlock.matchAll(/^\s+([A-Z][A-Z0-9_]*):/gm)].map((m) => m[1]);
  assert.deepEqual(tsVars, ['TS_PUBLIC_URL', 'TS_CLIENT_IP_HEADER']);
  assert.match(envBlock, /TS_PUBLIC_URL: 'https:\/\/\$\{\{RAILWAY_PUBLIC_DOMAIN\}\}'/);
  assert.match(envBlock, /TS_CLIENT_IP_HEADER: 'x-real-ip'/);
  const md = read('deploy/railway/README.md');
  const table = [...md.matchAll(/^\s*\| `([A-Z][A-Z0-9_]*)` \|/gm)].map((m) => m[1]);
  assert.ok(table.length >= 2);
  for (const k of [...tsVars, ...table]) {
    assert.ok(accepted(k), `${k}: the supervisor doesn't pass it on`);
    assert.ok(!SECRETISH.test(k), k);
  }
  for (const k of tsVars) assert.ok(table.includes(k), `${k} is in the template record`);
  assert.match(md, /mount path \*\*`\/data`\*\*/);
  assert.match(md, /Healthcheck path `\/healthz`/);
  for (const f of ['railway.json', 'railway.toml', 'deploy/railway/railway.json', 'deploy/railway/railway.toml']) {
    assert.equal(fs.existsSync(path.join(ROOT, f)), false, `${f}: Railway stops reading it on 1 Dec 2026`);
  }
  const pkg = JSON.parse(read('deploy/railway/package.json'));
  assert.equal(pkg.private, true);
  assert.deepEqual(Object.keys(pkg.devDependencies), ['railway']);
  assert.match(pkg.devDependencies.railway, /^\d+\.\d+\.\d+$/, 'pinned');
  assert.equal(pkg.dependencies, undefined);
  assert.doesNotMatch(read('pnpm-workspace.yaml'), /deploy/, 'not part of the workspace or the image');
  // QC-j1-r3-30: the CLI's packages from a lockfile, in a copy outside the clone (the clone stays as the preflight wants).
  const lock = JSON.parse(read('deploy/railway/package-lock.json'));
  assert.equal(lock.packages['node_modules/railway']?.version, pkg.devDependencies.railway);
  assert.match(md, /`cp -r deploy\/railway \.\.\/tensorsquare-railway`, then in that copy `npm ci`/);
  assert.doesNotMatch(md, /`npm install`/);
});

// I4, settings parity (QC-j1-r1-9): the guide's settings table is the list. What the supervisor takes from the host
// (passed on, or read itself) is exactly the table; the Compose file forwards exactly the table, less two named ones.
const SUPERVISOR_READS = ['TS_PUBLIC_URL', 'PORT', 'TS_PORT', 'TS_RECOVERY_MINUTES'];
const COMPOSE_LEAVES_OUT = {
  TS_PORT: 'Compose sets PORT, which wins',
  TS_CLIENT_IP_HEADER: "only behind a host's own edge (Railway, Fly); behind a VPS's own proxy, TS_TRUST_PROXY",
};
/** Every backticked name in the first cell of the rows under "## Settings". */
export function tableSettings(md) {
  const sec = md.split(/^## /m).find((s) => s.startsWith('Settings')) ?? '';
  return sec.split('\n').filter((l) => l.startsWith('| `')).flatMap((l) => [...l.split('|')[1].matchAll(/`([A-Z][A-Z0-9_]*)`/g)].map((m) => m[1]));
}
/** The keys under the service's `environment:` in the Compose file. */
export function composeKeys(yaml) {
  const out = [];
  let inEnv = false;
  for (const l of yaml.split('\n')) {
    if (/^ {4}environment:\s*$/.test(l)) inEnv = true;
    else if (inEnv && /^ {6}([A-Z][A-Z0-9_]*):/.test(l)) out.push(/^ {6}([A-Z][A-Z0-9_]*):/.exec(l)[1]);
    else if (inEnv && /^ {0,4}\S/.test(l) && !/^\s*#/.test(l)) inEnv = false;
  }
  return out;
}

test('I4: the settings table, what the supervisor takes and the Compose environment are one list', () => {
  const table = tableSettings(read('docs/container.md'));
  assert.equal(new Set(table).size, table.length, 'each setting once');
  assert.deepEqual([...table].sort(), [...HOST_SETTINGS.square, ...HOST_SETTINGS.bank, ...SUPERVISOR_READS].sort());
  const compose = composeKeys(read('deploy/container/compose.yaml'));
  assert.deepEqual([...compose].sort(), table.filter((k) => !Object.hasOwn(COMPOSE_LEAVES_OUT, k)).sort());
  for (const k of Object.keys(COMPOSE_LEAVES_OUT)) assert.ok(table.includes(k), k);
  // The readers themselves, on planted text.
  assert.deepEqual(tableSettings('## Settings\n\n| Setting | Meaning |\n|---|---|\n| `A_B`, `C` | x `NOT_ME` |\n\n## Next\n| `D` | y |'), ['A_B', 'C']);
  assert.deepEqual(composeKeys('services:\n  s:\n    environment:\n      # c\n      A: ${A:-}\n      B_C: 1\n    ports:\n      - "1:1"\n'), ['A', 'B_C']);
});
