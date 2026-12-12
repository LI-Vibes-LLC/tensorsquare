// Consult 2 T2 (QC-j1-r2-17, -18, -19, -30): the Road trial's script, deploy/test/road-trial.sh, checked by its own
// self-test on a temporary root before a run counts. A run stopped after each step is removed whole by `down`, every
// other file of the root stays byte-identical (the candidate's code root among them), and a failed or uncertain port
// check stops `up` before anything is written. No root, no systemd, no network: the host's commands are stand-ins.
// Consult 3 (QC-j1-r3-14): every script verb the run sheet calls is called by the self-test in the sheet's order.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const NOT_HERE = process.platform === 'win32' ? 'bash and GNU find only' : false;

/** The script's own run of its self-test, with the verbs its in-order scenario called written to a file. */
let selftest;
function runSelftest() {
  if (selftest) return selftest;
  const verbs = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'road-verbs-')), 'verbs');
  const r = spawnSync('bash', ['deploy/test/road-trial.selftest.sh'], { cwd: ROOT, encoding: 'utf8', timeout: 180_000, env: { ...process.env, ROAD_VERBS_OUT: verbs } });
  selftest = { out: `${r.stdout}\n${r.stderr}`, status: r.status, verbs: fs.existsSync(verbs) ? fs.readFileSync(verbs, 'utf8').split('\n').filter(Boolean) : [] };
  return selftest;
}

/**
 * The script calls a sheet makes, in its order: `T up <release.env>`, or `T <verb> "$TOK" [a|b] …` (T is the sheet's
 * short name for the script). A mention without its arguments (prose naming a command) is not a call.
 */
export function sheetCalls(text) {
  const out = [];
  for (const m of text.matchAll(/\bT (up) \S|\bT (owner|key|agent|stop|start|down) "\$TOK"(?: ([ab])\b)?/g)) out.push(m[1] ?? (m[3] ? `${m[2]} ${m[3]}` : m[2]));
  return out;
}
/** Whether `want` appears in `got` in the same order (other calls may come between). */
function inOrder(want, got) {
  let i = 0;
  for (const v of got) if (i < want.length && v === want[i]) i++;
  return i === want.length;
}

test('road-trial.sh: its self-test passes every check', { skip: NOT_HERE }, () => {
  const r = runSelftest();
  assert.doesNotMatch(r.out, /^FAIL /m, r.out);
  assert.match(r.out, /^ok {4}road\.down-after-each-step$/m, r.out);
  assert.match(r.out, /^ok {4}road\.ports-stop-before-writing$/m, r.out);
  assert.match(r.out, /^ok {4}road\.the-sheet-in-order$/m, r.out);
  // Consult 3 T5: a unit that won't stop, or a unit listing that fails, keeps the trial whole for a second `down`.
  assert.match(r.out, /^ok {4}road\.unit-failure-keeps$/m, r.out);
  assert.match(r.out, /^ok {4}road\.unit-listing-failure-keeps$/m, r.out);
  // QC-j1-r5-38: the release file is read once; the commit preflighted is the one prepared.
  assert.match(r.out, /^ok {4}road\.release-read-once$/m, r.out);
  // j1-r5 (A's item 27): a failed listing is never "nothing there", in `up` or in `down`.
  assert.match(r.out, /^ok {4}road\.listing-failure-stops$/m, r.out);
  // QC-j1-r6-23: a journal that can't be removed: `down` fails and keeps it, and runs again.
  assert.match(r.out, /^ok {4}road\.journal-kept-stops$/m, r.out);
  // QC-j1-r7-31: killed after the read, nothing is left outside the token.
  assert.match(r.out, /^ok {4}road\.killed-after-read$/m, r.out);
  assert.match(r.out, /^ok {4}road\.preflight-failure-leaves-nothing$/m, r.out);
  // QC-j1-r8-18, -30: /tmp's other token-named entries are kept; `down` waits for `up`'s lock.
  assert.match(r.out, /^ok {4}road\.tmp-neighbour-kept$/m, r.out);
  assert.match(r.out, /^ok {4}road\.down-waits-for-up$/m, r.out);
  // QC-j1-r9-15: the /tmp copy made exclusively; its name leaves the journal once it is removed.
  assert.match(r.out, /^ok {4}road\.tmp-name-taken$/m, r.out);
  // QC-j1-r9-17, -16: the other verbs hold the run's lock (fd 200) for their length.
  assert.match(r.out, /^ok {4}road\.verbs-hold-the-lock$/m, r.out);
  // QC-j1-r10-3: the copy's journal line after the write, and out before the removal, a kill at each boundary.
  assert.match(r.out, /^ok {4}road\.kill-between-steps$/m, r.out);
  const script = fs.readFileSync(path.join(ROOT, 'deploy/test/road-trial.sh'), 'utf8');
  assert.doesNotMatch(script, /exec 9[<>]|flock -[a-z]* *9\b/, 'the lock is on fd 200, which promote.sh and recovery.sh leave alone');
  assert.equal(r.status, 0, r.out);
});

test('the sheet calls only the script: road-trial.sh, never the host commands it wraps, is what a sheet names', () => {
  // The script is on the drills' lint list (drill-lib.selftest.sh), so the drills' rules hold for it too.
  const lint = spawnSync('grep', ['-c', 'deploy/test/road-trial.sh', 'deploy/test/drill-lib.selftest.sh'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(lint.stdout.trim(), '1');
});

test('sheetCalls reads calls, in order, and skips prose that only names a command', () => {
  const t = ['```bash', 'T up /x/release.env', 'T owner "$TOK" a; T owner "$TOK" b', '```', 'Open the file `T owner` named.', '- `T key "$TOK" a`, then paste', 'T stop "$TOK"', 'T down "$TOK"'].join('\n');
  assert.deepEqual(sheetCalls(t), ['up', 'owner a', 'owner b', 'key a', 'stop', 'down']);
  assert.ok(inOrder(['up', 'key a', 'down'], ['up', 'owner a', 'key a', 'stop', 'down']));
  assert.ok(!inOrder(['up', 'down', 'key a'], ['up', 'key a', 'down']));
});

// The run sheets (outside the tree, named in RELEASE_SHEETS as for sheets.test.mjs) that call this script.
const sheets = (process.env.RELEASE_SHEETS ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  .filter((f) => fs.readFileSync(f, 'utf8').includes('deploy/test/road-trial.sh'));

test('every road-trial.sh verb a run sheet calls, the self-test calls in the sheet’s order (QC-j1-r3-14)', { skip: NOT_HERE || (sheets.length ? false : 'RELEASE_SHEETS names no sheet that calls road-trial.sh') }, () => {
  const got = runSelftest().verbs;
  for (const sheet of sheets) {
    const want = sheetCalls(fs.readFileSync(sheet, 'utf8'));
    assert.ok(want.length >= 10, `${sheet}'s calls: ${want.join(', ')}`);
    assert.ok(inOrder(want, got), `${sheet} calls\n  ${want.join(', ')}\nbut the self-test ran\n  ${got.join(', ') || '(nothing)'}`);
  }
});
