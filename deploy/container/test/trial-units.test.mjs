// Consult 2 T1 (QC-j1-r2-17): a trial unit runs the candidate from its first start. deploy/install.sh, in trial mode only
// (TS_SRC with a prefix other than the live one), installs every unit template rendered by deploy/units.sh: the live code
// root replaced by the candidate's, the units naming each other by the trial's prefix. No drop-in, no restart onto the
// candidate later. A live install takes the templates as they are. Rendered here without root, and read statically.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const LIVE = '/srv/tensorsquare/src';
const CAND = '/srv/tensorsquare/trial-ab12cd-src';
const render = (tmpl, root = CAND, prefix = 'tsqab12cd') =>
  spawnSync('bash', ['-c', '. "$0"; render_unit "$1" "$2" "$3"', path.join(ROOT, 'deploy/units.sh'), tmpl, root, prefix], { encoding: 'utf8' });
const templates = fs.readdirSync(path.join(ROOT, 'deploy/systemd')).filter((n) => /^tensorsquare.*@\.(service|socket|timer)$/.test(n));

test('every unit template, rendered for a trial: the live code root appears nowhere, and no live unit is named', () => {
  assert.ok(templates.length >= 8, templates.join(' '));
  for (const n of templates) {
    const live = fs.readFileSync(path.join(ROOT, 'deploy/systemd', n), 'utf8');
    const r = render(path.join(ROOT, 'deploy/systemd', n));
    assert.equal(r.status, 0, `${n}: ${r.stderr}`);
    assert.ok(!r.stdout.includes(LIVE), `${n}: the live code root is still there`);
    assert.doesNotMatch(r.stdout, /\btensorsquare(-[a-z-]+)?@/, `${n}: a live unit is still named`);
    // Where the live unit ran the live code, the trial's runs the candidate: the same lines, the root swapped.
    assert.equal(r.stdout.split(CAND).length, live.split(LIVE).length, `${n}: every occurrence moved to the candidate`);
  }
});

test('refused: the live prefix, the live root, a relative root, a root a sed expression could break', () => {
  const t = path.join(ROOT, 'deploy/systemd/tensorsquare@.service');
  for (const [root, prefix] of [[CAND, 'tensorsquare'], [LIVE, 'tsqab12cd'], ['trial-src', 'tsqab12cd'], ['/srv/x#y', 'tsqab12cd'], [CAND, 'Bad_Prefix']]) {
    assert.equal(render(t, root, prefix).status, 64, `${root} ${prefix}`);
  }
});

test('install.sh installs every template through the trial rendering, and checks the units before anything starts', () => {
  const s = fs.readFileSync(path.join(ROOT, 'deploy/install.sh'), 'utf8');
  assert.match(s, /\/units\.sh"/, 'it reads deploy/units.sh');
  assert.doesNotMatch(s, /install -m 0644[^\n]*deploy\/systemd/, 'no template is installed around the rendering');
  const guard = s.indexOf('still names the live code root');
  assert.ok(guard > 0, 'a trial unit naming the live root stops the install');
  assert.ok(guard < s.indexOf('systemctl daemon-reload\nsystemctl enable'), 'checked before the units are loaded and started');
  assert.match(s, /put_unit\(\) \{[\s\S]*?else install -m 0644 -o root -g root "\$1" "\$2"; fi/, 'a live install takes each template as it is');
});

test('QC-j1-r3-16: a trial’s settings files run the candidate too: written with the live code root replaced, and checked before anything starts', () => {
  const s = fs.readFileSync(path.join(ROOT, 'deploy/install.sh'), 'utf8');
  // Both settings files are written from their examples with the code root swapped ($SRC is the candidate in a trial,
  // the live root otherwise, so a live install is unchanged).
  for (const ex of ['instance.env.example', 'bank.env.example']) {
    const out = ex === 'instance.env.example' ? '"$env_file"' : '"$bank_env"';
    const end = s.indexOf(`$SRC/deploy/${ex} > ${out}`);
    assert.ok(end > 0, ex);
    const cmd = s.slice(s.lastIndexOf('sed ', end), end);
    assert.ok(cmd.includes('-e "s#$LIVE_SRC#$SRC#g"'), `${ex}: written with the code root swapped`);
  }
  // The examples do name the live root (so the swap matters), and nothing else of it survives the swap.
  for (const ex of ['deploy/instance.env.example', 'deploy/bank.env.example']) {
    const t = fs.readFileSync(path.join(ROOT, ex), 'utf8');
    assert.ok(t.split('\n').some((l) => !l.startsWith('#') && l.includes(LIVE)), `${ex} names the live root`);
    assert.ok(!t.split('\n').filter((l) => !l.startsWith('#')).map((l) => l.split(LIVE).join(CAND)).some((l) => l.includes(LIVE)));
  }
  const guard = s.indexOf('still names the live code root: nothing loaded or started');
  const settingsGuard = s.indexOf('for f in "$env_file" "$bank_env"');
  assert.ok(settingsGuard > 0 && settingsGuard < s.indexOf('systemctl daemon-reload\nsystemctl enable'), 'the settings files are checked before anything is loaded');
  assert.ok(guard > 0);
});
