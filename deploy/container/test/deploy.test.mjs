// Consult 3 (J10-J16), the owner's answers Q1, Q2, Q4, Q5: deploy/container/deploy.sh against a small model of the
// engine. Volumes carry a label and the release that last ran on them (/data/RELEASE); containers carry a volume, a
// release, a state, an id and a restart count; `run -d` and Compose mark the volume as the supervisor does. Every engine
// call is logged; a fault can be put on any call by its number, a listing can fail. The property test (section 5) runs
// every combination of the target volume, the container, --first, --move, the settings and the verb, and checks the
// seven properties on each run, then on each call's fault for the ordinary paths.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const made = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

const PIN = '/data/recovery/20261124T010000Z.pinned.tar.gpg';
const SEALED = 'sealed point\n';
const SEALED_SUM = createHash('sha256').update(SEALED).digest('hex');
const PINNED = `recovery point made and pinned (kept until the next pinned one): ${PIN}`;
// The previous release: the release's parent in every fixture, the same commit each time (fixed content, author and
// dates), so a volume marked with it is an older release (QC-j1-r6-o2).
const FIXED = { GIT_AUTHOR_DATE: '2026-11-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-11-01T00:00:00Z' };
function previousRelease(repo) {
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, 'PREVIOUS'), 'the previous release\n');
  const g = (...a) => { const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: repo, encoding: 'utf8', env: { ...process.env, ...FIXED } }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  g('init', '-q');
  g('add', 'PREVIOUS');
  g('commit', '-q', '-m', 'the previous release');
  return g('rev-parse', 'HEAD');
}
const OLD = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-old-')); try { return previousRelease(d); } finally { fs.rmSync(d, { recursive: true, force: true }); } })();

// The model is easier to keep in a small Node helper the stand-in calls: one place for every command.
const MODEL = `
const fs = require('fs');
const S = process.argv[2];
const args = process.argv.slice(3).filter((a) => !/^--(cgroup-manager|events-backend)=/.test(a));
const p = (f) => S + '/' + f;
const read = (f, d = null) => { try { return fs.readFileSync(p(f), 'utf8'); } catch { return d; } };
const write = (f, t) => fs.writeFileSync(p(f), t);
const log = (t) => fs.appendFileSync(p('log'), t + '\\n');
const n = Number(read('calls', '0')) + 1; write('calls', String(n));
log('engine ' + args.join(' '));
if (String(n) === (read('fault-at', '') || '').trim()) { log('FAULT'); process.stderr.write('Error: the engine failed\\n'); process.exit(1); }
const out = (t) => process.stdout.write(t);
const fail = (code, msg) => { if (msg) process.stderr.write(msg + '\\n'); process.exit(code); };
const vols = () => JSON.parse(read('vols.json', '{}'));
const setVols = (v) => write('vols.json', JSON.stringify(v));
const ctrs = () => JSON.parse(read('ctrs.json', '{}'));
const setCtrs = (c) => write('ctrs.json', JSON.stringify(c));
// QC-j1-r8-4: a container is named by its name or its id (as both engines take either).
const find = (k) => { const c = ctrs(); if (c[k]) return k; return Object.keys(c).find((nm) => c[nm].id === k) || null; };
const named = (id, nm) => fs.appendFileSync(p('id-names'), id + ' ' + nm + '\\n');
// Another run (or a hand) puts a new container under the name, on another volume, between this run's look and its act.
const swap = () => { const v = vols(); v['other-data'] = v['other-data'] || { label: '', marker: '', created: 't-other' }; setVols(v); const c = ctrs(); const id = nextId(); c.tensorsquare = { status: 'running', vol: 'other-data', commit: 'x', id, restarts: 0, port: '9999' }; setCtrs(c); named(id, 'tensorsquare'); log('swapped'); };
const imgs = () => JSON.parse(read('imgs.json', '{}'));
const last = args[args.length - 1];
const imageArg = args.find((a) => a.startsWith('localhost/tensorsquare'));
const flagValue = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const mounts = args.flatMap((a, i) => (args[i - 1] === '-v' ? [a] : []));
const dataVol = (mounts.find((m) => /:\\/data(:ro)?$/.test(m)) || '').replace(/:\\/data(:ro)?$/, '');
const nextId = () => { const k = Number(read('ids', '0')) + 1; write('ids', String(k)); return 'cid' + k; };
const implicit = (v, vol) => { v[vol] = { label: '', marker: '', created: 't' + nextId() + ' implicit' }; log('implicit volume ' + vol); };
const startOn = (name, vol, commit, port) => {
  const v = vols();
  if (!v[vol]) implicit(v, vol);
  v[vol].marker = commit; v[vol].data = true; v[vol].record = !(process.env.FIRST_START_PART || read('first-start-part')); setVols(v);
  const id = nextId();
  const c = ctrs(); c[name] = { status: 'running', vol, commit, id, restarts: 0, port: port || '8080', startedAt: 't' + id + ' +0000 UTC' }; setCtrs(c); named(id, name); write('started-ctr', '1');
};
const envPort = () => { const f = flagValue('--env-file'); const t = f && fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : ''; return (/^PORT=(\d+)$/m.exec(t) || [0, '8080'])[1]; };
const [cmd, sub] = args;
if (cmd === 'info') {
  // QC-j1-r8-7: the engine's own host name (Podman Host.Hostname, Docker Name): this machine's unless engine-host says.
  const ifmt = flagValue('--format') || '';
  if (ifmt.includes('Hostname') || ifmt.includes('{{.Name}}')) { out(((read('engine-host') || '').trim() || require('os').hostname()) + '\\n'); process.exit(0); }
  out((process.env.ENGINE_REMOTE || read('engine-remote') ? 'true' : 'false') + '\\n'); process.exit(0);
}
if (cmd === 'build') {
  const dir = last; const i = imgs(); i[flagValue('-t')] = fs.readFileSync(dir + '/RELEASE', 'utf8').split('\\n')[0]; write('imgs.json', JSON.stringify(i));
} else if (cmd === 'image') { out('sha256:0\\n');
} else if (cmd === 'volume') {
  if (sub === 'ls') { if (process.env.LIST_FAIL || read('list-fail')) fail(125, 'Error: listing failed'); const f = flagValue('--filter').replace(/^name=/, ''); out(Object.keys(vols()).filter((k) => k.includes(f)).map((k) => k + '\\n').join('')); }
  else if (sub === 'create') { const v = vols(); const lab = flagValue('--label').replace(/^tensorsquare\\.run=/, ''); if (!v[last]) v[last] = { label: process.env.RACE ? 'someone-else' : lab, marker: '', created: 't' + nextId() + ' made' }; setVols(v); log('created ' + last); out(last + '\\n'); }
  else if (sub === 'inspect') { if (process.env.VOLREAD_FAIL_AFTER_CREATE && read('made-ctr')) fail(125, 'Error: the storage driver failed'); if (process.env.VOLREAD_FAIL_AFTER_START && read('started-ctr')) fail(125, 'Error: the storage driver failed'); if (process.env.VANISH_AT_STOP_LOOK && read('seen-again') && !read('vanished')) { const vv = vols(); delete vv[last]; setVols(vv); write('vanished', '1'); } const v = vols()[last]; if (!v || process.env.INSPECT_FAIL || (read('inspect-fail-after-probe') && read('probed'))) fail(125, 'Error: no such file or directory'); out((flagValue('--format').includes('CreatedAt') ? v.label + '|' + (v.created || 't0 ' + last) : v.label) + '\\n'); }
  else if (sub === 'rm') { const v = vols(); delete v[last]; setVols(v); }
} else if (cmd === 'ps') {
  if (process.env.LIST_FAIL || read('list-fail')) fail(125, 'Error: listing failed');
  const fl = flagValue('--filter');
  if (fl.startsWith('label=com.docker.compose.project=')) { const pr = fl.slice('label=com.docker.compose.project='.length); out(Object.entries(ctrs()).filter(([, c]) => c.project === pr).map(([k]) => k + '\\n').join('')); process.exit(0); }
  if (fl.startsWith('id=')) { const id = fl.slice(3); out(Object.values(ctrs()).filter((c) => c.id === id).map((c) => c.id + '\\n').join('')); process.exit(0); }
  const f = fl.replace(/^name=/, ''); out(Object.keys(ctrs()).filter((k) => k.includes(f)).map((k) => k + '\\n').join(''));
} else if (cmd === 'container' && sub === 'inspect') {
  const k = find(last); const c = k && ctrs()[k]; if (!c || (read('ctr-inspect-fail') && read('restored'))) fail(125, 'Error: no such container');
  const fmt = flagValue('--format');
  const at = c.startedAt || 't0 +0000 UTC';
  if (process.env.VANISH_AT_STOP_LOOK && fmt.startsWith('{{.Id}} {{.Name}} {{.State.Status}}')) { const n = Number(read('looks') || 0) + 1; write('looks', String(n)); if (n >= 1) write('seen-again', '1'); }
  if (fmt.startsWith('{{.Id}} {{.Name}} {{.State.Status}}')) out(c.id + ' /' + k + ' ' + c.status + ' ' + c.vol + '\\n');
  else if (fmt.startsWith('{{.Id}} {{.State.Status}}')) out(c.id + ' ' + c.status + ' ' + c.vol + '\\n');
  else if (fmt.startsWith('{{.Id}} {{range .Mounts}}')) out(c.id + ' ' + c.vol + '\\n');
  else if (fmt.includes('State.Status')) out(c.status + ' ' + c.vol + '\\n');
  else if (fmt.includes('tensorsquare.run')) out((c.run || '') + '\\n');
  else if (fmt.includes('State.Running')) out(c.id + ' ' + (c.status === 'running') + ' ' + c.restarts + ' ' + at + '\\n');
  else if (fmt.includes('RestartCount')) out(c.id + ' ' + c.restarts + ' ' + at + '\\n');
  else out(c.vol + '\\n');
  // (J-r22 item 7: another actor replaces the container right after the check of its mount)
  if (process.env.REPLACE_AFTER_CHECK && fmt.includes('.Mounts') && !fmt.startsWith('{{.Id}}') && !read('replaced')) { const cc = ctrs(); const nid = nextId(); cc[k] = Object.assign({}, cc[k], { id: nid, status: 'created' }); setCtrs(cc); named(nid, 'someone-else'); write('replaced', nid); }
} else if (cmd === 'port') {
  const c = ctrs()[find(sub)]; if (c && c.status === 'running') out((c.port || '8080') + '/tcp -> ' + (c.addr || '127.0.0.1') + ':' + (c.port || '8080') + '\\n');
} else if (cmd === 'run') {
  const img = imgs()[imageArg];
  if (args.includes('--entrypoint') || args.includes('volume-state')) {
    if (last === '/app/RELEASE') { out((process.env.FAKE_RELEASE || img) + '\\n'); if (process.env.RELEASE_EXIT1) process.exit(1); }
    else if (args.includes('volume-state') && last === 'record') {
      if (process.env.REC_FAIL) fail(125, 'Error: the storage driver failed');
      // QC-j1-r7-7: a first start still running finishes its record unless the take-back stopped it first.
      if (process.env.SLOW_FIRST_START) { const c = Object.values(ctrs()).find((x) => x.vol === dataVol && x.status === 'running'); if (c) { const vv = vols(); vv[dataVol].record = true; setVols(vv); } }
      const v = vols()[dataVol]; process.exit(v && v.record ? 5 : 3);
    }
    else if (args.includes('volume-state')) {
      // The marker probe: 0 and the mark, 3 for none; the engine's own -v makes a missing volume (both engines do).
      if (process.env.MARK_FAIL || read('mark-fail')) fail(125, 'Error: the storage driver failed');
      write('probed', '1');
      const v = vols();
      if (process.env.VANISH_AT_PROBE && v[dataVol]) { delete v[dataVol]; setVols(v); }
      if (!v[dataVol]) { implicit(v, dataVol); setVols(v); process.exit(3); }
      if (v[dataVol].link) process.exit(4);
      if (!v[dataVol].marker) process.exit(v[dataVol].data ? 5 : 3);
      out('mark ' + v[dataVol].marker + '\\n');
    }
  } else if (last === 'settings') {
    if (read('swap-at-settings')) swap();
    // QC-j1-r9-5: another run's Compose puts a container in the project during this run's build.
    // QC-j1-r10-2: another's container under this Square's name, in its project, on the volume this run is to make.
    if (read('project-appears-here')) { const c = ctrs(); const id = nextId(); c.tensorsquare = { status: 'running', vol: 'sq-data', commit: 'x', id, restarts: 0, port: '9996', project: 'tensorsquare' }; setCtrs(c); named(id, 'tensorsquare-another'); log('project grew'); }
    if (read('project-appears')) { const c = ctrs(); const id = nextId(); c['tensorsquare-other'] = { status: 'running', vol: 'other-data', commit: 'x', id, restarts: 0, port: '9997', project: 'tensorsquare' }; setCtrs(c); named(id, 'tensorsquare-other'); log('project grew'); }
    const env = fs.readFileSync(flagValue('--env-file'), 'utf8');
    if (/^PORT=80$/m.test(env) || /^BAD=1$/m.test(env)) fail(1, '{"level":"error","msg":"PORT must be a port from 1024"}');
    const port = (/^PORT=(\\d+)$/m.exec(env) || /^TS_PORT=(\\d+)$/m.exec(env) || [0, '8080'])[1];
    out('{"level":"info"}\\nport ' + port + '\\n');
  } else if (last === 'restore') {
    for (const m of mounts) if (m.endsWith(':/restore/key:ro')) { const k = m.slice(0, -':/restore/key:ro'.length); write('key-seen', fs.readFileSync(k, 'utf8')); write('key-dir', k.replace(/\\/recovery\\.key$/, '')); }
    if (process.env.RESTORE_FAIL || read('restore-fail')) fail(3);
    const v = vols(); if (!v[dataVol]) fail(125, 'no volume');
    if (process.env.RESTORE_KILLED) { v[dataVol].data = true; setVols(v); process.kill(process.ppid, 'SIGTERM'); fail(1, 'stopped'); }
    if (process.env.RESTORE_KILLED_AFTER) { v[dataVol].data = true; v[dataVol].marker = img; setVols(v); process.kill(process.ppid, 'SIGTERM'); process.exit(0); }
    if (process.env.RESTORE_SWAP_MARKED) { v[dataVol] = { label: 'someone-else', marker: img, data: true, created: 't-swapped' }; setVols(v); process.exit(0); }
    if (process.env.RESTORE_SWAP) { v[dataVol] = { label: 'someone-else', marker: '', created: 't-swapped' }; setVols(v); process.exit(0); }
    v[dataVol].marker = img; v[dataVol].data = true; v[dataVol].record = true; setVols(v); write('restored', '1');
    if (process.env.PLANT_CTR) { const c = ctrs(); c.tensorsquare = { status: 'exited', vol: dataVol, commit: img, id: nextId(), restarts: 0 }; setCtrs(c); }
  } else if (args.includes('-d')) {
    const name = flagValue('--name'); const c = ctrs(); if (c[name]) fail(125, 'Error: name in use');
    const pub = (flagValue('-p') || '').split(':').pop();
    // A port taken at the start: Podman has made the container, which never runs (no mark on the volume).
    const cf = flagValue('--cidfile');
    if (process.env.PORT_TAKEN || read('port-taken')) { const v = vols(); if (!v[dataVol]) implicit(v, dataVol); setVols(v); const id = nextId(); c[name] = { status: 'created', vol: dataVol, commit: img, id, restarts: 0, port: pub }; setCtrs(c); named(id, name); if (cf) fs.writeFileSync(cf, id + '\\n'); fail(125, 'Error: address already in use'); }
    if (process.env.VOL_SWAP_AT_CREATE) { const v = vols(); v[dataVol] = { label: 'someone-else', marker: '', created: 't-swapped' }; setVols(v); }
    startOn(name, dataVol, img, pub); if (cf) fs.writeFileSync(cf, ctrs()[name].id + '\\n'); out((process.env.RUN_ID_LIES ? 'cid-other' : ctrs()[name].id) + '\\n');
  }
} else if (cmd === 'create') {
  // J-r21 item 8: a container made, not started (its volume made empty by the engine when the name is gone)
  const name = flagValue('--name'); const c = ctrs(); if (c[name]) fail(125, 'Error: name in use');
  const img = imgs()[imageArg]; const pub = (flagValue('-p') || '').split(':').pop(); const cf = flagValue('--cidfile');
  const v = vols(); if (process.env.VOL_SWAP_AT_CREATE) v[dataVol] = { label: 'someone-else', marker: '', created: 't-swapped' }; if (!v[dataVol]) implicit(v, dataVol); setVols(v);
  const id = nextId(); c[name] = { status: 'created', vol: dataVol, commit: img, id, restarts: 0, port: pub }; setCtrs(c); named(id, name); write('made-ctr', id);
  if (cf) fs.writeFileSync(cf, id + '\\n'); out((process.env.RUN_ID_LIES ? 'cid-other' : id) + '\\n');
} else if (cmd === 'start') {
  const c = ctrs(); const k = find(last); if (!k) fail(125, 'Error: no such container');
  if (process.env.PORT_TAKEN || read('port-taken')) fail(125, 'Error: address already in use');
  const x = c[k]; const v = vols(); if (!v[x.vol]) implicit(v, x.vol); write('started-ctr', '1');
  v[x.vol].marker = x.commit; v[x.vol].data = true; v[x.vol].record = !(process.env.FIRST_START_PART || read('first-start-part')); setVols(v);
  x.status = 'running'; x.startedAt = 't' + x.id + ' +0000 UTC'; setCtrs(c);
} else if (cmd === 'exec') {
  const c = ctrs()[find(sub)]; if (!c || c.status !== 'running') fail(125, 'Error: not running');
  const rest = args.slice(2);
  if (rest[0] === 'tensorsquare' && rest[1] === 'version') out('commit ' + c.commit + '\\n');
  else if (rest[0] === 'tensorsquare' && rest[1] === 'recovery:now') { if (process.env.PIN_FAIL || read('pin-fail')) fail(1, 'no point'); out('${PINNED}\\n'); }
  else if (rest[0] === 'cat') out(process.env.FAKE_COPY ?? read('copy', ${JSON.stringify(SEALED)}));
  else if (rest[0] === 'sha256sum') { out('${SEALED_SUM}  ' + rest[1] + '\\n'); if (read('swap-at-sum')) swap(); }
} else if (cmd === 'stop') { const c = ctrs(); const k = find(last); if (k) c[k].status = 'exited'; setCtrs(c);
} else if (cmd === 'rm') { const c = ctrs(); const k = find(last); if (k) delete c[k]; setCtrs(c);
} else if (cmd === 'compose') {
  write('compose-env', Object.entries(process.env).map(([k, v]) => k + '=' + v).join('\\n') + '\\n');
  if (args.includes('ps')) { const c = ctrs()[process.env.TS_CONTAINER]; if (c) out((read('compose-ps-lies') ? 'cid-other' : c.id) + '\\n'); process.exit(read('compose-ps-fails') ? 1 : 0); }
  if (args.includes('config')) { if (read('compose-config-fail')) fail(1, 'invalid interpolation format'); out('services:\\n  tensorsquare: {}\\n'); process.exit(0); }
  const vol = process.env.TS_VOLUME; const v = vols(); if (!v[vol]) fail(1, 'external volume ' + vol + ' not found');
  const name = process.env.TS_CONTAINER; const c = ctrs(); if (c[name]) fail(1, 'name in use');
  if (process.env.PORT_TAKEN || read('port-taken')) { c[name] = { status: 'created', vol, commit: process.env.TS_COMMIT, id: nextId(), restarts: 0, port: envPort(), project: flagValue('-p'), run: process.env.TS_RUN || '' }; setCtrs(c); named(c[name].id, name); fail(1, 'Error: address already in use'); }
  startOn(name, (read('compose-on') || '').trim() || vol, process.env.TS_COMMIT, envPort());
  const cc = ctrs(); cc[name].project = flagValue('-p'); cc[name].run = process.env.TS_RUN || ''; setCtrs(cc);
  // QC-j1-r12-9: after a successful up, the name now holds another's container (no token).
  if (read('another-after-up')) { const k = ctrs(); const id = nextId(); k[name] = { status: 'running', vol, commit: 'x', id, restarts: 0, port: '9994', project: flagValue('-p'), run: '' }; setCtrs(k); named(id, name + '-another'); }
  // QC-j1-r11-5: a container another put in the project, on this run's volume, as its up fails.
  if (read('up-fails-with-another')) { const k = ctrs(); const id = nextId(); k[name] = { status: 'running', vol, commit: 'x', id, restarts: 0, port: '9995', project: flagValue('-p'), run: '' }; setCtrs(k); named(id, name + '-another'); fail(1, 'Error: up failed'); }
}
`;
const FLY = `#!/bin/sh
S=$STATE
echo "fly $*" >> "$S/log"
if [ -n "\${FAULT:-}" ]; then case " $* " in *"$FAULT"*) echo FAULT >> "$S/log"; exit 1 ;; esac; fi
for a; do last=$a; done
app=; prev=; for a; do [ "$prev" = -a ] || [ "$prev" = --app ] || [ "$prev" = --name ] && app=$a; prev=$a; done
known() { grep -qxF "$app" "$S/apps" 2>/dev/null; }
case "$1" in
  apps) [ ! -f "$S/apps-fail" ] || exit 1; echo "NAME OWNER STATUS LATEST DEPLOY"; sed 's/$/ personal deployed 1m/' "$S/apps" 2>/dev/null || true ;;
  machines) known || { echo "Error: could not find App" >&2; exit 1; }; [ -z "\${MACHINES_FAIL_AFTER_DEPLOY:-}" ] || ! grep -q '^fly deploy ' "$S/log" || { echo "Error: listing failed" >&2; exit 1; }; cat "$S/machines" 2>/dev/null || true ;;
  volumes) known || exit 1; cat "$S/fly-volumes" 2>/dev/null || true ;;
  ssh)
    case "$2" in
      console) case "$last" in *version) echo "commit $(cat "$S/fly-running")" ;; *recovery:now*) echo "${PINNED}" ;; sha256sum*) echo "${SEALED_SUM}  ${PIN}" ;;
        "printenv FLY_REGION") cat "$S/fly-region" 2>/dev/null || echo ams ;;
        "cat /proc/sys/kernel/random/boot_id") cat "$S/boot-id" 2>/dev/null || echo 0b0c0d0e-0000-4000-8000-000000000001; [ -z "\${BOOT_EXIT_255:-}" ] || exit 255
          bn=\$(( \$(cat "$S/boot-n" 2>/dev/null || echo 0) + 1 )); echo \$bn > "$S/boot-n"; [ -z "\${BOOT_EXIT_SECOND:-}" ] || [ \$bn -lt 2 ] || exit 255 ;; esac ;;
      sftp)
        remote=$6
        # Git Bash's path conversion for a Windows program, unless the argument's prefix is excluded.
        if [ -f "$S/msys" ]; then case "$remote" in /*) case ":\${MSYS2_ARG_CONV_EXCL:-}:" in *:/data/:*) ;; *) remote="C:/Program Files/Git$remote" ;; esac ;; esac; fi
        case "$remote" in /data/recovery/*) ;; *) echo "Error: $remote: no such file" >&2; exit 1 ;; esac
        printf '%b' "\${FAKE_COPY:-${SEALED.replace('\n', '\\n')}}" > "$last" ;;
    esac ;;
  launch) echo "$app" >> "$S/apps"; echo "app = 'rewritten-by-launch'" > fly.toml ;;
  deploy)
    known || { echo "Error: could not find App" >&2; exit 1; }
    sed -n 1p "$2/RELEASE" > "$S/fly-running"; cp "$2/fly.toml" "$S/fly-config"; ls "$2" > "$S/fly-files"
    if [ -n "\${MACHINES_AFTER:-}" ]; then printf '%b' "$MACHINES_AFTER" > "$S/machines"; elif [ ! -s "$S/machines" ]; then echo m1 > "$S/machines"; fi ;;
esac
`;
const CURL = `#!/bin/sh
S=$STATE
echo "curl $*" >> "$S/log"
[ -z "\${RELABEL_AT_HEALTH:-}" ] || node -e "const f='$S/vols.json';const v=JSON.parse(require('fs').readFileSync(f,'utf8'));for(const k in v)v[k].label='someone-else';require('fs').writeFileSync(f,JSON.stringify(v))"
[ -z "\${UNHEALTHY:-}" ] || { echo '{"ok":false}'; exit 22; }
# QC-j1-r18-13: the body's first bytes arrive, then the connection is cut (curl exit 18).
[ -z "\${CUT_AFTER_FRAGMENT:-}" ] || { printf '{"ok":true'; exit 18; }
[ -z "\${NESTED_BODY:-}" ] || { echo '{"error":{"ok":true}}'; exit 0; }
if [ -n "\${RESTART_AFTER_HEALTH:-}" ]; then node -e "const f='$S/ctrs.json';const c=JSON.parse(require('fs').readFileSync(f,'utf8'));for(const k in c)c[k].restarts++;require('fs').writeFileSync(f,JSON.stringify(c))"; fi
# A stop and a start by hand in the check window: the same id, running, the same count; only the start time moves.
if [ -n "\${HAND_RESTART_AFTER_HEALTH:-}" ]; then node -e "const f='$S/ctrs.json';const c=JSON.parse(require('fs').readFileSync(f,'utf8'));for(const k in c)c[k].startedAt='t-later +0000 UTC';require('fs').writeFileSync(f,JSON.stringify(c))"; fi
[ -z "\${FLY_RESTART_AFTER_HEALTH:-}" ] || echo 0b0c0d0e-0000-4000-8000-000000000002 > "$S/boot-id" 
echo '{"ok":true}'
`;
const SYNC = `#!/bin/sh
[ "$1" = --version ] && exit 0
echo "sync $*" >> "$STATE/log"
`;
const SS = `#!/bin/sh
[ ! -f "$STATE/ss-fail" ] || exit 1
for a; do last=$a; done
p=\${last##*:}
# Another program's port (listening), or a running container's own.
if grep -qxF "$p" "$STATE/listening-other" 2>/dev/null; then echo "LISTEN 0 4096 10.0.0.5:$p 0.0.0.0:*"; exit 0; fi
if grep -qxF "$p" "$STATE/listening" 2>/dev/null || node -e "const c=JSON.parse(require('fs').readFileSync('$STATE/ctrs.json','utf8'));process.exit(Object.values(c).some((x)=>x.status==='running'&&String(x.port||'8080')==='$p')?0:1)" 2>/dev/null; then echo "LISTEN 0 4096 127.0.0.1:$p 0.0.0.0:*"; fi
exit 0
`;
const git = (cwd, ...a) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};

/** A clone holding the deploy scripts and the example fly.toml at one commit, release.env, a settings file, the model. */
function setup({ volume = 'sq-data', container } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-'));
  made.push(base);
  const repo = path.join(base, 'clone');
  for (const f of ['deploy/preflight.sh', 'deploy/container/build.sh', 'deploy/container/deploy.sh', 'deploy/container/compose.yaml', 'fly.toml']) {
    fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, f), path.join(repo, f));
  }
  assert.equal(previousRelease(repo), OLD);
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'release');
  const commit = git(repo, 'rev-parse', 'HEAD');
  const rel = path.join(base, 'release.env');
  fs.writeFileSync(rel, `RELEASE_COMMIT=${commit}\r\n`);
  const settings = path.join(base, 'square.env');
  fs.writeFileSync(settings, `TS_PUBLIC_URL=https://square.example.org\nTS_TRUST_PROXY=1\n${volume ? `TS_VOLUME=${volume}\n` : ''}${container ? `TS_CONTAINER=${container}\n` : ''}`);
  const state = path.join(base, 'state');
  const bin = path.join(base, 'bin');
  const tmp = path.join(base, 'tmp');
  for (const d of [state, bin, tmp]) fs.mkdirSync(d);
  fs.writeFileSync(path.join(bin, 'model.cjs'), MODEL);
  fs.writeFileSync(path.join(bin, 'engine'), `#!/bin/sh\nexec node ${path.join(bin, 'model.cjs')} ${state} "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'fly'), FLY, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'curl'), CURL, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'sync'), SYNC, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'ss'), SS, { mode: 0o755 });
  const s = {
    base, repo, commit, rel, settings, state, volume, name: container ?? 'tensorsquare', points: path.join(base, 'points'),
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, STATE: state, ENGINE: path.join(bin, 'engine'), FLY: path.join(bin, 'fly'), CURL: path.join(bin, 'curl'), DEPLOY_TRIES: '1', TMPDIR: tmp, DEPLOY_LOCKS: path.join(base, 'locks') },
  };
  return s;
}
const deploy = (s, args, extra = {}, input = '') =>
  spawnSync('sh', [path.join(s.repo, 'deploy/container/deploy.sh'), ...args], { cwd: s.base, encoding: 'utf8', env: { ...s.env, ...extra }, input, timeout: 60_000 });
const log = (s) => (fs.existsSync(path.join(s.state, 'log')) ? fs.readFileSync(path.join(s.state, 'log'), 'utf8').split('\n').filter(Boolean) : []);
const json = (s, f) => JSON.parse(fs.existsSync(path.join(s.state, f)) ? fs.readFileSync(path.join(s.state, f), 'utf8') : '{}');
const putVol = (s, name, marker = '', label = '') => { const v = json(s, 'vols.json'); v[name] = { label, marker }; fs.writeFileSync(path.join(s.state, 'vols.json'), JSON.stringify(v)); };
const putCtr = (s, name, c) => { const all = json(s, 'ctrs.json'); all[name] = { id: 'cid0-' + name, restarts: 0, ...c }; fs.writeFileSync(path.join(s.state, 'ctrs.json'), JSON.stringify(all)); fs.appendFileSync(path.join(s.state, 'id-names'), all[name].id + ' ' + name + '\n'); };
/** QC-j1-r8-4: each container id the model knew, with the name it was made under. */
const idNames = (s) => Object.fromEntries((fs.existsSync(path.join(s.state, 'id-names')) ? fs.readFileSync(path.join(s.state, 'id-names'), 'utf8') : '').split('\n').filter(Boolean).map((l) => l.split(' ')));
const at = (lines, re) => lines.findIndex((l) => re.test(l));
const MUTATING = /^engine (?:stop|rm|volume create|volume rm|run -d|create|start)\b|^engine compose (?!.* config$)/;
const COMPOSE_ALLOWED = /^(PATH|HOME|USER|LOGNAME|XDG_RUNTIME_DIR|TMPDIR|CONTAINER_HOST|CONTAINER_CONNECTION|CONTAINER_SSHKEY|CONTAINERS_\w*|DOCKER_\w*|BUILDAH_\w*|TS_COMMIT|TS_CONTAINER|TS_VOLUME|TS_RUN|PWD|SHLVL|_|OLDPWD)$/;

/**
 * The seven properties of section 5, on one run. `before`: the model's volumes before the run; `planted`: files in the
 * points folder before it.
 */
function properties(s, r, { before, planted, first }) {
  const lines = log(s);
  const created = lines.filter((l) => /^created /.test(l)).map((l) => l.slice(8));
  // 1. every /data mount names the settings file's volume, which existed before or was made by this run with --first.
  for (const l of lines) {
    for (const m of l.matchAll(/-v (\S+):\/data(?::ro)?(?:\s|$)/g)) {
      assert.equal(m[1], s.volume, `a /data mount of another volume: ${l}`);
      assert.ok(Object.hasOwn(before, m[1]) || (first && created.includes(m[1])), `a /data mount of a volume neither there nor made with --first: ${l}`);
    }
    if (/^engine compose .* up -d$/.test(l)) assert.ok(Object.hasOwn(before, s.volume) || (first && created.includes(s.volume)), 'Compose started on a volume neither there nor made with --first');
  }
  assert.ok(!lines.includes('implicit volume ' + s.volume) && !lines.some((l) => l.startsWith('implicit volume')), 'no volume made by a run -d');
  for (const c of created) assert.ok(first, `a volume made without --first: ${c}`);
  // 2. no stop, remove, up or create before the plan and the settings check.
  const firstMut = at(lines, MUTATING);
  if (firstMut >= 0) {
    const settings = at(lines, /^engine run --rm .* settings$/);
    assert.ok(settings >= 0 && settings < firstMut, `a change before the settings check: ${lines[firstMut]}`);
    assert.match(r.stderr, /^deploy: |plan: /m);
    assert.match(r.stderr, /plan: /, 'a change without a plan');
  }
  // 3. a pin and its copy before the first stop when the volume ran another release; no pin on the same release.
  const stop = at(lines, /^engine stop /);
  const pinAt = at(lines, /recovery:now --pin/);
  const mark = before[s.volume]?.marker;
  if (stop >= 0 && mark && mark !== s.commit) {
    const copy = at(lines, / cat \/data\/recovery\//);
    const sum = at(lines, / sha256sum /);
    const sync = lines.findIndex((l) => l.startsWith('sync'));
    assert.ok(pinAt >= 0 && pinAt < copy && copy < sum && sum < sync && sync < stop, 'pin, copy, check, sync, then stop');
  }
  if (mark === s.commit) assert.equal(pinAt, -1, 'no pin on the same release');
  // 4. a volume removed only if this run made it; a container only by the id of one under the settings file's name
  // (QC-j1-r8-4: by id, never by the name, which another run may have moved).
  const ids = idNames(s);
  for (const l of lines) {
    const v = /^engine volume rm (\S+)$/.exec(l);
    if (v) assert.ok(created.includes(v[1]), `removed a volume this run didn't make: ${l}`);
    const c = /^engine (?:stop -t 30|rm -f|rm|exec|port) (\S+)/.exec(l);   // (J-r21 item 8: rm -f tried before rm)
    if (c) assert.equal(ids[c[1]], s.name, l);
  }
  // 6. exit 0 only after J8 on the container it started; the points folder's files unchanged. Property 1 on the started
  // container itself (QC-j1-r5-35): its /data is the settings file's volume.
  if (r.status === 0) {
    assert.equal(json(s, 'ctrs.json')[s.name]?.vol, s.volume, 'the started container is on the settings file’s volume');
    const started = Math.max(at(lines, /^engine (?:run -d|create) /), at(lines, /^engine compose /));
    const health = at(lines, /^curl .*\/healthz$/);
    const sames = lines.map((l, i) => (/^engine container inspect --format \{\{\.Id\}\} \{\{\.State\.Running\}\} \{\{\.RestartCount\}\}/.test(l) ? i : -1)).filter((i) => i >= 0);
    assert.ok(started >= 0 && started < health && sames.length >= 2 && sames[0] > health, 'healthy, then the same container, twice');
  }
  for (const [f, text] of Object.entries(planted)) assert.equal(fs.readFileSync(f, 'utf8'), text, `a file in the points folder changed: ${f}`);
  // 7. Compose's environment within the allow-list.
  if (fs.existsSync(path.join(s.state, 'compose-env'))) {
    for (const l of fs.readFileSync(path.join(s.state, 'compose-env'), 'utf8').split('\n').filter(Boolean)) assert.match(l.split('=')[0], COMPOSE_ALLOWED, `Compose saw ${l}`);
  }
}

const VOLUMES = ['absent', 'same', 'other', 'nomarker'];
const CONTAINERS = ['absent', 'stopped', 'running', 'running-pinfail', 'other-volume', 'engine-fails'];
/** One scenario's model, before the run. */
function scenario(s, vol, ctr) {
  if (vol === 'same') putVol(s, s.volume, s.commit);
  if (vol === 'other') putVol(s, s.volume, OLD);
  if (vol === 'nomarker') putVol(s, s.volume, '');
  const onTarget = vol === 'absent' ? 'elsewhere-data' : s.volume;
  if (vol === 'absent') putVol(s, 'elsewhere-data', OLD);
  const runningCommit = vol === 'same' ? s.commit : OLD;
  if (ctr === 'stopped') putCtr(s, s.name, { status: 'exited', vol: onTarget, commit: runningCommit });
  if (ctr === 'running' || ctr === 'running-pinfail') putCtr(s, s.name, { status: 'running', vol: onTarget, commit: runningCommit });
  if (ctr === 'running-pinfail') fs.writeFileSync(path.join(s.state, 'pin-fail'), '1');
  if (ctr === 'other-volume') { putVol(s, 'other-data', OLD); putCtr(s, s.name, { status: 'running', vol: 'other-data', commit: OLD }); }
  if (ctr === 'engine-fails') fs.writeFileSync(path.join(s.state, 'list-fail'), '1');
}
function plant(s) {
  const dir = path.join(s.points, s.name);
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, '20261101T000000Z.pinned.tar.gpg');
  fs.writeFileSync(f, 'an earlier copy\n');
  return { [f]: 'an earlier copy\n' };
}

/** deploy.sh, run without blocking, so the property test's hundreds of runs share the machine's cores. */
const deployAsync = (s, args, extra = {}) =>
  new Promise((resolve) => {
    const c = spawn('sh', [path.join(s.repo, 'deploy/container/deploy.sh'), ...args], { cwd: s.base, env: { ...s.env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    c.stdout.on('data', (d) => { stdout += d; });
    c.stderr.on('data', (d) => { stderr += d; });
    const t = setTimeout(() => c.kill('SIGKILL'), 120_000);
    c.on('close', (status) => { clearTimeout(t); resolve({ status, stdout, stderr }); });
  });
/** Runs async jobs a few at a time; every failure is reported, the first one thrown. */
async function pool(jobs, width = Math.max(2, Math.min(8, os.cpus().length))) {
  const failures = [];
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const job = jobs[next++];
      try {
        await job();
      } catch (e) {
        failures.push(e);
      }
    }
  };
  await Promise.all(Array.from({ length: width }, worker));
  if (failures.length) {
    failures[0].message = `${failures.length} of ${jobs.length} cases failed; the first:\n${failures[0].message}`;
    throw failures[0];
  }
  return jobs.length;
}

/** One case of the property test: the table's outcome, then the seven properties, then the same command again. */
async function propertyCase(verb, vol, ctr, first, move, badSettings) {
  const s = setup();
  scenario(s, vol, ctr);
  if (badSettings) fs.appendFileSync(s.settings, 'PORT=80\n');
  const planted = plant(s);
  const before = json(s, 'vols.json');
  const args = [verb, s.rel, s.settings, ...(first ? ['--first'] : []), ...(move ? ['--move'] : [])];
  const r = await deployAsync(s, args);
  const label = `${verb} vol=${vol} ctr=${ctr} first=${first} move=${move} bad=${badSettings}`;
  try {
    properties(s, r, { before, planted, first });
    // The table's outcomes.
    if (badSettings || ctr === 'engine-fails') assert.notEqual(r.status, 0, 'refused');
    if (vol === 'absent' && !first) assert.notEqual(r.status, 0, 'no volume without --first');
    if (vol !== 'absent' && first) assert.notEqual(r.status, 0, '--first on a volume that exists');
    if (vol === 'nomarker') assert.notEqual(r.status, 0, 'no marker');
    if (vol === 'other' && ctr !== 'running') assert.notEqual(r.status, 0, 'an upgrade needs the Square running on the volume');
    if (ctr === 'other-volume' && !move) assert.notEqual(r.status, 0, 'a move needs --move');
    if (vol === 'same' && !first && !badSettings && !move && ['absent', 'stopped', 'running', 'running-pinfail'].includes(ctr)) assert.equal(r.status, 0, 'the same release starts, whatever holds the name');
    if (vol === 'other' && ctr === 'running' && !first && !move && !badSettings) assert.equal(r.status, 0, 'an upgrade with the Square running');
    if (vol === 'absent' && first && ctr === 'absent' && !move && !badSettings) assert.equal(r.status, 0, 'a first deploy');
    // 5. the same command again, with no fault: on the settings file's volume, or refused, never another volume.
    fs.rmSync(path.join(s.state, 'pin-fail'), { force: true });
    fs.rmSync(path.join(s.state, 'list-fail'), { force: true });
    const r2 = await deployAsync(s, args);
    const c = json(s, 'ctrs.json')[s.name];
    if (r2.status === 0) assert.equal(c.vol, s.volume, 'the second run ends on the settings file’s volume');
    else if (c && c.status === 'running') assert.ok(c.vol === s.volume || Object.hasOwn(before, c.vol), 'never moved to a volume nobody named');
  } catch (e) {
    e.message = `${label}\n${e.message}\n--- stderr\n${r.stderr}\n--- log\n${log(s).join('\n')}`;
    throw e;
  }
}

test('the property test (consult 3, section 5): every combination of volume, container, --first, --move and verb keeps all seven properties; refused settings on every volume and container', async () => {
  const jobs = [];
  for (const verb of ['vps', 'compose']) {
    for (const vol of VOLUMES) {
      for (const ctr of CONTAINERS) {
        for (const first of [false, true]) for (const move of [false, true]) jobs.push(() => propertyCase(verb, vol, ctr, first, move, false));
        jobs.push(() => propertyCase(verb, vol, ctr, false, false, true));
        jobs.push(() => propertyCase(verb, vol, ctr, true, false, true));
      }
    }
  }
  assert.equal(await pool(jobs), 2 * 4 * 6 * 6);
});

test('the property test, with a fault on each engine call of the ordinary paths (first deploy, same release, upgrade, move)', async () => {
  const paths = [
    ['first', (s) => scenario(s, 'absent', 'absent'), ['--first']],
    ['same', (s) => scenario(s, 'same', 'running'), []],
    ['upgrade', (s) => scenario(s, 'other', 'running'), []],
    ['move', (s) => scenario(s, 'same', 'other-volume'), ['--move']],
  ];
  const jobs = [];
  for (const verb of ['vps', 'compose']) {
    for (const [name, make, flags] of paths) {
      const probe = setup();
      make(probe);
      const ok = await deployAsync(probe, [verb, probe.rel, probe.settings, ...flags]);
      assert.equal(ok.status, 0, `${verb} ${name}: ${ok.stderr}`);
      const calls = log(probe).filter((l) => l.startsWith('engine ')).length;
      for (let k = 1; k <= calls; k++) {
        jobs.push(async () => {
          const s = setup();
          make(s);
          const planted = plant(s);
          const before = json(s, 'vols.json');
          fs.writeFileSync(path.join(s.state, 'fault-at'), String(k));
          const r = await deployAsync(s, [verb, s.rel, s.settings, ...flags]);
          try {
            assert.notEqual(r.status, 0, 'a fault never ends in success');
            properties(s, r, { before, planted, first: flags.includes('--first') });
            // QC-j1-r5-20 = o1: the same command again works: a first deploy took back what it made unless its Square
            // marked the volume (then it is deployed on without --first); the same release simply runs again.
            if (name === 'first' || name === 'same') {
              fs.rmSync(path.join(s.state, 'fault-at'));
              const recorded = json(s, 'vols.json')[s.volume]?.record;
              if (name === 'first' && !recorded) assert.equal(Object.hasOwn(json(s, 'vols.json'), s.volume), false, 'a volume this run made with no record is taken back');
              const again = name === 'first' && recorded ? [] : flags;
              const r2 = await deployAsync(s, [verb, s.rel, s.settings, ...again]);
              assert.equal(r2.status, 0, `the same command again: ${r2.stderr}`);
            }
          } catch (e) {
            e.message = `${verb} ${name} fault at call ${k}\n${e.message}\n--- stderr\n${r.stderr}\n--- log\n${log(s).join('\n')}`;
            throw e;
          }
        });
      }
    }
  }
  await pool(jobs);
});

test('J10: no TS_VOLUME in the settings file: refused before any engine call; the file is read once', () => {
  let s = setup({ volume: '' });
  const r = deploy(s, ['vps', s.rel, s.settings, '--first']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /names no TS_VOLUME/);
  assert.deepEqual(log(s), []);
  for (const bad of ['Sq-Data', 'sq data', '-x', 'a/b']) {
    s = setup({ volume: bad });
    assert.notEqual(deploy(s, ['vps', s.rel, s.settings, '--first']).status, 0, bad);
    assert.deepEqual(log(s), [], bad);
  }
  // An edit of the settings file while the run goes on is not used: the run's own copy is.
  s = setup();
  const r2 = deploy(s, ['compose', s.rel, s.settings, '--first']);
  assert.equal(r2.status, 0, r2.stderr);
  const envFile = /--env-file (\S+)/.exec(log(s).find((l) => /^engine compose /.test(l)))[1];
  assert.notEqual(envFile, s.settings, 'Compose reads the run’s copy, never the owner’s file');
  assert.ok(log(s).filter((l) => /--env-file /.test(l)).every((l) => !l.includes(s.settings)), 'no engine call reads the owner’s file');
});

test('J10: TS_CONTAINER names the container (tensorsquare unless set); the project is its name; Compose sees the two names', () => {
  let s = setup();
  assert.equal(deploy(s, ['compose', s.rel, s.settings, '--first']).status, 0);
  const env = fs.readFileSync(path.join(s.state, 'compose-env'), 'utf8');
  assert.match(env, /^TS_CONTAINER=tensorsquare$/m);
  assert.match(env, /^TS_VOLUME=sq-data$/m);
  assert.match(env, new RegExp(`^TS_COMMIT=${s.commit}$`, 'm'));
  assert.ok(log(s).some((l) => /^engine compose -p tensorsquare -f \S+\/compose\.yaml --env-file \S+ up -d$/.test(l)));
  assert.ok(!log(s).some((l) => /-f deploy\/container\/compose\.yaml/.test(l)), 'never the working tree’s file (QC-j1-r5-35)');
  s = setup({ container: 'sq-two' });
  assert.equal(deploy(s, ['vps', s.rel, s.settings, '--first']).status, 0);
  assert.ok(log(s).some((l) => /^engine (?:run -d|create) --name sq-two .*-v sq-data:\/data .*--cap-add CHOWN --cap-add DAC_OVERRIDE /.test(l)));
  assert.ok(fs.existsSync(path.join(s.points, 'sq-two')), 'its points folder by its name');
});

test('J12: the plan is printed before anything changes; a refused settings file stops before any stop; the port is the image’s', () => {
  const s = setup();
  scenario(s, 'other', 'running');
  fs.appendFileSync(s.settings, 'TS_PORT=9000\n');
  const r = deploy(s, ['vps', s.rel, s.settings]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, new RegExp(`plan: upgrade on sq-data from ${OLD}`));
  assert.ok(log(s).some((l) => l.includes('-p 127.0.0.1:9000:9000')));
  assert.ok(log(s).some((l) => /^curl .*127\.0\.0\.1:9000\/healthz$/.test(l)));
  // QC-j1-r4-35: PORT=80 refused by the image with the running Square untouched.
  const t = setup();
  scenario(t, 'other', 'running');
  fs.appendFileSync(t.settings, 'PORT=80\n');
  const f = deploy(t, ['vps', t.rel, t.settings]);
  assert.notEqual(f.status, 0);
  assert.match(f.stderr, /refused the settings file/);
  assert.ok(!log(t).some((l) => /recovery:now|^engine (stop|rm)/.test(l)), 'no pin, nothing stopped');
  assert.equal(json(t, 'ctrs.json').tensorsquare.status, 'running');
});

test('J13: a volume made by this run carries its label; a create that finds another volume stops with nothing removed', () => {
  let s = setup();
  assert.equal(deploy(s, ['vps', s.rel, s.settings, '--first']).status, 0);
  const lab = json(s, 'vols.json')['sq-data'].label;
  assert.match(lab, /^[0-9a-f]{12}$/);
  assert.ok(log(s).some((l) => l === `engine volume create --label tensorsquare.run=${lab} sq-data`));
  // The volume appears between the listing and the create (an engine whose create succeeds on an existing volume):
  // the label read back isn't this run's, so the run stops with nothing removed and nothing started.
  s = setup();
  const r = deploy(s, ['vps', s.rel, s.settings, '--first'], { RACE: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /isn't the one this run made/);
  assert.ok(!log(s).some((l) => /^engine (volume rm|run -d|create|start|compose|stop|rm)\b/.test(l)));
  assert.ok(Object.hasOwn(json(s, 'vols.json'), 'sq-data'), 'the other volume left as it is');
});

test('J14: the pin’s copy into <points>/<container>/, flushed before the first stop; an existing different file under the name is refused; identical passes', () => {
  let s = setup();
  scenario(s, 'other', 'running');
  assert.equal(deploy(s, ['vps', s.rel, s.settings]).status, 0);
  const copy = path.join(s.points, 'tensorsquare', path.basename(PIN));
  assert.equal(fs.readFileSync(copy, 'utf8'), SEALED);
  assert.deepEqual(fs.readdirSync(path.join(s.points, 'tensorsquare')).filter((f) => f.endsWith('.part')), [], 'no temporary file left');
  const lines = log(s);
  assert.ok(lines.findIndex((l) => l.startsWith('sync')) < at(lines, /^engine stop /));
  // A different file already under the name: refused, nothing stopped, the file unchanged.
  s = setup();
  scenario(s, 'other', 'running');
  fs.mkdirSync(path.join(s.points, 'tensorsquare'), { recursive: true });
  fs.writeFileSync(path.join(s.points, 'tensorsquare', path.basename(PIN)), 'another point\n');
  const r = deploy(s, ['vps', s.rel, s.settings]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /is there and isn't this point/);
  assert.equal(fs.readFileSync(path.join(s.points, 'tensorsquare', path.basename(PIN)), 'utf8'), 'another point\n');
  assert.ok(!log(s).some((l) => /^engine stop /.test(l)));
  // The same bytes already there: passes.
  s = setup();
  scenario(s, 'other', 'running');
  fs.mkdirSync(path.join(s.points, 'tensorsquare'), { recursive: true });
  fs.writeFileSync(path.join(s.points, 'tensorsquare', path.basename(PIN)), SEALED);
  assert.equal(deploy(s, ['vps', s.rel, s.settings]).status, 0);
  // Two Squares, the same stamp: both kept, each in its own folder.
  const a = setup({ container: 'sq-a' });
  scenario(a, 'other', 'running');
  assert.equal(deploy(a, ['vps', a.rel, a.settings, '--points', s.points]).status, 0);
  assert.ok(fs.existsSync(path.join(s.points, 'sq-a', path.basename(PIN))) && fs.existsSync(path.join(s.points, 'tensorsquare', path.basename(PIN))));
  // A bad copy: refused before anything stops, nothing kept.
  const b = setup();
  scenario(b, 'other', 'running');
  fs.writeFileSync(path.join(b.state, 'copy'), 'damaged');
  assert.notEqual(deploy(b, ['vps', b.rel, b.settings]).status, 0);
  assert.ok(!log(b).some((l) => /^engine stop /.test(l)));
  assert.deepEqual(fs.readdirSync(path.join(b.points, 'tensorsquare')).filter((f) => !f.startsWith('.deploy')), []);
});

test('QC-j1-r3-32, QC-j1-r4-7: one deploy at a time per Square, the lock beside its points; a restore takes the same lock', () => {
  const s = setup();
  const lock = path.join(s.points, 'tensorsquare', '.deploy.lock');
  fs.mkdirSync(lock, { recursive: true });
  fs.writeFileSync(path.join(lock, 'pid'), `${process.pid}\n`);
  for (const args of [['vps', s.rel, s.settings, '--first'], ['restore', s.rel, s.settings, path.join(s.base, 'p.tar.gpg')]]) {
    if (args[0] === 'restore') fs.writeFileSync(args[3], 'sealed');
    const r = deploy(s, args, {}, 'k\n');
    assert.notEqual(r.status, 0, args[0]);
    assert.match(r.stderr, /another deploy of this Square is running/);
  }
  assert.deepEqual(log(s), []);
  assert.ok(fs.existsSync(lock), 'another’s lock is left alone');
});

test('QC-j1-r4-11: a points folder that leads into the clone through a link is refused, before anything is made', () => {
  let s = setup();
  fs.symlinkSync(s.repo, path.join(s.base, 'into-clone'));
  const r = deploy(s, ['vps', s.rel, s.settings, '--first', '--points', path.join(s.base, 'into-clone', 'pts')]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /outside this clone/);
  assert.equal(fs.existsSync(path.join(s.repo, 'pts')), false);
  assert.deepEqual(log(s), []);
  s = setup();
  fs.symlinkSync(s.repo, s.points);
  assert.notEqual(deploy(s, ['vps', s.rel, s.settings, '--first']).status, 0);
  assert.deepEqual(log(s), []);
});

test('J8: not healthy, or restarted after it answered, is a failure', () => {
  let s = setup();
  assert.notEqual(deploy(s, ['vps', s.rel, s.settings, '--first'], { UNHEALTHY: '1' }).status, 0);
  // QC-j1-r18-13: a probe that printed the fragment and then failed (curl exit 18) is not healthy.
  s = setup();
  const cut = deploy(s, ['vps', s.rel, s.settings, '--first'], { CUT_AFTER_FRAGMENT: '1' });
  assert.notEqual(cut.status, 0);
  assert.match(cut.stderr, /didn't answer healthy/);
  s = setup();
  const r = deploy(s, ['vps', s.rel, s.settings, '--first'], { RESTART_AFTER_HEALTH: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /restarted or was replaced/);
});

test('QC-j1-r20-14, -o2, -23: the image\u2019s release read checked; a second boot read that fails is said so; --move looks at its volume again before the stop', () => {
  let s = setup();
  let r = deploy(s, ['vps', s.rel, s.settings, '--first'], { RELEASE_EXIT1: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /couldn't read the release from the image built/);
  s = setup();
  scenario(s, 'same', 'other-volume');
  r = deploy(s, ['vps', s.rel, s.settings, '--move'], { VANISH_AT_STOP_LOOK: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /changed since this run checked it|couldn't ask the engine again about the volume/);
  assert.ok(!log(s).some((l) => /^engine stop\b/.test(l)), 'nothing stopped');
  s = setup();
  fs.writeFileSync(path.join(s.state, 'fly-running'), `${s.commit}\n`);
  fs.writeFileSync(path.join(s.state, 'machines'), 'm1\n');
  fs.writeFileSync(path.join(s.state, 'apps'), 'my-square\n');
  r = deploy(s, ['fly', s.rel, 'my-square'], { BOOT_EXIT_SECOND: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /couldn't read the Machine's boot id again after the deploy/);
});

test('refused before any change: an image that is not the release, a clone that is not the release', () => {
  let s = setup();
  assert.notEqual(deploy(s, ['vps', s.rel, s.settings, '--first'], { FAKE_RELEASE: '1'.repeat(40) }).status, 0);
  assert.ok(!log(s).some((l) => MUTATING.test(l) || /:\/data/.test(l)));
  s = setup();
  fs.writeFileSync(path.join(s.repo, 'stray.txt'), 'x');
  assert.notEqual(deploy(s, ['vps', s.rel, s.settings, '--first']).status, 0);
  assert.deepEqual(log(s), []);
});

test('the going-back path (QC-j1-r4-5): restore onto a new volume, then the old release with --move; the failing volume is kept whole', () => {
  const s = setup({ volume: 'sq-restored' });
  // The new release is broken on sq-data (running, its pin failing); the owner goes back.
  putVol(s, 'sq-data', '9'.repeat(40));
  putCtr(s, 'tensorsquare', { status: 'running', vol: 'sq-data', commit: '9'.repeat(40) });
  fs.writeFileSync(path.join(s.state, 'pin-fail'), '1');
  const point = path.join(s.points, 'tensorsquare', '20261122T030000Z.pinned.tar.gpg');
  fs.mkdirSync(path.dirname(point), { recursive: true });
  fs.writeFileSync(point, 'sealed');
  const r = deploy(s, ['restore', s.rel, s.settings, point], {}, 'k3y\n');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(json(s, 'vols.json')['sq-restored'].marker, s.commit, 'the restore marks the volume with its release');
  const key = fs.readFileSync(path.join(s.state, 'key-dir'), 'utf8').trim();
  assert.ok(key && key !== path.dirname(point) && !fs.existsSync(key));
  if (fs.existsSync('/dev/shm')) assert.ok(key.startsWith('/dev/shm/'));
  assert.equal(fs.readFileSync(path.join(s.state, 'key-seen'), 'utf8'), 'k3y\n');
  const m = deploy(s, ['vps', s.rel, s.settings, '--move']);
  assert.equal(m.status, 0, m.stderr);
  assert.equal(json(s, 'ctrs.json').tensorsquare.vol, 'sq-restored');
  assert.ok(!log(s).some((l) => /recovery:now/.test(l)), 'no pin asked of the failing release');
  assert.equal(json(s, 'vols.json')['sq-data'].marker, '9'.repeat(40), 'the failing volume is kept whole');
  assert.ok(!log(s).some((l) => /volume rm sq-data/.test(l)));
});

test('J13: restore onto a volume that exists is refused; a failed restore removes only its own volume; a listing that fails stops it', () => {
  const point = (s) => { const p = path.join(s.base, 'p.tar.gpg'); fs.writeFileSync(p, 'sealed'); return p; };
  let s = setup();
  putVol(s, 'sq-data', OLD);
  assert.notEqual(deploy(s, ['restore', s.rel, s.settings, point(s)], {}, 'k\n').status, 0);
  assert.ok(!log(s).some((l) => /volume create| restore$/.test(l)));
  s = setup();
  const f = deploy(s, ['restore', s.rel, s.settings, point(s)], { RESTORE_FAIL: '1' }, 'k\n');
  assert.notEqual(f.status, 0);
  assert.match(f.stderr, /the volume sq-data it made is removed/);
  assert.equal(Object.hasOwn(json(s, 'vols.json'), 'sq-data'), false);
  assert.equal(deploy(s, ['restore', s.rel, s.settings, point(s)], {}, 'k\n').status, 0, 'the same command again');
  s = setup();
  fs.writeFileSync(path.join(s.state, 'list-fail'), '1');
  assert.notEqual(deploy(s, ['restore', s.rel, s.settings, point(s)], {}, 'k\n').status, 0);
  assert.ok(!log(s).some((l) => /volume create/.test(l)));
  // A failed restore whose volume the engine can't describe: nothing removed (J13: no error text is read).
  s = setup();
  const g = deploy(s, ['restore', s.rel, s.settings, point(s)], { RESTORE_FAIL: '1', INSPECT_FAIL: '1' }, 'k\n');
  assert.notEqual(g.status, 0);
  assert.ok(!log(s).some((l) => /volume rm/.test(l)));
  s = setup();
  assert.notEqual(deploy(s, ['restore', s.rel, s.settings, point(s)], {}, '').status, 0, 'no key');
  assert.ok(!log(s).some((l) => /volume create/.test(l)));
});

test('J15: Fly by the app’s name and the export’s own fly.toml; Machines decide; one Machine, the same, after', () => {
  const setFly = (s, running, machines, apps = machines ? 'my-square\n' : '') => {
    fs.writeFileSync(path.join(s.state, 'fly-running'), `${running}\n`);
    fs.writeFileSync(path.join(s.state, 'machines'), machines);
    fs.writeFileSync(path.join(s.state, 'apps'), apps);
  };
  let s = setup();
  setFly(s, OLD, 'm1\n');
  const r = deploy(s, ['fly', s.rel, 'my-square']);
  assert.equal(r.status, 0, r.stderr);
  const lines = log(s);
  const pin = at(lines, /recovery:now --pin/);
  const get = at(lines, /^fly ssh sftp get -a my-square \/data\/recovery\//);
  const dep = at(lines, /^fly deploy /);
  assert.ok(pin >= 0 && pin < get && get < dep);
  assert.match(lines[dep], /--app my-square .*--ha=false$/);
  assert.equal(fs.readFileSync(path.join(s.state, 'fly-config'), 'utf8'), fs.readFileSync(path.join(s.repo, 'fly.toml'), 'utf8'), 'the commit’s own fly.toml, byte for byte');
  assert.ok(lines.some((l) => /^curl .*https:\/\/my-square\.fly\.dev\/healthz$/.test(l)));
  // (the hosted probe too: -q first, no redirect followed)
  assert.ok(lines.filter((l) => /^curl .*\/healthz$/.test(l)).every((l) => /^curl -q -fsS --max-redirs 0 --max-time 5 https:/.test(l)), lines.filter((l) => l.startsWith('curl')).join(' | '));
  assert.ok(fs.existsSync(path.join(s.points, 'my-square', path.basename(PIN))));
  // --first: no Machine, launched into the export (its config rewritten back), the region on the command line.
  s = setup();
  setFly(s, OLD, '');
  const f = deploy(s, ['fly', s.rel, 'my-square', '--first', '--region', 'ams']);
  assert.equal(f.status, 0, f.stderr);
  assert.ok(log(s).some((l) => /^fly launch --copy-config --no-deploy --ha=false --name my-square --region ams$/.test(l)));
  assert.ok(log(s).some((l) => /^fly deploy .* --app my-square --primary-region ams --ha=false$/.test(l)));
  assert.equal(fs.readFileSync(path.join(s.state, 'fly-config'), 'utf8'), fs.readFileSync(path.join(s.repo, 'fly.toml'), 'utf8'));
  // Refused before anything: the example's name, a name Fly wouldn't give, --first with a Machine, none without.
  for (const [app, machines, flags] of [['tensorsquare-example', 'm1\n', []], ['My_Square', 'm1\n', []], ['my-square', 'm1\n', ['--first']], ['my-square', '', []], ['my-square', 'm1\nm2\n', []]]) {
    s = setup();
    setFly(s, OLD, machines);
    assert.notEqual(deploy(s, ['fly', s.rel, app, ...flags]).status, 0, `${app} ${machines} ${flags}`);
    assert.ok(!log(s).some((l) => /^fly (deploy|launch)/.test(l)), `${app}: nothing deployed`);
  }
  // After the deploy: two Machines, or another Machine than before, is a failure.
  for (const after of ['m1\\nm2\\n', 'm9\\n']) {
    s = setup();
    setFly(s, OLD, 'm1\n');
    assert.notEqual(deploy(s, ['fly', s.rel, 'my-square'], { MACHINES_AFTER: after }).status, 0, after);
  }
  // The same release: no pin.
  s = setup();
  setFly(s, s.commit, 'm1\n');
  assert.equal(deploy(s, ['fly', s.rel, 'my-square']).status, 0);
  assert.ok(!log(s).some((l) => l.includes('recovery:now')));
});

// ---- Round j1-r5: rows the table's own rules already answer ----
test('QC-j1-r5-20 = o1: a first deploy whose start leaves a created container and no mark takes both back; the retry works', () => {
  for (const verb of ['vps', 'compose']) {
    const s = setup();
    fs.writeFileSync(path.join(s.state, 'port-taken'), '1');
    const r = deploy(s, [verb, s.rel, s.settings, '--first']);
    assert.notEqual(r.status, 0, verb);
    if (verb === 'vps') {
      assert.match(r.stderr, /the volume sq-data and the container tensorsquare it made are removed/, r.stderr);
      assert.equal(json(s, 'ctrs.json').tensorsquare, undefined, 'the created container is removed');
    }
    assert.equal(Object.hasOwn(json(s, 'vols.json'), 'sq-data'), false, `${verb}: the unmarked volume this run made is removed`);
    fs.rmSync(path.join(s.state, 'port-taken'));
    const again = deploy(s, [verb, s.rel, s.settings, '--first']);
    assert.equal(again.status, 0, `${verb}: the same command again: ${again.stderr}`);
  }
  // A failure after the Square marked its new volume: both kept, and the way on named (without --first).
  const t = setup();
  const r = deploy(t, ['vps', t.rel, t.settings, '--first'], { UNHEALTHY: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /finished its first start .* are kept\. See its log \(.* logs tensorsquare\); once the cause is put right, run the same command without --first/);
  assert.equal(json(t, 'vols.json')['sq-data'].marker, t.commit);
  assert.ok(!log(t).some((l) => /^engine (volume rm|rm -f)/.test(l)), 'a volume with a record is never taken back');
  assert.equal(deploy(t, ['vps', t.rel, t.settings]).status, 0, 'then without --first');
  // A volume a killed --first run left (labelled, unmarked): the refusal names the way out.
  const u = setup();
  putVol(u, 'sq-data', '', 'a1b2c3d4e5f6');
  const k = deploy(u, ['vps', u.rel, u.settings]);
  assert.notEqual(k.status, 0);
  assert.match(k.stderr, /a deploy made it \(its label\): a first deploy that stopped before its start finished\. Nothing changed\. Check it against docs\/container\.md \(Volumes a deploy refuses\)/);
  assert.doesNotMatch(k.stderr, /volume rm|\brm \S/, 'QC-j1-r8-1: no removal named');
});

test('QC-j1-r5-o2: the marker probe has three outcomes; an engine failure on a marked volume is "couldn’t read", never "no release"', () => {
  const s = setup();
  scenario(s, 'same', 'running');
  fs.writeFileSync(path.join(s.state, 'mark-fail'), '1');
  const r = deploy(s, ['vps', s.rel, s.settings]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /couldn't read the volume sq-data .*This says nothing about the volume's data/);
  assert.doesNotMatch(r.stderr, /says no release|Restore a recovery point/);
  assert.ok(!log(s).some((l) => MUTATING.test(l)), 'nothing changed');
  assert.equal(json(s, 'ctrs.json').tensorsquare.status, 'running');
});

test('QC-j1-r5-17: a volume removed while the run looks is made again empty by the engine’s -v: refused, nothing started', () => {
  const s = setup();
  scenario(s, 'same', 'stopped');
  const r = deploy(s, ['vps', s.rel, s.settings], { VANISH_AT_PROBE: '1' });
  assert.notEqual(r.status, 0);
  // QC-j1-r11-14, QC-j1-r12-11: nothing of this run's changed; the engine's own -v may have made it again, empty.
  assert.match(r.stderr, /the volume sq-data changed while this run looked \(its label or its creation time\): nothing of this run's changed; if the volume had gone, the engine's own -v has made it again, empty\. Check it/);
  assert.doesNotMatch(r.stderr, /it was removed/, 'never claimed as fact');
  assert.ok(!log(s).some((l) => MUTATING.test(l)), 'nothing stopped, removed or started');
  // QC-j1-r6-3: the volumes at the end: the engine's empty one (unlabelled, unmarked), as the message says; nothing else.
  assert.deepEqual(Object.keys(json(s, 'vols.json')), ['sq-data']);
  assert.equal(json(s, 'vols.json')['sq-data'].label, '');
  assert.equal(json(s, 'ctrs.json').tensorsquare.status, 'exited', 'the stopped Square left as it was');
});

test('QC-j1-r5-5 = o3, -19 = o4, -32: Compose’s port, its project name and a taken port are refused before anything stops', () => {
  // TS_PORT alone: the Square would listen there, and Compose publishes PORT (8080).
  let s = setup();
  scenario(s, 'same', 'running');
  fs.appendFileSync(s.settings, 'TS_PORT=9000\n');
  let r = deploy(s, ['compose', s.rel, s.settings]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Compose publishes PORT .*set PORT=9000/);
  assert.ok(!log(s).some((l) => MUTATING.test(l)));
  assert.equal(json(s, 'ctrs.json').tensorsquare.status, 'running');
  // PORT and TS_PORT agreeing: deployed; vps takes TS_PORT as before.
  s = setup();
  scenario(s, 'same', 'running');
  fs.appendFileSync(s.settings, 'PORT=9000\n');
  assert.equal(deploy(s, ['compose', s.rel, s.settings]).status, 0);
  // A dot in the project name (Docker's Compose refuses it after the stop): refused before any engine call.
  s = setup({ container: 'sq.two' });
  r = deploy(s, ['compose', s.rel, s.settings, '--first']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /takes no dot/);
  assert.deepEqual(log(s), []);
  s = setup({ container: 'sq.two' });
  assert.equal(deploy(s, ['vps', s.rel, s.settings, '--first']).status, 0, 'vps takes a dotted container name');
  // A port another program holds: refused before any pin or stop, for both verbs; the Square's own port passes.
  for (const verb of ['vps', 'compose']) {
    s = setup();
    scenario(s, 'same', 'stopped');
    fs.writeFileSync(path.join(s.state, 'listening'), '8080\n');
    r = deploy(s, [verb, s.rel, s.settings]);
    assert.notEqual(r.status, 0, verb);
    assert.match(r.stderr, /port 8080 is already in use/);
    assert.ok(!log(s).some((l) => MUTATING.test(l)), `${verb}: nothing changed`);
    s = setup();
    scenario(s, 'other', 'running');
    fs.writeFileSync(path.join(s.state, 'listening'), '8080\n');
    assert.equal(deploy(s, [verb, s.rel, s.settings]).status, 0, `${verb}: the port the running Square holds`);
    s = setup();
    scenario(s, 'same', 'running');
    fs.writeFileSync(path.join(s.state, 'ss-fail'), '1');
    fs.appendFileSync(s.settings, 'PORT=9100\n');
    assert.notEqual(deploy(s, [verb, s.rel, s.settings]).status, 0, `${verb}: a port that couldn't be checked`);
    assert.ok(!log(s).some((l) => MUTATING.test(l)));
  }
});

test('QC-j1-r5-35: Compose gets the commit’s own compose.yaml; a container started on another volume is stopped and refused', () => {
  let s = setup();
  fs.appendFileSync(path.join(s.repo, 'deploy/container/compose.yaml'), '# an edit after the preflight would be here\n');
  // The edit is in the working tree before the run: the preflight refuses a changed clone, as before.
  assert.notEqual(deploy(s, ['compose', s.rel, s.settings, '--first']).status, 0);
  s = setup();
  scenario(s, 'same', 'running');
  putVol(s, 'elsewhere-data', OLD);
  fs.writeFileSync(path.join(s.state, 'compose-on'), 'elsewhere-data'); // a file Compose read from the tree would say so
  const r = deploy(s, ['compose', s.rel, s.settings]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /started on elsewhere-data.*not on the volume sq-data this run saw.*it is stopped/);
  assert.equal(json(s, 'ctrs.json').tensorsquare.status, 'exited');
});

test('QC-j1-r5-12: a stop and a start by hand while the run checks (same id, same count) is seen by its start time', () => {
  const s = setup();
  const r = deploy(s, ['vps', s.rel, s.settings, '--first'], { HAND_RESTART_AFTER_HEALTH: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /restarted or was replaced/);
});

test('QC-j1-r5-2, -6, -7: the lock by engine and name across points folders; a link at the Square’s folder; a folder at the pin’s name', () => {
  // Another deploy of the same Square with another points folder meets the lock kept by the engine and the name.
  let s = setup();
  const r0 = deploy(s, ['vps', s.rel, s.settings, '--first', '--points', path.join(s.base, 'p1')]);
  assert.equal(r0.status, 0, r0.stderr);
  assert.deepEqual(fs.readdirSync(path.join(s.base, 'locks')), [], 'the lock goes with the run');
  s = setup();
  const r1 = spawnSync('sh', ['-c', `printf '%s' "$(readlink -f "$ENGINE")" | sha256sum | cut -c1-16`], { encoding: 'utf8', env: { ...s.env } });
  const key = r1.stdout.trim();
  const live = path.join(s.base, 'locks', `${key}.ctr.tensorsquare.lock`);
  fs.mkdirSync(live, { recursive: true });
  fs.writeFileSync(path.join(live, 'pid'), `${process.pid}\n`);
  const r = deploy(s, ['vps', s.rel, s.settings, '--first', '--points', path.join(s.base, 'p3')]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /another deploy of this Square is running/);
  assert.ok(!log(s).some((l) => MUTATING.test(l)));
  // <points>/<name> a link (into the clone or anywhere): refused before anything is made.
  s = setup();
  fs.mkdirSync(s.points, { recursive: true });
  fs.symlinkSync(s.repo, path.join(s.points, 'tensorsquare'));
  assert.notEqual(deploy(s, ['vps', s.rel, s.settings, '--first']).status, 0);
  assert.deepEqual(log(s), []);
  // A folder under the pin's own name: refused before the copy and before any stop.
  s = setup();
  scenario(s, 'other', 'running');
  fs.mkdirSync(path.join(s.points, 'tensorsquare', path.basename(PIN)), { recursive: true });
  const f = deploy(s, ['vps', s.rel, s.settings]);
  assert.notEqual(f.status, 0);
  assert.match(f.stderr, /isn't a plain file/);
  assert.ok(!log(s).some((l) => /^engine stop /.test(l)));
});

test('QC-j1-r5-13 = o7: the restore names --move only when a container of the name is on another volume', () => {
  const point = (s) => { const p = path.join(s.base, 'p.tar.gpg'); fs.writeFileSync(p, 'sealed'); return p; };
  let s = setup();
  let r = deploy(s, ['restore', s.rel, s.settings, point(s)], {}, 'k\n');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /without --move \(no container named tensorsquare is here\)/);
  s = setup({ volume: 'sq-back' });
  putVol(s, 'sq-data', OLD);
  putCtr(s, 'tensorsquare', { status: 'exited', vol: 'sq-data', commit: OLD });
  r = deploy(s, ['restore', s.rel, s.settings, point(s)], {}, 'k\n');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /and --move \(the container tensorsquare is on sq-data, which is kept\)/);
});

test('QC-j1-r5-37: Podman’s own connection settings reach Compose with the engine’s', () => {
  const s = setup();
  const r = deploy(s, ['compose', s.rel, s.settings, '--first'], { DOCKER_HOST: 'unix:///var/run/docker.sock', SECRET_THING: 'x' });
  assert.equal(r.status, 0, r.stderr);
  const env = fs.readFileSync(path.join(s.state, 'compose-env'), 'utf8');
  assert.match(env, /^DOCKER_HOST=unix:\/\/\/var\/run\/docker\.sock$/m);
  assert.doesNotMatch(env, /SECRET_THING/);
});

test('QC-j1-r5-9, -o6, -10 = o5, -39, -15 = o10: Fly’s table from a listing of your apps; the Machine after; its region kept; Git Bash', () => {
  const setFly = (s, running, machines, apps) => {
    fs.writeFileSync(path.join(s.state, 'fly-running'), `${running}\n`);
    fs.writeFileSync(path.join(s.state, 'machines'), machines);
    fs.writeFileSync(path.join(s.state, 'apps'), apps);
  };
  // 9: an app that doesn't exist yet (its Machine list fails): --first launches it; without --first, refused.
  let s = setup();
  setFly(s, OLD, '', '');
  let r = deploy(s, ['fly', s.rel, 'my-square', '--first']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(log(s).some((l) => /^fly launch /.test(l)));
  assert.ok(!log(s).some((l) => /^fly machines list/.test(l) && log(s).indexOf(l) < at(log(s), /^fly launch /)), 'no Machine list of an app that isn’t there');
  s = setup();
  setFly(s, OLD, '', '');
  r = deploy(s, ['fly', s.rel, 'my-square']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /no app named my-square .*takes --first/);
  // A listing that fails is never "absent".
  s = setup();
  setFly(s, OLD, '', '');
  fs.writeFileSync(path.join(s.state, 'apps-fail'), '1');
  assert.notEqual(deploy(s, ['fly', s.rel, 'my-square', '--first']).status, 0);
  assert.ok(!log(s).some((l) => /^fly (launch|deploy)/.test(l)));
  // o6: the app is there with no Machine (a first deploy that stopped after the launch): --first deploys, no launch.
  s = setup();
  setFly(s, OLD, '', 'my-square\n');
  r = deploy(s, ['fly', s.rel, 'my-square', '--first', '--region', 'ams']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!log(s).some((l) => /^fly launch /.test(l)), 'never launched again');
  assert.match(r.stderr, /plan: first deploy onto the app my-square, which has no Machine yet/);
  s = setup();
  setFly(s, OLD, '', 'my-square\n');
  r = deploy(s, ['fly', s.rel, 'my-square']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /run the same command with --first/);
  // ... and holding a volume: refused, named.
  s = setup();
  setFly(s, OLD, '', 'my-square\n');
  fs.writeFileSync(path.join(s.state, 'fly-volumes'), 'ID STATE NAME\nvol_abc123 created tensorsquare_data\n');
  r = deploy(s, ['fly', s.rel, 'my-square', '--first']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /holds volumes \(vol_abc123 \)/);
  assert.ok(!log(s).some((l) => /^fly (launch|deploy)/.test(l)));
  // QC-j1-r9-2 = o3: without --first too: an app with no Machine and a volume is never sent to --first.
  s = setup();
  setFly(s, OLD, '', 'my-square\n');
  fs.writeFileSync(path.join(s.state, 'fly-volumes'), 'ID STATE NAME\nvol_abc123 created tensorsquare_data\n');
  r = deploy(s, ['fly', s.rel, 'my-square']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /holds volumes \(vol_abc123 \): a Square's data may be on them\. Nothing changed: see docs\/hosting\.md \(A Fly app with volumes and no Machine\)/);
  assert.doesNotMatch(r.stderr, /--first/, 'no --first for an app that may hold a Square');
  assert.ok(!log(s).some((l) => /^fly (launch|deploy)/.test(l)));
  // ... and with no volume: --first named.
  s = setup();
  setFly(s, OLD, '', 'my-square\n');
  r = deploy(s, ['fly', s.rel, 'my-square']);
  assert.match(r.stderr, /has no Machine and no volume: if a first deploy of yours stopped after making the app, run the same command with --first/);
  // 10 = o5: a restart after the health answer (the Machine boots again): a failure.
  s = setup();
  setFly(s, s.commit, 'm1\n', 'my-square\n');
  r = deploy(s, ['fly', s.rel, 'my-square'], { FLY_RESTART_AFTER_HEALTH: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /restarted after the deploy/);
  // QC-j1-r19-18: a boot id printed whole by a read that then fails (ssh exit 255) is no boot id: refused.
  s = setup();
  setFly(s, s.commit, 'm1\n', 'my-square\n');
  r = deploy(s, ['fly', s.rel, 'my-square'], { BOOT_EXIT_255: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /couldn't read the Machine's boot id after the deploy/);
  // 39: a redeploy without --region keeps the running Machine's region.
  s = setup();
  setFly(s, s.commit, 'm1\n', 'my-square\n');
  fs.writeFileSync(path.join(s.state, 'fly-region'), 'fra\n');
  r = deploy(s, ['fly', s.rel, 'my-square']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(log(s).some((l) => /^fly deploy .* --app my-square --primary-region fra --ha=false$/.test(l)));
  // 15 = o10: under Git Bash the Square's own path stays as it is (the stand-in rewrites any other leading /).
  s = setup();
  setFly(s, OLD, 'm1\n', 'my-square\n');
  fs.writeFileSync(path.join(s.state, 'msys'), '1');
  r = deploy(s, ['fly', s.rel, 'my-square']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(s.points, 'my-square', path.basename(PIN))));
  const bare = spawnSync(path.join(s.base, 'bin', 'fly'), ['ssh', 'sftp', 'get', '-a', 'my-square', PIN, path.join(s.base, 'x')], { encoding: 'utf8', env: { ...s.env, MSYS2_ARG_CONV_EXCL: '' } });
  assert.notEqual(bare.status, 0, 'the stand-in rewrites the path without the exclusion, as Git Bash does');
});

// ---- Round j1-r6 ----
test('QC-j1-r6-1 = o5, -2: a volume’s label never stands for "nothing on it"; data without a mark is named, never removed; a link is refused', () => {
  // A labelled volume that holds a record (or a restore's folder, or a database) and no mark: no removal named.
  let s = setup();
  putVol(s, 'sq-data', '', 'a1b2c3d4e5f6');
  const v = json(s, 'vols.json'); v['sq-data'].data = true; fs.writeFileSync(path.join(s.state, 'vols.json'), JSON.stringify(v));
  let r = deploy(s, ['vps', s.rel, s.settings]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /holds a Square's data .* a restore stopped part way, or its mark was lost\. Nothing changed/);
  assert.doesNotMatch(r.stderr, /volume rm|remove it/i);
  assert.ok(!log(s).some((l) => MUTATING.test(l)));
  // A mark that is a link (or any other kind of file): refused.
  s = setup();
  scenario(s, 'same', 'running');
  const w = json(s, 'vols.json'); w['sq-data'].link = true; fs.writeFileSync(path.join(s.state, 'vols.json'), JSON.stringify(w));
  r = deploy(s, ['vps', s.rel, s.settings]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /isn't a plain file/);
  assert.ok(!log(s).some((l) => MUTATING.test(l)));
});

test('QC-j1-r6-1: a restore stopped part way takes back its own volume (the point untouched); the same command then works', () => {
  const s = setup();
  const point = path.join(s.base, 'p.tar.gpg');
  fs.writeFileSync(point, 'sealed');
  const r = deploy(s, ['restore', s.rel, s.settings, point], { RESTORE_KILLED: '1' }, 'k\n');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /the restore stopped before it finished; the volume sq-data it made is removed \(the point is untouched\)/);
  assert.equal(Object.hasOwn(json(s, 'vols.json'), 'sq-data'), false);
  assert.equal(fs.readFileSync(point, 'utf8'), 'sealed');
  assert.equal(deploy(s, ['restore', s.rel, s.settings, point], {}, 'k\n').status, 0, 'the same command again');
});

test('QC-j1-r6-3, -13: the restore checks its volume is the one it made; its last line compares the container’s volume with its own', () => {
  const point = (s) => { const p = path.join(s.base, 'p.tar.gpg'); fs.writeFileSync(p, 'sealed'); return p; };
  let s = setup();
  let r = deploy(s, ['restore', s.rel, s.settings, point(s)], { RESTORE_SWAP: '1' }, 'k\n');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /isn't the one this run made and restored onto/);
  assert.ok(!log(s).some((l) => /^engine volume rm/.test(l)), 'another’s volume never removed');
  s = setup();
  r = deploy(s, ['restore', s.rel, s.settings, point(s)], { PLANT_CTR: '1' }, 'k\n');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /without --move \(the container tensorsquare is on sq-data\)/);
});

test('QC-j1-r6-5, -6: under Compose, another container in the project, or a settings file Compose can’t read, is refused before any pin or stop', () => {
  let s = setup();
  scenario(s, 'other', 'running');
  putCtr(s, 'hand-made', { status: 'running', vol: 'elsewhere', commit: OLD, project: 'tensorsquare' });
  let r = deploy(s, ['compose', s.rel, s.settings]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /the Compose project tensorsquare holds other containers \(hand-made \)/);
  assert.ok(!log(s).some((l) => MUTATING.test(l) || /recovery:now/.test(l)));
  s = setup();
  scenario(s, 'other', 'running');
  fs.writeFileSync(path.join(s.state, 'compose-config-fail'), '1');
  r = deploy(s, ['compose', s.rel, s.settings]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Compose couldn't read the settings file/);
  assert.ok(!log(s).some((l) => MUTATING.test(l) || /recovery:now/.test(l)), 'no pin, nothing stopped');
  const cfg = at(log(s), / config$/);
  assert.ok(cfg > at(log(s), / settings$/), 'after the image’s own settings check');
});

test('QC-j1-r6-9, -28: the old mapping’s address and port both; the container checked is the one run -d made', () => {
  let s = setup();
  scenario(s, 'same', 'running');
  const c = json(s, 'ctrs.json'); c.tensorsquare.addr = '0.0.0.0'; fs.writeFileSync(path.join(s.state, 'ctrs.json'), JSON.stringify(c));
  fs.writeFileSync(path.join(s.state, 'listening'), '8080\n');
  let r = deploy(s, ['vps', s.rel, s.settings]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /port 8080 is already in use/);
  assert.ok(!log(s).some((l) => MUTATING.test(l)));
  s = setup();
  r = deploy(s, ['vps', s.rel, s.settings, '--first'], { RUN_ID_LIES: '1' });
  assert.notEqual(r.status, 0);
  // (J-r22 item 7: the id the engine answered is asked before anything starts; one it can't find refuses there)
  assert.match(r.stderr, /couldn't ask the engine about the container it said it made \(cid-other\): nothing started/);
  assert.ok(!log(s).some((l) => /^engine (start|run -d) /.test(l)), 'nothing started');
});

test('QC-j1-r6-11: the folders made for the first copy are flushed with their parents', () => {
  const s = setup();
  scenario(s, 'other', 'running');
  const r = deploy(s, ['vps', s.rel, s.settings]);
  assert.equal(r.status, 0, r.stderr);
  const real = fs.realpathSync(s.base);
  assert.ok(log(s).some((l) => l === `sync ${real}/points`) && log(s).some((l) => l === `sync ${real}`), `the points folder and its parent, each on its own (QC-j1-r7-11): ${log(s).filter((l) => l.startsWith('sync')).join(' | ')}`);
  assert.ok(log(s).some((l) => l === `sync ${real}/points/tensorsquare`));
});

test('QC-j1-r6-o8: an app with no Machine holding volumes: the refusal says when they may go', () => {
  const s = setup();
  fs.writeFileSync(path.join(s.state, 'fly-running'), `${OLD}\n`);
  fs.writeFileSync(path.join(s.state, 'machines'), '');
  fs.writeFileSync(path.join(s.state, 'apps'), 'my-square\n');
  fs.writeFileSync(path.join(s.state, 'fly-volumes'), 'vol_abc123 created tensorsquare_data\n');
  const r = deploy(s, ['fly', s.rel, 'my-square', '--first']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /a Square's data may be on them\. Nothing changed: see docs\/hosting\.md \(A Fly app with volumes and no Machine\)/);
  assert.doesNotMatch(r.stderr, /fly volumes destroy/, 'QC-j1-r8-1: no removal named');
});

// ---- Round j1-r6, the owner's answers ----
test('QC-j1-r6-o2: an upgrade only from an older release; a later one, or one the clone doesn’t know, is refused before any pin or stop', () => {
  // A later commit: made in the clone's history (not checked out), the release its parent.
  const later = (s) => {
    const tree = git(s.repo, 'rev-parse', 'HEAD^{tree}');
    return git(s.repo, 'commit-tree', tree, '-p', 'HEAD', '-m', 'a later release');
  };
  for (const verb of ['vps', 'compose']) {
    for (const [what, mark] of [['later', null], ['unknown', '9'.repeat(40)]]) {
      const s = setup();
      const m = mark ?? later(s);
      putVol(s, 'sq-data', m);
      putCtr(s, 'tensorsquare', { status: 'running', vol: 'sq-data', commit: m });
      const r = deploy(s, [verb, s.rel, s.settings]);
      assert.notEqual(r.status, 0, `${verb} ${what}`);
      assert.match(r.stderr, what === 'later' ? /is not older than this one .*a deploy never goes back on a volume.*restore the pin's copy .* with the release that made it/ : /which this clone doesn't know/);
      assert.ok(!log(s).some((l) => MUTATING.test(l) || /recovery:now/.test(l)), `${verb} ${what}: no pin, nothing stopped`);
      assert.equal(json(s, 'ctrs.json').tensorsquare.status, 'running');
    }
  }
  // An older release: an upgrade, as before.
  const o = setup();
  scenario(o, 'other', 'running');
  assert.equal(deploy(o, ['vps', o.rel, o.settings]).status, 0);
  // Fly: the running Square's commit, the same rule.
  const f = setup();
  fs.writeFileSync(path.join(f.state, 'fly-running'), `${later(f)}\n`);
  fs.writeFileSync(path.join(f.state, 'machines'), 'm1\n');
  fs.writeFileSync(path.join(f.state, 'apps'), 'my-square\n');
  const r = deploy(f, ['fly', f.rel, 'my-square']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /the app my-square last ran the release .* not older than this one/);
  assert.ok(!log(f).some((l) => /recovery:now|^fly deploy/.test(l)));
});

test('the owner’s cut (round j1-r6): --first never with --move, and only where no container of the name exists: refused, nothing changed', () => {
  for (const [flags, plant] of [[['--first', '--move'], (s) => putCtr(s, 'tensorsquare', { status: 'running', vol: 'old-data', commit: OLD })], [['--first'], (s) => putCtr(s, 'tensorsquare', { status: 'exited', vol: 'old-data', commit: OLD })], [['--first', '--move'], () => {}]]) {
    const s = setup();
    putVol(s, 'old-data', OLD);
    plant(s);
    const before = JSON.stringify([json(s, 'vols.json'), json(s, 'ctrs.json')]);
    const r = deploy(s, ['vps', s.rel, s.settings, ...flags]);
    assert.notEqual(r.status, 0, flags.join(' '));
    assert.match(r.stderr, /a first deploy starts a new Square only where no container (?:named tensorsquare|of that name) exists/);
    assert.match(r.stderr, /Nothing changed/);
    assert.ok(!log(s).some((l) => MUTATING.test(l)), 'nothing changed');
    assert.equal(JSON.stringify([json(s, 'vols.json'), json(s, 'ctrs.json')]), before);
  }
});

test('QC-j1-r6-4 = o7, -32 = o1: a first start stopped before its record is taken back (volume and container); the retry works; no force-remove is printed', () => {
  for (const verb of ['vps', 'compose']) {
    const s = setup();
    fs.writeFileSync(path.join(s.state, 'first-start-part'), '1'); // Compose runs under env -i: a state file
    const r = deploy(s, [verb, s.rel, s.settings, '--first'], { UNHEALTHY: '1' });
    assert.notEqual(r.status, 0, verb);
    assert.match(r.stderr, /before the Square finished its first start: the volume sq-data and the container tensorsquare it made are removed/);
    assert.doesNotMatch(r.stderr, /rm -f/);
    assert.equal(Object.hasOwn(json(s, 'vols.json'), 'sq-data'), false);
    assert.equal(json(s, 'ctrs.json').tensorsquare, undefined);
    fs.rmSync(path.join(s.state, 'first-start-part'));
    const again = deploy(s, [verb, s.rel, s.settings, '--first']);
    assert.equal(again.status, 0, `${verb}: the same command again: ${again.stderr}`);
  }
  // The take-back's look fails: both kept, nothing forced.
  const t = setup();
  const k = deploy(t, ['vps', t.rel, t.settings, '--first'], { UNHEALTHY: '1', FIRST_START_PART: '1', REC_FAIL: '1' });
  assert.notEqual(k.status, 0);
  assert.match(k.stderr, /are kept: they couldn't be checked as this run's/);
  assert.doesNotMatch(k.stderr, /rm -f/);
  assert.ok(Object.hasOwn(json(t, 'vols.json'), 'sq-data'));
});

test('QC-j1-r7-2 = o1, -3, -4: the engine is asked; options outside the allow-list refused; the refusal names the variable, never its value', () => {
  // Podman says it reaches another machine (its remote setting, no variable set): refused, only the question asked.
  let s = setup();
  let r = deploy(s, ['vps', s.rel, s.settings, '--first'], { ENGINE_REMOTE: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Podman is set to reach an engine on another machine/);
  assert.deepEqual(log(s).filter((l) => l.startsWith('engine ')), ['engine info --format {{.Host.ServiceIsRemote}}']);
  // ENGINE with an option outside the allow-list: refused before any engine call.
  s = setup();
  r = deploy(s, ['vps', s.rel, s.settings, '--first'], { ENGINE: `${s.env.ENGINE} --remote` });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /ENGINE carries an option this script doesn't take \(--remote\)/);
  assert.deepEqual(log(s), []);
  // The allow-listed options pass.
  s = setup();
  assert.equal(deploy(s, ['vps', s.rel, s.settings, '--first'], { ENGINE: `${s.env.ENGINE} --cgroup-manager=cgroupfs --events-backend=file` }).status, 0);
  // A value is never printed (a URL can carry a password).
  s = setup();
  r = deploy(s, ['vps', s.rel, s.settings, '--first'], { CONTAINER_HOST: 'ssh://core:s3cret@10.0.0.5/run/podman.sock' });
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.stderr, /s3cret|10\.0\.0\.5/);
  // Docker: the current context's endpoint, asked of Docker itself (a context kept in its own configuration).
  for (const [ep, ok] of [['tcp://10.0.0.5:2376', false], ['unix:///var/run/docker.sock', true]]) {
    s = setup();
    const docker = path.join(s.base, 'bin', 'docker');
    fs.writeFileSync(docker, `#!/bin/sh\nif [ "$1" = context ]; then echo "${ep}"; exit 0; fi\nexec "${s.env.ENGINE}" "$@"\n`, { mode: 0o755 });
    r = deploy(s, ['vps', s.rel, s.settings, '--first'], { ENGINE: docker });
    if (ok) assert.equal(r.status, 0, r.stderr);
    else {
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /Docker's current context reaches a daemon that isn't on this machine/);
      assert.deepEqual(log(s), [], 'nothing else asked');
    }
  }
});

test('minor 8 (round j1-r6): deploy.sh runs on the engine’s own machine; an engine reached elsewhere is refused before anything is read', () => {
  for (const env of [{ CONTAINER_HOST: 'tcp://10.0.0.5:8888' }, { CONTAINER_HOST: 'ssh://core@10.0.0.5/run/podman.sock' }, { DOCKER_HOST: 'tcp://10.0.0.5:2375' }, { CONTAINER_CONNECTION: 'remote-box' }, { DOCKER_CONTEXT: 'remote-box' }]) {
    for (const args of [(s) => ['vps', s.rel, s.settings, '--first'], (s) => ['compose', s.rel, s.settings, '--first'], (s) => { const p = path.join(s.base, 'p.tar.gpg'); fs.writeFileSync(p, 'x'); return ['restore', s.rel, s.settings, p]; }]) {
      const s = setup();
      const a = args(s);
      const r = deploy(s, a, env, 'k\n');
      assert.notEqual(r.status, 0, `${a[0]} ${JSON.stringify(env)}`);
      assert.match(r.stderr, /deploy\.sh runs on the engine's own machine/);
      assert.deepEqual(log(s), [], 'no engine call');
    }
  }
  for (const env of [{ DOCKER_HOST: 'unix:///var/run/docker.sock' }, { DOCKER_CONTEXT: 'default' }]) {
    const s = setup();
    assert.equal(deploy(s, ['vps', s.rel, s.settings, '--first'], env).status, 0, JSON.stringify(env));
  }
});

// ---- Round j1-r7 ----
test('QC-j1-r7-5: "empty" is the image’s own answer (the supervisor’s holdsData): a labelled volume holding points or history only is data, never named for removal', () => {
  // The model's volume-state answers as volumeProbe does (supervisor.test.mjs holds the definition itself): a volume
  // with recovery points or history.db and no mark, record or database is data (5).
  const s = setup();
  putVol(s, 'sq-data', '', 'a1b2c3d4e5f6');
  const v = json(s, 'vols.json'); v['sq-data'].data = true; fs.writeFileSync(path.join(s.state, 'vols.json'), JSON.stringify(v));
  const r = deploy(s, ['vps', s.rel, s.settings]);
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.stderr, /volume rm|remove it/i);
  assert.ok(!log(s).some((l) => MUTATING.test(l)));
  assert.ok(log(s).some((l) => /^engine run --rm -v sq-data:\/data:ro \S+ volume-state$/.test(l)), 'the image is asked, read only');
  assert.ok(!log(s).some((l) => /--entrypoint sh/.test(l)), 'no list of paths of the script’s own');
});

test('QC-j1-r7-6 = o6: the restore’s take-back reads its label first; "finished" only for this release’s mark; a failed look keeps the volume', () => {
  const point = (s) => { const p = path.join(s.base, 'p.tar.gpg'); fs.writeFileSync(p, 'sealed'); return p; };
  // Another's volume of the name, marked: never called finished, never removed.
  let s = setup();
  let r = deploy(s, ['restore', s.rel, s.settings, point(s)], { RESTORE_SWAP_MARKED: '1' }, 'k\n');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /isn't this run's \(its label\), so it is left as it is/);
  assert.doesNotMatch(r.stderr, /the restore finished/);
  assert.ok(!log(s).some((l) => /^engine volume rm/.test(l)));
  // This run's restore finished, then stopped, and the look fails: kept.
  s = setup();
  r = deploy(s, ['restore', s.rel, s.settings, point(s)], { RESTORE_KILLED_AFTER: '1', MARK_FAIL: '1' }, 'k\n');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /couldn't be read: it is kept/);
  assert.ok(Object.hasOwn(json(s, 'vols.json'), 'sq-data'));
  // This run's restore finished, then stopped, the look works: finished.
  s = setup();
  r = deploy(s, ['restore', s.rel, s.settings, point(s)], { RESTORE_KILLED_AFTER: '1' }, 'k\n');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, new RegExp(`the restore finished \\(the volume sq-data says release ${s.commit}\\)`));
  assert.ok(Object.hasOwn(json(s, 'vols.json'), 'sq-data'));
});

test('QC-j1-r7-7: the first deploy’s take-back stops its own container before it looks for the record', () => {
  const s = setup();
  fs.writeFileSync(path.join(s.state, 'first-start-part'), '1');
  const r = deploy(s, ['vps', s.rel, s.settings, '--first'], { UNHEALTHY: '1', SLOW_FIRST_START: '1' });
  assert.notEqual(r.status, 0);
  const lines = log(s);
  const stop = at(lines, /^engine stop -t 30 cid\d+$/);
  const look = at(lines, /volume-state record$/);
  assert.ok(stop >= 0 && stop < look, 'stopped, then looked');
  assert.match(r.stderr, /the volume sq-data and the container tensorsquare it made are removed/);
});

test('QC-j1-r7-15 = o3, -34 = o7: the way back said per verb (Fly: no --move, its own copies); starting over stops, then removes', () => {
  const later = (s) => git(s.repo, 'commit-tree', git(s.repo, 'rev-parse', 'HEAD^{tree}'), '-p', 'HEAD', '-m', 'a later release');
  let s = setup();
  const m = later(s);
  putVol(s, 'sq-data', m);
  putCtr(s, 'tensorsquare', { status: 'running', vol: 'sq-data', commit: m });
  let r = deploy(s, ['vps', s.rel, s.settings]);
  assert.match(r.stderr, /then deploy that release with --move \(docs\/container\.md, Rolling back an upgrade, step 4; the copies of this Square: \S+\/points\/tensorsquare\/; the new volume: a new TS_VOLUME\)/);
  s = setup();
  fs.writeFileSync(path.join(s.state, 'fly-running'), `${later(s)}\n`);
  fs.writeFileSync(path.join(s.state, 'machines'), 'm1\n');
  fs.writeFileSync(path.join(s.state, 'apps'), 'my-square\n');
  r = deploy(s, ['fly', s.rel, 'my-square']);
  assert.match(r.stderr, /To go back on Fly \(no rollback in place there\): restore the pin's copy \(\S+\/points\/my-square\/\) with the release that made it onto a fresh Square on a machine of your own/);
  assert.doesNotMatch(r.stderr, /--move/);
  s = setup();
  putVol(s, 'old-data', OLD);
  putCtr(s, 'tensorsquare', { status: 'running', vol: 'old-data', commit: OLD });
  r = deploy(s, ['vps', s.rel, s.settings, '--first']);
  assert.match(r.stderr, /a container named tensorsquare is here \(on old-data\): .* Nothing changed: see docs\/container\.md \(Starting over\), or name another TS_CONTAINER/);
  assert.doesNotMatch(r.stderr, /stop -t 30|\brm tensorsquare/, 'QC-j1-r8-1: no removal named');
});

test('QC-j1-r7-8 = o8, -9, -13, -14: a marked volume with no record a deploy made; a listener elsewhere; Compose’s own id; a failed inspect after a restore', () => {
  // A deploy-labelled volume that says this release and holds no record: refused, naming the way on, nothing changed.
  let s = setup();
  putVol(s, 'sq-data', '', 'a1b2c3d4e5f6');
  let v = json(s, 'vols.json'); v['sq-data'].marker = s.commit; v['sq-data'].data = true; v['sq-data'].record = false; fs.writeFileSync(path.join(s.state, 'vols.json'), JSON.stringify(v));
  putCtr(s, 'tensorsquare', { status: 'exited', vol: 'sq-data', commit: s.commit });
  let r = deploy(s, ['vps', s.rel, s.settings]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /holds no record, and a deploy made it \(its label\): a first start that stopped before it finished, or a volume whose record was lost \(the container tensorsquare is on it\)\. Nothing changed\. Check it against docs\/container\.md/);
  assert.doesNotMatch(r.stderr, /volume rm|stop -t 30|\brm tensorsquare/, 'QC-j1-r8-1: no removal named');
  assert.ok(!log(s).some((l) => MUTATING.test(l)));
  // The same with a record: deployed as before.
  s = setup();
  putVol(s, 'sq-data', '', 'a1b2c3d4e5f6');
  v = json(s, 'vols.json'); v['sq-data'].marker = s.commit; v['sq-data'].data = true; v['sq-data'].record = true; fs.writeFileSync(path.join(s.state, 'vols.json'), JSON.stringify(v));
  assert.equal(deploy(s, ['vps', s.rel, s.settings]).status, 0);
  // A listener on another address only: the loopback publish is free.
  s = setup();
  fs.writeFileSync(path.join(s.state, 'listening-other'), '8080\n');
  assert.equal(deploy(s, ['vps', s.rel, s.settings, '--first']).status, 0);
  // Compose: its own answer names another container: refused.
  s = setup();
  fs.writeFileSync(path.join(s.state, 'compose-ps-lies'), '1');
  r = deploy(s, ['compose', s.rel, s.settings, '--first']);
  assert.notEqual(r.status, 0);
  // QC-j1-r12-9: refused at Compose's own answer now (its token), before the start check would. QC-j1-r13-17: the
  // container it names can't be inspected here, and that is said as such.
  assert.match(r.stderr, /isn't the one this run started|isn't this run's \(its tensorsquare\.run label\)|couldn't read the label of the container Compose names \(cid-other\): nothing else changed/);
  assert.ok(!log(s).some((l) => /^engine (stop|rm)\b/.test(l)), 'r7-13: never stopped or removed');
  // After a restore, a container of the name that can't be asked: the conditional line.
  s = setup();
  fs.writeFileSync(path.join(s.state, 'ctr-inspect-fail'), '1');
  const p = path.join(s.base, 'p.tar.gpg'); fs.writeFileSync(p, 'sealed');
  r = deploy(s, ['restore', s.rel, s.settings, p], { PLANT_CTR: '1' }, 'k\n');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /add --move if the container tensorsquare is on another volume \(it couldn't be asked\)/);
});

test('QC-j1-r8-1, -o7: a marked, deploy-made volume with no record names no removal (a recovery point, an owner, or the container elsewhere)', () => {
  // A recovery point on it (or an owner: to the image both are data with no record): refused, nothing named, nothing changed.
  let s = setup();
  putVol(s, 'sq-data', '', 'a1b2c3d4e5f6');
  let v = json(s, 'vols.json'); v['sq-data'].marker = s.commit; v['sq-data'].data = true; v['sq-data'].record = false; fs.writeFileSync(path.join(s.state, 'vols.json'), JSON.stringify(v));
  let r = deploy(s, ['vps', s.rel, s.settings]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /or a volume whose record was lost\. Nothing changed/);
  assert.doesNotMatch(r.stderr, /volume rm|\brm \S|stop -t/);
  assert.doesNotMatch(r.stderr, /the container tensorsquare is on it/, 'no container on it: none named');
  assert.ok(!log(s).some((l) => MUTATING.test(l)));
  // The container of that name on another volume, with --move: it isn't named either.
  s = setup();
  putVol(s, 'sq-data', '', 'a1b2c3d4e5f6');
  v = json(s, 'vols.json'); v['sq-data'].marker = s.commit; v['sq-data'].data = true; v['sq-data'].record = false; fs.writeFileSync(path.join(s.state, 'vols.json'), JSON.stringify(v));
  putVol(s, 'other-data', s.commit);
  putCtr(s, 'tensorsquare', { status: 'running', vol: 'other-data', commit: s.commit });
  r = deploy(s, ['vps', s.rel, s.settings, '--move']);
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.stderr, /the container tensorsquare is on it|stop -t|\brm tensorsquare/);
  assert.equal(json(s, 'ctrs.json').tensorsquare.status, 'running', 'the Square elsewhere left running');
});

test('QC-j1-r8-4: the container acted on is the one the run saw, by its id; another put under the name meanwhile is refused', () => {
  // Swapped between the look and the pin (during the settings check): refused, no pin, no stop; the other one left running.
  let s = setup();
  scenario(s, 'other', 'running');
  fs.writeFileSync(path.join(s.state, 'swap-at-settings'), '1');
  let r = deploy(s, ['vps', s.rel, s.settings]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /the container tensorsquare isn't the one this run looked at \(it was running on sq-data; that container is now gone\): nothing changed/);
  let lines = log(s);
  assert.ok(lines.includes('swapped'), 'the swap happened');
  assert.equal(at(lines, /recovery:now --pin/), -1, 'no pin');
  assert.ok(!lines.some((l) => MUTATING.test(l)), 'nothing stopped, removed or started');
  assert.equal(json(s, 'ctrs.json').tensorsquare.status, 'running', 'the one put there left running');
  // Swapped after the pin, before the stop: refused, the pin kept, no stop.
  s = setup();
  scenario(s, 'other', 'running');
  fs.writeFileSync(path.join(s.state, 'swap-at-sum'), '1');
  r = deploy(s, ['vps', s.rel, s.settings]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /isn't the one this run looked at .*: the pinned point and its copy are kept; nothing replaced/);
  lines = log(s);
  assert.ok(at(lines, /recovery:now --pin/) >= 0, 'pinned first');
  assert.ok(!lines.some((l) => MUTATING.test(l)), 'nothing stopped, removed or started');
  assert.ok(fs.existsSync(path.join(s.points, 'tensorsquare', path.basename(PIN))), 'the copy kept');
  // Every container call after the look is by the id it saw; the pin is taken from that id.
  s = setup();
  scenario(s, 'other', 'running');
  assert.equal(deploy(s, ['vps', s.rel, s.settings]).status, 0);
  lines = log(s);
  assert.ok(lines.includes('engine exec cid0-tensorsquare tensorsquare recovery:now --pin'), lines.join('\n'));
  assert.ok(lines.includes('engine stop -t 30 cid0-tensorsquare') && lines.includes('engine rm cid0-tensorsquare'));
  assert.ok(!lines.some((l) => /^engine (stop|rm|exec|port) tensorsquare\b/.test(l)), 'nothing by the name');
});

test('QC-j1-r8-2, -3: the take-back reads the label before any container call; another\u2019s label: no stop, nothing removed', () => {
  const s = setup();
  fs.writeFileSync(path.join(s.state, 'first-start-part'), '1');
  const r = deploy(s, ['vps', s.rel, s.settings, '--first'], { UNHEALTHY: '1', RELABEL_AT_HEALTH: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /the volume sq-data isn't this run's \(its label\), so it and the container tensorsquare are left as they are/);
  const lines = log(s);
  const after = lines.slice(at(lines, /^curl /));
  assert.ok(!after.some((l) => /^engine (stop|rm|volume rm)\b/.test(l)), after.join('\n'));
  assert.equal(json(s, 'ctrs.json').tensorsquare.status, 'running', 'left running');
  assert.ok(Object.hasOwn(json(s, 'vols.json'), 'sq-data'), 'the volume left');
});

test('QC-j1-r8-6 = o5, -5, -7, -10: an option’s value never printed; the Square’s copies folder outside the clone; the engine’s own host; --move only with a container here', () => {
  // 6 = o5: an option with a value: only its name is printed.
  let s = setup();
  let r = deploy(s, ['vps', s.rel, s.settings, '--first'], { ENGINE: `${s.env.ENGINE} --url=ssh://u:s3cret@10.0.0.5/x` });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /ENGINE carries an option this script doesn't take \(--url\)/);
  assert.doesNotMatch(r.stderr, /s3cret|10\.0\.0\.5/);
  assert.deepEqual(log(s), []);
  // 5: --points at the clone's parent, the clone's own name as the container's: refused, nothing made in the clone.
  s = setup();
  const clone = path.basename(s.repo);
  const settings = path.join(s.base, 'clone-named.env');
  fs.writeFileSync(settings, fs.readFileSync(s.settings, 'utf8').replace(/^TS_CONTAINER=.*$/m, '') + `TS_CONTAINER=${clone}\n`);
  const before = fs.readdirSync(s.repo).sort();
  r = deploy(s, ['vps', s.rel, settings, '--first', '--points', path.dirname(s.repo)]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /keep the pinned points outside this clone \(.* is inside it\)/);
  assert.deepEqual(fs.readdirSync(s.repo).sort(), before, 'nothing made in the clone');
  assert.ok(!log(s).some((l) => MUTATING.test(l)));
  // 7: the engine says it runs on another host (Podman, then Docker): refused, only the questions asked.
  s = setup();
  fs.writeFileSync(path.join(s.state, 'engine-host'), 'another-host');
  r = deploy(s, ['vps', s.rel, s.settings, '--first']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Podman says its engine runs on another host than this one/);
  assert.deepEqual(log(s).filter((l) => l.startsWith('engine ')), ['engine info --format {{.Host.ServiceIsRemote}}', 'engine info --format {{.Host.Hostname}}']);
  s = setup();
  fs.writeFileSync(path.join(s.state, 'engine-host'), 'another-host');
  const docker = path.join(s.base, 'bin', 'docker');
  fs.writeFileSync(docker, `#!/bin/sh\nif [ "$1" = context ]; then echo "unix:///var/run/docker.sock"; exit 0; fi\nexec "${s.env.ENGINE}" "$@"\n`, { mode: 0o755 });
  r = deploy(s, ['vps', s.rel, s.settings, '--first'], { ENGINE: docker });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Docker's daemon says it runs on another host than this one/);
  assert.deepEqual(log(s).filter((l) => l.startsWith('engine ')), ['engine info --format {{.Name}}']);
  // This machine's own host name passes (the other rows run on it).
  // 10: the way back with no container of this name here: without --move.
  s = setup();
  putVol(s, 'sq-data', git(s.repo, 'commit-tree', git(s.repo, 'rev-parse', 'HEAD^{tree}'), '-p', 'HEAD', '-m', 'a later release'));
  r = deploy(s, ['vps', s.rel, s.settings]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /then deploy that release without --move \(no container named tensorsquare is here\) \(docs\/container\.md, Rolling back an upgrade, step 4/);
});

test('QC-j1-r9-1, -2 = o3, -3: no refusal in the script names a removal, a destroy or a scale (every no "..." read from the source)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'deploy/container/deploy.sh'), 'utf8');
  const refusals = [...src.matchAll(/\bno "((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
  assert.ok(refusals.length > 60, `refusals read: ${refusals.length}`);
  for (const q of refusals) assert.doesNotMatch(q, /\bremove\b|\brm\b|\bdestroy|\bscale\b/i, q);
});

test('QC-j1-r9-5, -6, -8 = o4: a Compose project grown since the look refused; the take-back only by its own id; a short option as two characters', () => {
  // 5: a container of the project appears during the build (another run): refused, nothing replaced, nothing started.
  let s = setup();
  scenario(s, 'other', 'running');
  { const c = json(s, 'ctrs.json'); c.tensorsquare.project = 'tensorsquare'; fs.writeFileSync(path.join(s.state, 'ctrs.json'), JSON.stringify(c)); }
  fs.writeFileSync(path.join(s.state, 'project-appears'), '1');
  let r = deploy(s, ['compose', s.rel, s.settings]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /the Compose project tensorsquare changed since this run looked \(it now holds: tensorsquare tensorsquare-other \): the pinned point and its copy are kept; nothing replaced/);
  let lines = log(s);
  assert.ok(lines.includes('project grew'));
  assert.ok(!lines.some((l) => MUTATING.test(l)), 'nothing stopped, removed or started');
  // 6: a first deploy whose start fails after the create: the take-back acts on the id the engine wrote (--cidfile).
  s = setup();
  fs.writeFileSync(path.join(s.state, 'port-taken'), '1');
  r = deploy(s, ['vps', s.rel, s.settings, '--first']);
  assert.notEqual(r.status, 0);
  lines = log(s);
  assert.ok(lines.some((l) => /^engine (?:run -d|create) --name tensorsquare --cidfile \S+ /.test(l)), 'the id asked of the engine');
  assert.ok(lines.some((l) => /^engine rm -f cid\d+$/.test(l)), 'removed by its own id: ' + lines.filter((l) => /rm/.test(l)).join(' | '));
  assert.ok(!lines.some((l) => /^engine (rm|stop)\b.* tensorsquare$/.test(l)), 'never by the name');
  // 8 = o4: an attached short option: its two characters only.
  s = setup();
  r = deploy(s, ['vps', s.rel, s.settings, '--first'], { ENGINE: `${s.env.ENGINE} -Hssh://user@10.0.0.5` });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /ENGINE carries an option this script doesn't take \(-H\)/);
  assert.doesNotMatch(r.stderr, /user|10\.0\.0\.5/);
});

test('QC-j1-r10-o1: no guide, sheet or message advises removing a volume; starting over is new names, nothing stopped or removed', () => {
  const texts = [];
  const sh = fs.readFileSync(path.join(ROOT, 'deploy/container/deploy.sh'), 'utf8');
  for (const m of sh.matchAll(/\bno "((?:[^"\\]|\\.)*)"/g)) texts.push(['deploy.sh', m[1]]);
  const sv = fs.readFileSync(path.join(ROOT, 'deploy/container/supervisor.mjs'), 'utf8');
  const errs = [...sv.matchAll(/SettingError\((['`])((?:(?!\1)[^\\]|\\.)*)\1/g)];
  assert.ok(errs.length > 20, `SettingError texts read: ${errs.length}`);
  for (const m of errs) texts.push(['supervisor.mjs', m[2]]);
  for (const f of fs.readdirSync(path.join(ROOT, 'docs')).filter((n) => n.endsWith('.md'))) texts.push([`docs/${f}`, fs.readFileSync(path.join(ROOT, 'docs', f), 'utf8')]);
  for (const f of (process.env.RELEASE_SHEETS || '').split(',').filter(Boolean)) texts.push([path.basename(f), fs.readFileSync(f, 'utf8')]);
  assert.ok(texts.some(([n]) => n === 'docs/container.md') && texts.some(([n]) => n === 'docs/hosting.md'));
  for (const [n, t] of texts) assert.doesNotMatch(t.replace(/\s+/g, ' '), /volume rm|volumes destroy|delete the volume|remove this one|destroy them/i, n);
  const guide = fs.readFileSync(path.join(ROOT, 'docs/container.md'), 'utf8');
  const so = guide.slice(guide.indexOf('- **Starting over:**'), guide.indexOf('- **Volumes a deploy refuses.**'));
  assert.match(so.replace(/\s+/g, ' '), /a new `TS_CONTAINER` and a new `TS_VOLUME`/);
  assert.doesNotMatch(so, /podman (stop|rm)\b/, 'starting over stops and removes nothing');
});

test('QC-j1-r10-13: the pin flushes the whole chain of its folders even when an earlier, refused run made them', () => {
  const s = setup();
  scenario(s, 'other', 'running');
  // An earlier run made the folders and was refused (its own flush never came).
  fs.mkdirSync(path.join(s.points, 'tensorsquare'), { recursive: true });
  assert.equal(deploy(s, ['vps', s.rel, s.settings]).status, 0);
  const real = fs.realpathSync(s.points);
  const syncs = log(s).filter((l) => l.startsWith('sync '));
  for (const d of [path.join(real, 'tensorsquare'), real, path.dirname(real)]) assert.ok(syncs.includes(`sync ${d}`), `${d} flushed: ${syncs.join(' | ')}`);
});

test('QC-j1-r10-2, -12, -11: Compose\u2019s answer only after its up; a failed second look said as such; the loopback probe never through a proxy', () => {
  // 2: a Compose --first refused before its up (the project grew): the container another put there is never touched.
  let s = setup();
  fs.writeFileSync(path.join(s.state, 'project-appears-here'), '1');
  let r = deploy(s, ['compose', s.rel, s.settings, '--first']);
  assert.notEqual(r.status, 0);
  let lines = log(s);
  assert.ok(lines.includes('project grew'));
  assert.ok(!lines.some((l) => /^engine (stop|rm)\b/.test(l)), 'never stopped or removed: ' + lines.filter((l) => /stop|rm/.test(l)).join(' | '));
  assert.equal(json(s, 'ctrs.json').tensorsquare.status, 'running');
  // 12: the volume can't be asked about again: said as such, nothing changed.
  s = setup();
  scenario(s, 'other', 'running');
  fs.writeFileSync(path.join(s.state, 'inspect-fail-after-probe'), '1');
  r = deploy(s, ['vps', s.rel, s.settings]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /couldn't ask the engine again about the volume sq-data: nothing changed/);
  assert.doesNotMatch(r.stderr, /it was removed/);
  assert.ok(!log(s).some((l) => MUTATING.test(l)));
  // 11: the VPS probe of 127.0.0.1 names no proxy.
  s = setup();
  assert.equal(deploy(s, ['vps', s.rel, s.settings, '--first'], { http_proxy: 'http://10.0.0.9:3128', HTTP_PROXY: 'http://10.0.0.9:3128' }).status, 0);
  assert.ok(log(s).some((l) => /^curl -q --noproxy \* -fsS --max-redirs 0 --max-time 5 http:\/\/127\.0\.0\.1:\d+\/healthz$/.test(l)), log(s).filter((l) => l.startsWith('curl')).join(' | '));
});

test('QC-j1-r11-o2, -o1, -11 = o4: wherever a new volume is advised, Railway is named; Starting over names the proxy; a --first refusal names the way to a new Square', () => {
  const units = [];
  const sv = fs.readFileSync(path.join(ROOT, 'deploy/container/supervisor.mjs'), 'utf8');
  for (const m of sv.matchAll(/SettingError\((['`])((?:(?!\1)[^\\]|\\.)*)\1/g)) units.push(['supervisor.mjs', m[2]]);
  for (const f of [...fs.readdirSync(path.join(ROOT, 'docs')).filter((n) => n.endsWith('.md')).map((n) => `docs/${n}`), 'deploy/railway/README.md']) {
    for (const p of fs.readFileSync(path.join(ROOT, f), 'utf8').split(/\n\s*\n/)) units.push([f, p]);
  }
  // Every text that says "empty volume" (new or not), and every supervisor refusal that advises a volume of its own
  // or a restore onto a new one, names Railway (where a service has one volume). QC-j1-r12-15 = o6: "empty volume"
  // alone, so "onto an empty volume" is caught too.
  const advising = units.filter(([f, t]) => /empty volume/i.test(t.replace(/\s+/g, ' ')) || (f === 'supervisor.mjs' && /a volume of its own|onto a new (one|volume)/.test(t)));
  assert.ok(advising.length >= 6, `texts advising a new volume: ${advising.length}`);
  for (const [f, t] of advising) assert.match(t.replace(/\s+/g, ' '), /Railway/, `${f}: ${t.slice(0, 120)}`);
  const readme = fs.readFileSync(path.join(ROOT, 'deploy/railway/README.md'), 'utf8').replace(/\s+/g, ' ');
  assert.match(readme, /a new Square is a new service with its own volume/);
  const guide = fs.readFileSync(path.join(ROOT, 'docs/container.md'), 'utf8').replace(/\s+/g, ' ');
  assert.match(guide, /Your proxy \(and the address in `TS_PUBLIC_URL`\) still reaches the old Square until you point it at the new `PORT`/);
  assert.match(guide, /a new `TS_VOLUME` and a new `TS_CONTAINER` \(Starting over\)/);
  // QC-j1-r12-16: row b names a new TS_CONTAINER whenever the name is in use, on this volume or another.
  assert.match(guide, /a new `TS_VOLUME` and a new `TS_CONTAINER` whenever a container of that name exists \(Starting over\)/);
  // 11 = o4: --first on an existing volume (or a Fly app with a Machine) names the way to a new Square.
  const s = setup();
  putVol(s, 'sq-data', s.commit);
  const r = deploy(s, ['vps', s.rel, s.settings, '--first']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /deploy without --first to run the Square on it; for a new Square, new names: docs\/container\.md \(Starting over\)/);
  assert.equal(fs.readFileSync(path.join(ROOT, 'deploy/container/deploy.sh'), 'utf8').split('for a new Square, new names: docs/container.md (Starting over)').length - 1, 3);
});

test('QC-j1-r16 (B1): the guide states the systemd install’s way back, in promote.sh’s own terms, naming no command it doesn’t print', () => {
  const guide = fs.readFileSync(path.join(ROOT, 'docs/container.md'), 'utf8');
  const at = guide.indexOf("**The systemd install's upgrades and its way back**");
  assert.ok(at > 0 && at < guide.indexOf('## Build and run'), 'the paragraph sits where the guide first names the systemd install');
  const p = guide.slice(at, guide.indexOf('## Build and run')).replace(/\s+/g, ' ');
  const src = fs.readFileSync(path.join(ROOT, 'deploy/promote.sh'), 'utf8');
  const header = src.slice(0, src.search(/^[^#]/m)).replace(/^# ?/gm, '').replace(/\s+/g, ' ');
  // Each fact, in the header's own words where the guide quotes it.
  for (const [row, said, inHeader] of [
    ['no rollback below the floor', /a rollback is refused when the previous release knows fewer migrations than any release that has started on this host/, /the highest count of migrations of any release that has started here/],
    ['the fix forward', /The way past a migration is forward: prepare a fixed commit, then switch to it with its own `promote\.sh`/, /The way past a migration is forward: prepare a fixed commit, then switch to it with its own promote\.sh/],
    ['two generations of pins', /the points from the last two switches are kept/, /The points from the last two switches are kept/],
    // (the PC's off-host pull isn't published yet; the guide says the step, not
    // a script it doesn't ship)
    ['the off-host copy', /Copying them off the host is an off-host copier you run \(one is not in this repository yet\)/, /An off-host pull copies pinned\/ off the host/],
    ['the copy pin’s limit', /pins each Square's newest verified routine point by copy[^.]*: writes since then aren't in it/, /pins each Square's newest verified rotating point by copy and says its stamp and age: writes since then aren't in it/],
    ['the rules printed', /`promote\.sh table`/, /promote\.sh table +read-only: the table every switch and rollback is decided by/],
    ['the next step printed', /"next: …"/, /Every next step printed is a line "next: <whole command>"/],
  ]) {
    assert.match(p, said, `the guide: ${row}`);
    assert.match(header, inHeader, `promote.sh's header: ${row}`);
  }
  // Commands: only `promote.sh table`; every other step is the one the script prints.
  const named = [...p.matchAll(/`promote\.sh ([a-z]+)[^`]*`/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(named)], ['table']);
  assert.doesNotMatch(p, /volume rm|destroy|scale|delete/i);
});

test('QC-j1-r11-2: a custom points folder three levels deep, made by a refused run: the retry flushes every level up to /', () => {
  const s = setup();
  scenario(s, 'other', 'running');
  const deep = path.join(s.base, 'p1', 'p2', 'p3');
  fs.mkdirSync(path.join(deep, 'tensorsquare'), { recursive: true });
  assert.equal(deploy(s, ['vps', s.rel, s.settings, '--points', deep]).status, 0);
  const syncs = log(s).filter((l) => l.startsWith('sync '));
  let d = path.join(fs.realpathSync(deep), 'tensorsquare');
  for (;;) {
    assert.ok(syncs.includes(`sync ${d}`), `${d} flushed`);
    if (d === '/') break;
    d = path.dirname(d);
  }
});

test('QC-j1-r11-8, -13: the recovery key only in /dev/shm (no TMPDIR fallback); the systemd health probe never through a proxy', () => {
  const src = fs.readFileSync(path.join(ROOT, 'deploy/container/deploy.sh'), 'utf8');
  assert.doesNotMatch(src, /keydir=\$\(mktemp -d\)/);
  assert.match(src, /no writable \/dev\/shm to hold the recovery key/);
  const health = fs.readFileSync(path.join(ROOT, 'deploy/health.sh'), 'utf8');
  const curls = health.split('\n').filter((l) => /\bcurl\b/.test(l));
  assert.ok(curls.length >= 2);
  for (const l of curls) assert.match(l, /curl --noproxy '\*'/, l);
  for (const f of ['deploy/recovery.sh', 'deploy/promote.sh']) {
    const t = fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.doesNotMatch(t, /python3 -(?!I)[c ]/, `${f}: every python3 isolated`);
  }
});

test('QC-j1-r11-5, -7: the take-back trusts Compose\u2019s answer only for this run\u2019s own container; a ps -q that fails is refused', () => {
  // 5: Compose's up fails and the project now holds another's container on this run's new volume: never touched.
  let s = setup();
  fs.writeFileSync(path.join(s.state, 'up-fails-with-another'), '1');
  let r = deploy(s, ['compose', s.rel, s.settings, '--first']);
  assert.notEqual(r.status, 0);
  let lines = log(s);
  assert.ok(!lines.some((l) => /^engine (stop|rm)\b/.test(l)), 'another\u2019s never stopped or removed: ' + lines.filter((l) => /stop|rm/.test(l)).join(' | '));
  assert.equal(json(s, 'ctrs.json').tensorsquare.status, 'running');
  // ... while this run's own (port taken at the start) is still taken back (r5-20).
  s = setup();
  fs.writeFileSync(path.join(s.state, 'port-taken'), '1');
  r = deploy(s, ['compose', s.rel, s.settings, '--first']);
  assert.notEqual(r.status, 0);
  assert.equal(Object.hasOwn(json(s, 'vols.json'), 'sq-data'), false, 'its own volume taken back');
  // 7: Compose's ps -q prints an id, then fails: refused, never taken.
  s = setup();
  fs.writeFileSync(path.join(s.state, 'compose-ps-fails'), '1');
  r = deploy(s, ['compose', s.rel, s.settings, '--first']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /couldn't ask Compose which container it started/);
  // The label in the release's compose.yaml, from the run's token.
  assert.match(fs.readFileSync(path.join(ROOT, 'deploy/container/compose.yaml'), 'utf8'), /labels:\n\s+tensorsquare\.run: \$\{TS_RUN:-\}/);
});

test('QC-j1-r12-9, -14, -o10: the started container is this run\u2019s by its token; the key only on a tmpfs; every root script drops NODE_* and PYTHON*', () => {
  // 9: Compose names a container without this run's token after a successful up: refused, and never touched.
  let s = setup();
  fs.writeFileSync(path.join(s.state, 'another-after-up'), '1');
  let r = deploy(s, ['compose', s.rel, s.settings, '--first']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /isn't this run's \(its tensorsquare\.run label\): nothing else changed/);
  assert.ok(!log(s).some((l) => /^engine (stop|rm)\b/.test(l)), 'never stopped or removed');
  // 14: a /dev/shm that isn't a tmpfs: the restore is refused before anything is made.
  const src = fs.readFileSync(path.join(ROOT, 'deploy/container/deploy.sh'), 'utf8');
  assert.match(src, /\[ "\$\(stat -f -c %T \/dev\/shm 2> \/dev\/null\)" = tmpfs \] \|\| no/);
  // o10: every root script under deploy/ that runs python3 runs it -I and drops PYTHON*; one that runs node drops NODE_*.
  for (const f of fs.readdirSync(path.join(ROOT, 'deploy')).filter((n) => n.endsWith('.sh'))) {
    const t = fs.readFileSync(path.join(ROOT, 'deploy', f), 'utf8');
    const code = t.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
    if (/\bpython3 /.test(code)) {
      assert.doesNotMatch(code, /\bpython3 (?!-I )/, `${f}: python3 -I`);
      assert.match(t, /sed -n 's\/\^\\\(PYTHON\[A-Za-z0-9_\]\*\\\)=/, `${f}: drops PYTHON*`);
    }
    if (/\$NODE\b|node\/bin\/node|\bnode (-e|--)/.test(code)) assert.match(t, /sed -n 's\/\^\\\(NODE_\[A-Za-z0-9_\]\*\\\)=/, `${f}: drops NODE_*`);
  }
  const drill = fs.readFileSync(path.join(ROOT, 'deploy/test/container-drill.sh'), 'utf8');
  assert.doesNotMatch(drill.replace(/^lc\(\) \{ curl --noproxy '\*' "\$@"; \}$/m, ''), /(?<![\w-])curl /, 'QC-j1-r12-18: every drill request through lc');
});

test('QC-j1-r13-12, -13, -17, -18 = o8: Fly’s reads before the deploy fail closed; the token is checked; every lock’s error is said as such', () => {
  const fresh = () => {
    const s = setup();
    fs.writeFileSync(path.join(s.state, 'fly-running'), `${OLD}\n`);
    fs.writeFileSync(path.join(s.state, 'machines'), '');
    fs.writeFileSync(path.join(s.state, 'apps'), '');
    return s;
  };
  // 12: a first deploy (the app launched here, so no Machine was read before): the listing right before the deploy
  // fails with nothing on stdout: refused, and fly deploy is never called.
  let s = fresh();
  let r = deploy(s, ['fly', s.rel, 'my-square', '--first'], { FAULT: 'machines list' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /couldn't list the app's Machines: nothing changed/);
  assert.ok(!log(s).some((l) => /^fly deploy /.test(l)), 'never deployed');
  // 13: a volume in the app after the launch (none was looked for before it): refused before the deploy.
  s = fresh();
  fs.writeFileSync(path.join(s.state, 'fly-volumes'), 'ID STATE NAME\nvol_abc123 created tensorsquare_data\n');
  r = deploy(s, ['fly', s.rel, 'my-square', '--first']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /has no Machine but holds volumes \(vol_abc123 \)/);
  assert.ok(log(s).some((l) => /^fly launch /.test(l)), 'launched first');
  assert.ok(!log(s).some((l) => /^fly deploy /.test(l)), 'never deployed');
  // 17: a token that isn't 12 hex characters (od printed nothing): refused before anything is asked of the engine.
  s = setup();
  fs.writeFileSync(path.join(s.base, 'bin', 'od'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  r = deploy(s, ['compose', s.rel, s.settings, '--first']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /couldn't make this run's token: nothing changed/);
  assert.ok(!log(s).some((l) => /^engine /.test(l)), 'the engine never asked');
  // 18 = o8: every flock in the root scripts and the entrypoint takes -E 75, and only 75 is "busy".
  const files = [...fs.readdirSync(path.join(ROOT, 'deploy')).filter((n) => n.endsWith('.sh')).map((n) => `deploy/${n}`), 'deploy/container/entrypoint.sh'];
  for (const f of files) {
    for (const l of fs.readFileSync(path.join(ROOT, f), 'utf8').split('\n')) {
      if (/^\s*#/.test(l) || !/\bflock -/.test(l)) continue;
      assert.match(l, /\bflock -[nw] (?:1200 )?-E 75 /, `${f}: ${l.trim()}`);
    }
  }
  for (const [f, busy] of [['deploy/install.sh', /is still running: run this again later/]]) {
    const t = fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.match(t, /\[ "\$rc" = 75 \]/, `${f}: only 75 is busy`);
    assert.match(t, /\(flock exit \$rc\)/, `${f}: any other failure said as such`);
    assert.match(t, busy, f);
  }
});

test('J16: the interface is frozen: the usage lines are exactly these, and the guide’s commands use only them', () => {
  const FROZEN = [
    'sh deploy/container/deploy.sh vps <release.env> <settings file> [--first] [--move] [--points DIR]',
    'sh deploy/container/deploy.sh compose <release.env> <settings file> [--first] [--move] [--points DIR]',
    'sh deploy/container/deploy.sh fly <release.env> <app> [--region R] [--first] [--points DIR]',
    'sh deploy/container/deploy.sh restore <release.env> <settings file> <point> [--points DIR]',
  ];
  const src = fs.readFileSync(path.join(ROOT, 'deploy/container/deploy.sh'), 'utf8');
  const usage = src.split('\n').filter((l) => /^#   sh deploy\/container\/deploy\.sh /.test(l)).map((l) => l.slice(4).replace(/\s+\(.*\)$/, '').trim());
  assert.deepEqual(usage, FROZEN);
  // The table's rows (the owner's answers, round j1-r6): an upgrade only from an older release; --first never with --move.
  assert.match(src, /its release an older one \(an ancestor of this commit\): an upgrade/);
  assert.match(src, /its release a later one, or one this clone doesn't know: refused/);
  assert.match(src, /--move\n#   never goes with --first/);
  assert.match(src, /deploy\.sh runs on the engine's own machine/);
  // The script's own flags are exactly the frozen ones (--volume and --name are gone; the engine's own --name stays).
  const parser = src.slice(src.indexOf('args() {'), src.indexOf('a_name() {'));
  assert.deepEqual([...parser.matchAll(/^\s+(--[a-z]+)\)/gm)].map((m) => m[1]).sort(), ['--first', '--move', '--points', '--region']);
  // compose.yaml: the volume external and required, the container's name defaulting to tensorsquare.
  const y = fs.readFileSync(path.join(ROOT, 'deploy/container/compose.yaml'), 'utf8');
  assert.match(y, /^    container_name: \$\{TS_CONTAINER:-tensorsquare\}$/m);
  assert.match(y, /^volumes:\n  tensorsquare-data:\n(?:    #.*\n)*    external: true\n    name: \$\{TS_VOLUME:\?[^}]+\}$/m);
  assert.match(y, /^    image: localhost\/tensorsquare:\$\{TS_COMMIT:\?/m);
  assert.doesNotMatch(y, /^\s*build:/m);
  // The texts call deploy.sh with no flag outside the frozen list.
  for (const f of ['docs/container.md', 'docs/hosting.md', 'fly.toml', 'deploy/container/compose.yaml']) {
    for (const m of fs.readFileSync(path.join(ROOT, f), 'utf8').matchAll(/deploy\.sh (?:vps|compose|fly|restore)[^`\n]*/g)) {
      for (const flag of m[0].matchAll(/--[a-z]+/g)) assert.ok(['--first', '--move', '--points', '--region'].includes(flag[0]), `${f}: ${m[0]}`);
    }
  }
});

test('J-r21 item 8 (QC-j1-r21-13, -22, -o4): the lock by volume; the container made, checked, then started; a listing failing after the deploy', () => {
  // 13: two deploys of two names on one volume: the second meets the lock by the volume, nothing changed
  let s = setup({ container: 'sq-b' });
  const k = spawnSync('sh', ['-c', `printf '%s' "$(readlink -f "$ENGINE")" | sha256sum | cut -c1-16`], { encoding: 'utf8', env: { ...s.env } }).stdout.trim();
  const live = path.join(s.base, 'locks', `${k}.vol.sq-data.lock`);
  fs.mkdirSync(live, { recursive: true });
  fs.writeFileSync(path.join(live, 'pid'), `${process.pid}\n`);
  let r = deploy(s, ['vps', s.rel, s.settings, '--first']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /another deploy of this Square is running/);
  assert.ok(!log(s).some((l) => MUTATING.test(l)), 'nothing changed');
  // 22: the volume replaced between the look and the container's making (another's removal: the engine makes an empty
  // one of the name): the container made on it is removed, never started
  s = setup();
  r = deploy(s, ['vps', s.rel, s.settings, '--first']);
  assert.equal(r.status, 0, r.stderr);
  const n0 = log(s).length;
  r = deploy(s, ['vps', s.rel, s.settings], { VOL_SWAP_AT_CREATE: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /isn't the one this run saw .*never started/);
  assert.ok(!log(s).slice(n0).some((l) => /^engine (start|run -d) /.test(l)), 'never started on it');
  // o4: the Machines' listing fails after fly deploy ran: said as such, never "nothing changed"
  s = setup();
  fs.writeFileSync(path.join(s.state, 'fly-running'), `${s.commit}\n`);
  fs.writeFileSync(path.join(s.state, 'machines'), 'm1\n');
  fs.writeFileSync(path.join(s.state, 'apps'), 'my-square\n');
  r = deploy(s, ['fly', s.rel, 'my-square'], { MACHINES_FAIL_AFTER_DEPLOY: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /the deploy ran; couldn't list the app's Machines/);
  assert.doesNotMatch(r.stderr, /couldn't list the app's Machines: nothing changed/);
  assert.ok(log(s).some((l) => /^fly deploy /.test(l)), 'deployed');
});

test('J-r22 item 7 (QC-j1-r22-5, -11, -17, -19): the container by its id; the locks in two namespaces; a failed volume read said; the exact health body', () => {
  // 5: another actor replaces the container between the check and the start: the replacement is never started
  let s = setup();
  let r = deploy(s, ['vps', s.rel, s.settings, '--first'], { REPLACE_AFTER_CHECK: '1' });
  assert.notEqual(r.status, 0);
  const rep = fs.readFileSync(path.join(s.state, 'replaced'), 'utf8').trim();
  const repC = Object.values(json(s, 'ctrs.json')).find((c) => c.id === rep);
  assert.ok(!repC || repC.status !== 'running', `the replacement ${rep} was started`);
  // 11: a container named vol.data on the volume data: its own two locks, no collision
  s = setup({ volume: 'data', container: 'vol.data' });
  r = deploy(s, ['vps', s.rel, s.settings, '--first']);
  assert.equal(r.status, 0, r.stderr);
  // 17: the volume can't be read at the check: said as such (never "gone"), the container's removal said
  s = setup();
  r = deploy(s, ['vps', s.rel, s.settings, '--first'], { VOLREAD_FAIL_AFTER_CREATE: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /couldn't read the volume sq-data to check the container made on it: the container is removed, never started/);
  assert.ok(!log(s).some((l) => /^engine (start|run -d) /.test(l)), 'never started');
  // The volume can't be read after the container started on it: said as such (never "not
  // the volume this run saw"), the container stopped, no probe
  s = setup();
  r = deploy(s, ['vps', s.rel, s.settings, '--first'], { VOLREAD_FAIL_AFTER_START: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /couldn't read the volume sq-data after the container tensorsquare started on it: the container is stopped\. Nothing else changed; check the volumes before anything else \(\S*engine volume inspect sq-data\)/);
  assert.doesNotMatch(r.stderr, /not on the volume sq-data this run saw/);
  assert.ok(log(s).some((l) => /^engine stop -t 30 cid\d+$/.test(l)), 'stopped: ' + log(s).filter((l) => /^engine stop/.test(l)).join(' | '));
  assert.ok(!log(s).some((l) => /^curl /.test(l)), 'no probe');
  // 19: a 200 whose body holds {"ok":true} inside another: not healthy
  s = setup();
  r = deploy(s, ['vps', s.rel, s.settings, '--first'], { NESTED_BODY: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /didn't answer healthy/);
});
