// install.sh on its own: what a new machine runs. It may use only what TensorSquare signed, whatever the network hands it.
// The keys here are made for the test. The runs need Linux; what decides (the reading of the notice) is tried everywhere.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { KEYS } from '../src/update-keys.ts';
import { compare, isVersion, NOTICE, PURPOSE, readNotice, SOURCE } from '../src/updates.ts';

const root = path.resolve(import.meta.dirname, '..'), script = fs.readFileSync(path.join(root, 'install.sh'), 'utf8').replace(/\r/g, '');
const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version as string;
const pair = () => { const k = generateKeyPairSync('ed25519'); return { key: k.privateKey, pub: k.publicKey.export({ type: 'spki', format: 'der' }).toString('base64') }; };
const ours = pair(), other = pair(), sum = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const good = { app: 'tensorsquare', version, at: 1_766_000_000_000, file: `tensorsquare-${version}.tar.gz`, url: `https://example.com/tensorsquare-${version}.tar.gz`, sha256: sum('x'), bytes: 1, notes: ['One.'] };
const notice = (o: object, key = ours.key, words = JSON.stringify(o)) => JSON.stringify({ signed: words, signature: sign(null, Buffer.from(PURPOSE + words, 'utf8'), key).toString('base64') });

test('install.sh holds the same public keys as the app, and looks at the same address', () => {
  assert.deepEqual(/^SIGNED_BY="([^"]+)"$/m.exec(script)![1]!.split(' '), KEYS);
  assert.equal(/^RELEASE_URL=(\S+)$/m.exec(script)![1], SOURCE);
  assert.ok(!/SOURCE_URL|archive\/refs/.test(script), 'no way in without a signature is left');
  // Nothing that is fetched may hold the installer, and its lock, for ever.
  assert.match(script, /PATIENCE=\(--retry 3 --connect-timeout 20 --speed-limit 1000 --speed-time 60\); else PATIENCE=\(.*--read-timeout=60\)/);
  for (const x of script.split('\n')) if (/\b(?:curl|wget) -/.test(x) && !/^\s*#/.test(x)) for (const y of x.split(/(?=\b(?:curl|wget) -)/).slice(1)) assert.match(y, /PATIENCE\[@\]/, x);
});

test('install.sh takes and refuses the same notices as the app does', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-notice-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const program = /^ {2}"\$NODE" -e '\n([\s\S]*?)\n {2}' "\$1" "\$LOWEST" \$SIGNED_BY$/m.exec(script)![1]!;
  assert.ok(!program.includes("'"), 'nothing in it ends the quotes around it');
  const reads = (text: string, lowest = version) => { const f = path.join(dir, 'n.json'); fs.writeFileSync(f, text); return spawnSync(process.execPath, ['-e', program, f, lowest, ours.pub], { encoding: 'utf8' }); };
  const words = JSON.stringify(good);
  const all: [string, string, boolean][] = [
    ['a good one', notice(good), true],
    ['signed by somebody else', notice(good, other.key), false],
    ['changed after it was signed', notice(good).replace('One.', 'Two.'), false],
    ['signed for another purpose', JSON.stringify({ signed: words, signature: sign(null, Buffer.from(words), ours.key).toString('base64') }), false],
    ['for another app', notice({ ...good, app: 'other' }), false],
    ['another file', notice({ ...good, file: '../../x.tar.gz' }), false],
    ['no https', notice({ ...good, url: 'http://example.com/x' }), false],
    ['no version', notice({ ...good, version: '1.0; rm' }), false],
    ['no checksum', notice({ ...good, sha256: 'abc' }), false],
    ['no day', notice({ ...good, at: 'today' }), false],
    ['far too large', notice({ ...good, bytes: 2e8 }), false],
    ['no JSON inside', notice({}, ours.key, 'hello'), false],
    ['no JSON', '<html>404</html>', false],
    ['null', 'null', false],
    ['nothing', '', false],
  ];
  for (const [what, text, ok] of all) {
    const r = reads(text);
    assert.equal(r.status === 0, ok, `${what}: ${r.stderr}`);
    if (ok) assert.deepEqual(r.stdout.trim().split('\n'), [good.file, good.url, good.sha256, '1', version, '2025-12-17']);
    else assert.match(r.stderr, /^(what came is not a TensorSquare release|it is not signed by TensorSquare|it is signed, but not in a form this installer knows)\n$/, what);
    if (ok) readNotice(text, [ours.pub]);
    else assert.throws(() => readNotice(text, [ours.pub]), what);
  }
  // Signed once, and old: whoever controls the page could hand it out again. The order is the one the app goes by.
  const vs = ['0.1.0', '0.2.0-alpha.2', '0.2.0-alpha.7', '0.2.0-alpha.10', '0.2.0-alpha', '0.2.0-alpha.beta', '0.2.0-beta.1', '0.2.0', '0.2.1-alpha.1', '0.10.0'];
  const older = new Function(`${program.match(/^ {4}const older = [\s\S]*?^ {4}\};$/m)![0]} return older;`)() as (a: string, b: string) => boolean;
  for (const v of vs) for (const low of vs) assert.equal(older(v, low), compare(v, low) < 0, `${v}, and nothing older than ${low}`);
  const was = (v: string) => { const r = reads(notice({ ...good, version: v, file: `tensorsquare-${v}.tar.gz` }), '0.2.0-alpha.10'); return [r.status, r.stderr]; };
  assert.deepEqual(was('0.2.0-alpha.9'), [1, 'it is version 0.2.0-alpha.9, and this installer takes nothing older than 0.2.0-alpha.10\n']);
  assert.deepEqual(was('0.2.0-alpha.10'), [0, '']);
  assert.ok(isVersion(/^LOWEST=(\S+)$/m.exec(script)![1]));
  // It goes into a shell. Nothing in the address may end a word there.
  assert.notEqual(reads(notice({ ...good, url: 'https://example.com/a b' })).status, 0);
});

// ---- the whole way, on Linux ----
const skip = process.platform !== 'linux' || process.version !== `v${/^NODE_VERSION=(\S+)$/m.exec(script)![1]}` || !fs.existsSync('/usr/bin/flock') ? 'needs Linux with the pinned Node' : false;
let packed: Buffer | null = null;
const pack = () => (packed ??= execFileSync('tar', ['-czf', '-', '--exclude=.git', '--exclude=node_modules', '--exclude=dist', '--exclude=.cache', `--transform=s,^\\.,tensorsquare-${version},`, '.'], { cwd: root, maxBuffer: 1e9 }));

/** A home of its own with the pinned Node already there, a place on the internet, and install.sh with the test's key in it. */
async function place(t: TestContext, files: Record<string, Buffer | string | ((r: http.ServerResponse) => void)>) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-first-')), node = path.join(home, '.tensorsquare', 'runtime', `node-${process.version}-linux-${process.arch}`), seen: string[] = [];
  fs.mkdirSync(path.join(node, 'bin'), { recursive: true });
  fs.symlinkSync(process.execPath, path.join(node, 'bin', 'node'));
  fs.writeFileSync(path.join(node, '.checked'), '');
  fs.writeFileSync(path.join(home, 'install.sh'), script.replace(/^SIGNED_BY=.*$/m, () => `SIGNED_BY="${ours.pub}"`).replace(/^LOWEST=.*$/m, () => `LOWEST=${version}`));
  const server = http.createServer((q, r) => { seen.push(q.url!); const f = files[q.url!.slice(1)]; if (typeof f === 'function') return f(r); r.writeHead(f === undefined ? 404 : 200); r.end(f ?? 'Not Found'); });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => { server.closeAllConnections(); server.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const port = (server.address() as AddressInfo).port, ts = path.join(home, '.tensorsquare');
  // A home that is made up has no services: those of whoever runs the tests are somebody else's.
  const run = (env: Record<string, string> = {}) => new Promise<{ code: number; out: string }>((ok) => execFile('bash', [path.join(home, 'install.sh')], { cwd: home, env: { PATH: process.env.PATH!, HOME: home, XDG_RUNTIME_DIR: path.join(home, 'no-services'), TS_UPDATE_URL: `http://127.0.0.1:${port}/${NOTICE}`, ...env }, timeout: 120_000 }, (e, so, se) => ok({ code: e ? Number(e.code ?? 1) : 0, out: `${so}${se}` })));
  return { home, ts, run, files, seen, app: () => { try { return fs.readlinkSync(path.join(ts, 'app')); } catch { return null; } }, left: () => fs.existsSync(path.join(ts, 'downloads')) ? fs.readdirSync(path.join(ts, 'downloads')) : [] };
}
const release = (over: object = {}) => { const p = pack(); return { [NOTICE]: notice({ ...good, sha256: sum(p), bytes: p.length, ...over }), [good.file]: p }; };

test('from an empty machine: signed notice, package, installed, and a second run downloads nothing', { skip }, async (t) => {
  const x = await place(t, release()), one = await x.run();
  assert.equal(one.code, 0, one.out);
  assert.match(one.out, /signed by TensorSquare\. Downloading it\./);
  assert.ok(!/An earlier run stopped/.test(one.out));
  assert.match(x.app()!, new RegExp(`^releases/${version.replaceAll('.', '\\.')}-[0-9a-f]{12}$`));
  assert.deepEqual(x.left(), [], 'nothing of the download stays');
  const asked = x.seen.length, two = await x.run();
  assert.equal(two.code, 0, two.out);
  assert.match(two.out, /is installed here already/);
  assert.equal(x.seen.length, asked, 'and nothing was asked for');
});

test('a signature by somebody else, a notice for another app, and a swapped package are refused, and nothing of them stays in place', { skip }, async (t) => {
  const p = pack(), x = await place(t, { ...release(), [NOTICE]: notice({ ...good, sha256: sum(p), bytes: p.length }, other.key) }), refused = async (why: RegExp) => {
    const r = await x.run();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, why);
    assert.equal(x.app(), null);
    assert.ok(!fs.existsSync(path.join(x.ts, 'config.env')), 'no settings yet');
  };
  await refused(/Stopped: the release at .* was not used: it is not signed by TensorSquare\./);
  x.files[NOTICE] = notice({ ...good, app: 'other', sha256: sum(p), bytes: p.length });
  await refused(/it is signed, but not in a form this installer knows/);
  x.files[NOTICE] = release()[NOTICE]!;
  const bad = Buffer.from(p); bad[bad.length >> 1]! ^= 1;
  x.files[good.file] = bad;
  await refused(/is not the one that was signed\. It was deleted and not used\./);
  x.files[good.file] = Buffer.concat([p, Buffer.alloc(10)]);
  await refused(/could not be downloaded|is not the one that was signed/);
  // Signed, and still not what it says it is.
  const empty = execFileSync('tar', ['-czf', '-', '-C', os.tmpdir(), '--files-from', '/dev/null']);
  Object.assign(x.files, { [NOTICE]: notice({ ...good, sha256: sum(empty), bytes: empty.length }), [good.file]: empty });
  await refused(/that package is not TensorSquare/);
  Object.assign(x.files, release());
  assert.equal((await x.run()).code, 0, 'and then the real one goes in');
  assert.deepEqual(x.left(), []);
});

test('cut off in the middle, nothing there, and nobody there: said in plain words, and the next run goes on', { skip }, async (t) => {
  const p = pack(), x = await place(t, { ...release(), [good.file]: (r) => { r.writeHead(200, { 'content-length': p.length }); r.write(p.subarray(0, 1000)); setTimeout(() => r.destroy(), 50); } });
  let r = await x.run();
  assert.equal(r.code, 1);
  assert.match(r.out, /could not be downloaded from .* Check the internet connection\./);
  assert.equal(x.app(), null);
  delete x.files[NOTICE];
  r = await x.run();
  assert.match(r.out, /Stopped: there is no version to download at .* run the install\.sh in that folder instead\./);
  r = await x.run({ TS_UPDATE_URL: `http://127.0.0.1:9/${NOTICE}` });
  assert.match(r.out, /Stopped: .* does not answer\. Check the internet connection\./);
  r = await x.run({ TS_UPDATE_URL: `http://example.com/${NOTICE}` });
  assert.match(r.out, /is not an https address/);
  Object.assign(x.files, release());
  assert.equal((await x.run()).code, 0);
  assert.deepEqual(x.left(), []);
});

test('the two files in a folder on this machine do as well, and are checked the same way', { skip }, async (t) => {
  const x = await place(t, {}), dir = path.join(x.home, 'files');
  fs.mkdirSync(dir);
  for (const [n, b] of Object.entries(release())) fs.writeFileSync(path.join(dir, n), b);
  const r = await x.run({ TS_UPDATE_URL: path.join(dir, NOTICE) });
  assert.equal(r.code, 0, r.out);
  assert.equal(x.seen.length, 0);
});
