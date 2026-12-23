// New versions: only ours count, the owner decides, and one that fails is never tried again by itself. Made-up versions, made-up keys.
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { migrations } from '../src/main.ts';
import { Nightly } from '../src/nightly.ts';
import { KEYS } from '../src/update-keys.ts';
import { compare, install, NOTICE, PURPOSE, readNotice, Shelf, Updates } from '../src/updates.ts';
import { DAY, shop } from './square-parts.ts';

const pair = () => { const { privateKey, publicKey } = generateKeyPairSync('ed25519'); return { key: privateKey, pub: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') }; };
const ours = pair(), spare = pair(), other = pair(), keys = [ours.pub, spare.pub];
const sum = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const notice = (version: string, o: object = {}, key = ours.key, purpose = PURPOSE) => {
  const signed = JSON.stringify({ app: 'tensorsquare', version, at: Date.now(), file: `tensorsquare-${version}.tar.gz`, url: `https://example.com/${version}.tar.gz`, sha256: 'a'.repeat(64), bytes: 10, notes: ['A new thing.'], ...o });
  return JSON.stringify({ signed, signature: sign(null, Buffer.from(purpose + signed), key).toString('base64') });
};
const folder = (t: TestContext) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'updates-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
const BASH = process.env.TS_BASH;
/** A made-up version 0.3.0 whose installer does only this, packed as a real one is. */
const made = (home: string, script: string): Buffer => {
  const src = path.join(home, 'src', 'tensorsquare-0.3.0');
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, 'package.json'), JSON.stringify({ name: 'tensorsquare', version: '0.3.0' }));
  fs.writeFileSync(path.join(src, 'install.sh'), script);
  execFileSync('tar', ['-czf', 'p.tar.gz', 'tensorsquare-0.3.0'], { cwd: path.join(home, 'src') });
  return fs.readFileSync(path.join(home, 'src', 'p.tar.gz'));
};
const page = (body: string | null, status = 200) => async () => new Response(body, { status });
const put = (home: string, name: string, text: string | Buffer) => { fs.mkdirSync(path.join(home, 'updates'), { recursive: true }); fs.writeFileSync(path.join(home, 'updates', name), text); };
const kit = (home: string, o: any = {}) => {
  const started: string[] = [], state = { how: 'tell' as any };
  return { started, state, u: new Updates(o.version ?? '0.2.0', home, { how: () => state.how, changed: () => undefined, keys, get: o.get ?? page(null, 404), start: async () => { if (o.refuse) throw new Error('no'); started.push('go'); } }) };
};

test('versions are put in order, trial versions before the real one', () => {
  const l = ['0.2.0-alpha.1', '0.2.0-alpha.2', '0.2.0-alpha.10', '0.2.0-beta', '0.2.0-beta.1', '0.2.0', '0.2.1', '0.10.0', '1.0.0'];
  assert.deepEqual([...l].reverse().sort(compare), l);
  assert.equal(compare('0.2.0', '0.2.0'), 0);
  assert.throws(() => compare('0.2', '0.2.0'));
});

test('a notice counts only when one of our keys signed exactly these words for this purpose', () => {
  assert.equal(readNotice(notice('0.3.0'), keys).version, '0.3.0');
  assert.equal(readNotice(notice('0.3.0', {}, spare.key), keys).version, '0.3.0', 'the spare key too');
  assert.throws(() => readNotice(notice('0.3.0', {}, other.key), keys), /not signed by TensorSquare/);
  assert.throws(() => readNotice(notice('0.3.0', {}, ours.key, 'something else\n'), keys), /not signed/);
  const n = JSON.parse(notice('0.3.0'));
  assert.throws(() => readNotice(JSON.stringify({ ...n, signed: n.signed.replace('0.3.0', '0.4.0') }), keys), /not signed/);
  assert.throws(() => readNotice(JSON.stringify({ signed: n.signed }), keys), /not a TensorSquare update/);
  assert.throws(() => readNotice('<html>', keys), /not a TensorSquare update/);
  for (const bad of [{ app: 'other' }, { version: '../../x' }, { file: 'x.tar.gz' }, { url: 'http://example.com/x' }, { sha256: 'z' }, { bytes: 1e12 }, { notes: 'x' }]) assert.throws(() => readNotice(notice('0.3.0', bad), keys), /not in a form/, JSON.stringify(bad));
  assert.throws(() => readNotice(notice('0.3.0')), /not signed/, 'a made-up key is not one of the real ones');
});

test('two keys are trusted, and neither private half is in this folder', () => {
  assert.equal(new Set(KEYS).size, 2);
  const root = path.join(import.meta.dirname, '..');
  for (const f of fs.readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    const at = path.join(root, f);
    if (!/^(\.git|node_modules|dist)(?=[\\/]|$)|\.(png|ttf|woff2)$/.test(f) && fs.statSync(at).isFile()) assert.ok(!/-----BEGIN (EC |ENCRYPTED |)PRIVATE KEY-----\n/.test(fs.readFileSync(at, 'utf8')), f);
  }
});

test('looking finds a newer version, keeps it over a restart, and says nothing about this Square', async (t) => {
  const home = folder(t), asked: any[] = [], { u } = kit(home, { get: async (url: string, o: any) => { asked.push([url, o.headers]); return new Response(notice('0.3.0')); } });
  assert.equal(u.view().ready, null);
  await u.look();
  assert.deepEqual([u.view().ready!.version, u.view().ready!.notes, u.view().trouble], ['0.3.0', ['A new thing.'], null]);
  assert.match(asked[0][0], /^https:\/\/github\.com\/[^?]+\/tensorsquare-update\.json$/);
  assert.deepEqual(asked[0][1], { 'user-agent': 'TensorSquare' });
  const again = kit(home).u.view();
  assert.equal(again.ready!.version, '0.3.0');
  assert.ok(again.looked! > Date.now() - 60_000);
  assert.equal(kit(home, { version: '0.3.0' }).u.view().ready, null, 'installed: not new any more');
});

test('nothing there, something older, something not ours, too much, or no internet: nothing is offered', async (t) => {
  for (const [get, trouble] of [[page(null, 404), null] as const, [page(notice('0.1.9')), null], [page(notice('0.3.0', {}, other.key)), /not signed/], [page('x'.repeat(200_000)), /More arrived/], [page('', 500), /answered 500/], [async () => { throw new Error('offline'); }, /could not be reached/]] as const) {
    const { u } = kit(folder(t), { get });
    await u.look();
    const v = u.view();
    assert.equal(v.ready, null);
    trouble ? assert.match(v.trouble!, trouble) : assert.equal(v.trouble, null);
  }
});

test('a version put into the folder by hand counts only when it is ours, and the newest one wins', async (t) => {
  const home = folder(t), { u } = kit(home, { get: page(notice('0.3.0')) });
  put(home, NOTICE, notice('0.4.0', {}, other.key));
  assert.equal(u.view().ready, null);
  assert.match(u.view().trouble!, /not signed/);
  put(home, NOTICE, notice('0.4.0'));
  await u.look();
  assert.equal(u.view().ready!.version, '0.4.0');
});

test('one press installs exactly the version on the screen, once', async (t) => {
  const home = folder(t), { u, started } = kit(home);
  await assert.rejects(u.begin('0.3.0'), /no newer version/);
  put(home, NOTICE, notice('0.4.0'));
  await assert.rejects(u.begin('0.3.0'), /0\.4\.0 is out now/);
  assert.equal(started.length, 0);
  assert.deepEqual(await u.begin('0.4.0'), { to: '0.4.0' });
  assert.equal(new Shelf(home, keys).wanted()!.to, '0.4.0');
  assert.deepEqual(u.view().doing, { to: '0.4.0', step: 'asked' });
  await assert.rejects(u.begin('0.4.0'), /already/);
  assert.equal(started.length, 1);
  assert.equal(u.view(Date.now() + 30 * 60_000).doing, null, 'one that was cut off does not block the next for ever');
  assert.match(u.view(Date.now() + 30 * 60_000).last!.why!, /cut off/);
  const next = kit(home, { version: '0.4.0' }).u;
  next.running();
  const now = next.view();
  assert.deepEqual([now.doing, now.last!.ok, now.last!.from, now.ready], [null, true, '0.2.0', null], 'the new version runs, so it worked');
});

test('without the background service nothing is left half asked for, and the owner is told what to type', async (t) => {
  const home = folder(t), { u } = kit(home, { refuse: true });
  put(home, NOTICE, notice('0.4.0'));
  await assert.rejects(u.begin('0.4.0'), /tensorsquare update/);
  assert.deepEqual([u.view().doing, u.view().last, new Shelf(home, keys).wanted()], [null, null, null]);
  await assert.rejects(new Updates('0.2.0', null, { how: () => 'tell', changed: () => undefined }).begin('0.4.0'), /source folder/);
});

test('by itself: it looks once a day unless told not to, and installs only at night, when it may and all is quiet', async (t) => {
  const home = folder(t);
  let looks = 0;
  const { u, state, started } = kit(home, { get: async () => { looks++; return new Response(notice('0.3.0')); } }), now = Date.now(), yes = () => true;
  state.how = 'off';
  await u.tick(now, yes);
  assert.equal(looks, 0);
  state.how = 'tell';
  await u.tick(now, yes);
  await u.tick(now + 60_000, yes);
  assert.deepEqual([looks, started.length], [1, 0]);
  await u.tick(now + DAY + 60_000, yes);
  assert.equal(looks, 2);
  state.how = 'night';
  assert.equal(await u.tick(now, () => false), null);
  assert.equal(await u.tick(now, yes), '0.3.0');
  assert.equal(new Shelf(home, keys).state()!.by, 'night', 'and the installer is told that nobody pressed');
});

test('H14: what was so before the look on the web is asked again after it: the switch, the hour, and who is at work', async (t) => {
  for (const change of ['an agent began', 'it was switched off', 'nothing'] as const) {
    let calm = true;
    const { u, state, started } = kit(folder(t), { get: async () => { if (change === 'an agent began') calm = false; if (change === 'it was switched off') state.how = 'tell'; return new Response(notice('0.3.0')); } });
    state.how = 'night';
    await u.tick(Date.now(), () => calm);
    assert.equal(started.length, +(change === 'nothing'), change);
  }
});

test('H15: a version that failed, was cut off, or was left by the owner is never installed by itself again, whatever came after it', async (t) => {
  const yes = () => true, now = Date.now();
  // Left, then another one fails, and the first is the newest again.
  const home = folder(t), shelf = new Shelf(home, keys);
  let page_ = '0.3.0';
  const { u, state, started } = kit(home, { get: async () => new Response(notice(page_)) });
  state.how = 'night';
  shelf.leave('0.3.0', 'You went back from it.');
  shelf.note({ step: 'failed', from: '0.2.0', to: '0.3.0', at: now, why: 'You went back from it.' });
  await u.look();
  assert.equal(await u.tick(now, yes), null);
  shelf.leave('0.4.0', 'the upgrade did not work, and was undone.');
  shelf.note({ step: 'failed', from: '0.2.0', to: '0.4.0', at: now, why: 'the upgrade did not work, and was undone.' });
  assert.equal(await u.tick(now + 2 * DAY, yes), null);
  const r = u.view().ready!;
  assert.deepEqual([r.version, r.failed, r.why], ['0.3.0', true, 'You went back from it.'], 'with its own reason, not that of the other one');
  assert.deepEqual(await u.begin('0.3.0'), { to: '0.3.0' }, 'the owner may');
  // Cut off: nobody wrote how it ended.
  for (const [step, up] of [['installing', true], ['installing', false], ['getting', true]] as const) {
    const h = folder(t), k = kit(h), s = new Shelf(h, keys);
    put(h, NOTICE, notice('0.3.0'));
    s.note({ step, from: '0.2.0', to: '0.3.0', at: now - DAY });
    k.state.how = 'night';
    if (up) k.u.running();
    assert.equal(await k.u.tick(now, yes), null, step);
    assert.deepEqual([k.started.length, k.u.view().ready!.failed, k.u.view().last!.ok], [0, true, false]);
    if (up) assert.match(s.left()['0.3.0']!.why, /cut off/, 'written down apart from the last message');
    // The next one takes the place of the message, and it is remembered all the same.
    s.note({ step: 'asked', from: '0.2.0', to: '0.5.0', at: now });
    assert.match(s.left()['0.3.0']!.why, /cut off/);
  }
  assert.equal(started.length, 1);
});

test('one that only could not be fetched is tried again the next night, not every five minutes', async (t) => {
  const home = folder(t), { u, state } = kit(home), yes = () => true, now = Date.now();
  state.how = 'night';
  put(home, NOTICE, notice('0.3.0'));
  assert.equal((await install({ home, version: '0.2.0', to: '0.3.0', keys, get: page('', 500) as any })).step, 'failed');
  assert.equal(await u.tick(now + 300_000, yes), null);
  assert.equal(await u.tick(now + DAY, yes), '0.3.0');
});

test('H20: what the web took back is not offered, a smaller one never takes the place of a bigger one, and a file put there by hand counts for itself', async (t) => {
  const home = folder(t), yes = () => true, now = Date.now();
  let body: string | null = notice('0.4.0');
  const { u, state, started } = kit(home, { get: async () => new Response(body, { status: body ? 200 : 404 }) });
  state.how = 'night';
  await u.look();
  body = null;
  await u.look();
  assert.deepEqual([u.view().ready, u.view().trouble, await u.tick(now, yes)], [null, null, null], 'gone');
  body = notice('0.3.0');
  await u.look();
  assert.match(u.view().trouble!, /names version 0\.3\.0 now, which is older than 0\.4\.0/);
  assert.equal(await u.tick(now, yes), null);
  body = notice('0.4.0');
  await u.look();
  body = notice('0.3.0');
  await u.look();
  assert.equal(u.view().ready!.version, '0.4.0', 'the bigger one stays on the screen');
  assert.equal(await u.tick(now, yes), null);
  put(home, NOTICE, notice('0.4.1'));
  assert.equal(await u.tick(now, yes), '0.4.1');
  assert.equal(started.length, 1);
  // The page cannot be asked: nothing by itself either, because nobody knows whether it is still offered.
  const k = kit(folder(t), { get: async () => { if (n++) throw new Error('offline'); return new Response(notice('0.3.0')); } });
  let n = 0;
  k.state.how = 'night';
  await k.u.look();
  await k.u.look();
  assert.deepEqual([k.u.view().ready!.version, await k.u.tick(now, yes)], ['0.3.0', null]);
});

test('H21: a new version is called done only once it runs and the change is over, and its files stay for whoever goes back', async (t) => {
  const home = folder(t), journal = path.join(home, 'upgrade.journal'), shelf = new Shelf(home, keys), files = () => fs.readdirSync(path.join(home, 'updates')).filter((f) => f.startsWith('tensorsquare'));
  put(home, NOTICE, notice('0.3.0'));
  put(home, 'tensorsquare-0.3.0.tar.gz', 'x');
  shelf.note({ step: 'installing', from: '0.2.0', to: '0.3.0', at: Date.now() });
  fs.writeFileSync(journal, 'step=starting\n');
  const { u } = kit(home, { version: '0.3.0' });
  assert.deepEqual([u.view().last, u.view().doing!.to, files().length], [null, '0.3.0', 2], 'made, and not listening yet');
  u.running();
  assert.deepEqual([u.view().last, files().length], [null, 2], 'the installer still looks');
  assert.equal(kit(home).u.view().ready!.version, '0.3.0', 'gone back, it is still there');
  fs.rmSync(journal);
  await kit(home, { version: '0.3.0' }).u.tick(Date.now(), () => false);
  assert.deepEqual([files().length, shelf.state()!.step], [2, 'installing'], 'one that does not serve anybody says nothing about it');
  assert.deepEqual([u.view().last!.ok, u.view().doing], [true, null]);
  await u.tick(Date.now(), () => false);
  assert.deepEqual([files().length, shelf.state()!.step], [2, 'done']);
  // Went back from it: it was put here by hand, so nobody else could offer it again.
  shelf.leave('0.3.0', 'You went back from it.');
  const back = kit(home).u.view().ready!;
  assert.deepEqual([back.version, back.why], ['0.3.0', 'You went back from it.']);
  kit(home, { version: '0.4.0' }).u.running();
  assert.deepEqual(files(), [], 'and they go when a newer one runs');
});

test('H6: an installer that died after the new version was started leaves the last step to the app itself', async (t) => {
  const home = folder(t), journal = path.join(home, 'upgrade.journal'), asked: string[] = [];
  new Shelf(home, keys).note({ step: 'installing', from: '0.2.0', to: '0.3.0', at: Date.now() - DAY });
  fs.writeFileSync(journal, 'step=starting\n');
  const u = new Updates('0.3.0', home, { how: () => 'off', changed: () => undefined, keys, get: page(null, 404), finish: async (h) => { asked.push(h); fs.rmSync(journal); } });
  await u.tick(Date.now(), () => false);
  assert.deepEqual(asked, [], 'not before it serves anybody');
  u.running();
  await u.tick(Date.now(), () => false);
  await u.tick(Date.now(), () => false);
  assert.deepEqual([asked, new Shelf(home, keys).state()!.step, u.view().last!.ok], [[home], 'done', true]);
});

test('H21: a full disk is said as that. A request that could not be written is none, and a good update stays a good one', { skip: process.platform === 'win32' && !BASH }, async (t) => {
  const write = fs.writeFileSync, full = (...names: string[]) => t.mock.method(fs, 'writeFileSync', (f: any, ...a: any[]) => {
    if (names.some((n) => String(f).endsWith(n))) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    return (write as any)(f, ...a);
  });
  const home = folder(t), { u, started } = kit(home);
  put(home, NOTICE, notice('0.3.0'));
  let m = full('state.json.tmp');
  await assert.rejects(u.begin('0.3.0'), /could not be written down.*no space left.*Nothing was changed/);
  m.mock.restore();
  assert.deepEqual([u.view().doing, new Shelf(home, keys).wanted(), started.length], [null, null, 0]);
  // From the moment the installer is done, writing trouble changes nothing about how it went.
  const pack = made(home, 'mkdir -p "$TS_HOME/app" && cp "$(dirname "$0")/package.json" "$TS_HOME/app/"');
  put(home, NOTICE, notice('0.3.0', { bytes: pack.length, sha256: sum(pack) }));
  const said: string[] = [], real = fs.writeFileSync;
  let n = 0;
  m = t.mock.method(fs, 'writeFileSync', (f: any, ...a: any[]) => {
    if (String(f).endsWith('last.log') || (String(f).endsWith('state.json.tmp') && ++n > 2)) throw new Error('ENOSPC: no space left on device');
    return (real as any)(f, ...a);
  });
  const s = await install({ home, version: '0.2.0', to: '0.3.0', keys, get: (async () => new Response(pack)) as any, log: (x) => said.push(x) });
  m.mock.restore();
  assert.equal(s.step, 'done');
  assert.match(said.join('\n'), /could not be written down.*no space left/);
});

test('H29, H14: the clock asks for it only in the hours of the night, over midnight, after its own work, and while nobody works for the app', async (t) => {
  const { p } = await shop(t), seen: boolean[] = [], n = new Nightly(p, { tick: async (_: number, quiet: () => boolean) => (seen.push(quiet()), null) } as any), at = (h: number, m = 0) => Date.UTC(2030, 0, 1, h, m);
  p.settings.set({ timeZone: 'UTC', nightHour: 3 });
  await n.tick(at(12));
  await n.tick(at(3)); // the night's own work comes first
  await n.tick(at(3, 5));
  p.db.run(`INSERT INTO helpers(id, purpose, status, started_at) VALUES('h1', 'scout', 'running', ?)`, at(3));
  await n.tick(at(3, 10));
  assert.deepEqual(seen.splice(0), [false, false, true, false]);
  p.db.run('DELETE FROM helpers');
  // Something T3 Code was asked for, or that is being built: begun by this app, so it is waited for.
  const idea = (id: string, state: string, more: Record<string, unknown>) => { const v: Record<string, unknown> = { id, mark: id, kind: 'build', title: id, what: 'x', why: 'x', effort: 'small', hopes: 'x', evidence: '[]', created_at: 1, since: 1, state, ...more }; p.db.run(`INSERT INTO ideas(${Object.keys(v).join(',')}) VALUES(${Object.keys(v).map(() => '?').join(',')})`, ...(Object.values(v) as string[])); };
  for (const [state, more, calm] of [['ready', { attempt: 'start_1' }, false], ['building', { machine: 'm', thread_id: 'busy' }, false], ['building', { machine: 'm', thread_id: 'over' }, true]] as const) {
    for (const [id, status] of [['busy', 'running'], ['over', 'completed']]) p.db.run(`INSERT OR IGNORE INTO tasks(machine, thread_id, project, title, status, updated_at) VALUES('m', ?, 'general', 'x', ?, 1)`, id!, status!);
    idea('i1', state, more);
    assert.equal(n.quiet(at(3, 20)), calm, JSON.stringify(more));
    p.db.run('DELETE FROM ideas');
  }
  // From 23:00 it is one night until three.
  p.settings.set({ nightHour: 23 });
  p.marks.set('night', '');
  const nights: number[] = [], night = (n as any).night.bind(n);
  (n as any).night = async (x: number) => (nights.push(new Date(x).getUTCHours()), night(x));
  for (const h of [22, 23, 24, 25, 26, 27]) await n.tick(at(h));
  assert.deepEqual([seen, nights, p.marks.get('night')], [[false, false, true, true, true, false], [23], '2030-01-01']);
  await n.tick(at(47));
  assert.deepEqual([nights, p.marks.get('night')], [[23, 23], '2030-01-02'], 'the next one is another');
  // One that was slept through until after midnight still belongs to the day it began on.
  p.marks.set('night', '2030-01-02');
  await n.tick(at(73));
  assert.deepEqual([nights.at(-1), p.marks.get('night')], [1, '2030-01-03']);
});

test('in the app: shown in Settings, named in the press, and only for a paired browser', async (t) => {
  const home = folder(t);
  put(home, NOTICE, notice('9.9.9'));
  const { get, post, base } = await shop(t, { home, updating: { keys, get: page(null, 404), start: async () => undefined } });
  const s = await get('settings');
  assert.deepEqual([s.updates.ready.version, s.updates.how, s.updates.can], ['9.9.9', 'tell', true]);
  assert.equal((await get('me')).version, s.version);
  assert.equal((await fetch(`${base}/api/updates`)).status, 401);
  assert.equal((await post('updates/install', { version: '9.9.8' })).status, 409);
  assert.equal((await post('updates/install', {})).status, 400);
  assert.equal((await post('settings/set', { patch: { updates: 'always' } })).status, 400);
  assert.equal((await post('updates/look')).trouble, null);
  assert.equal((await post('updates/install', { version: '9.9.9' })).to, '9.9.9');
  assert.equal((await get('updates')).doing.to, '9.9.9');
});

test('a package that is not the signed one, or holds another version, never gets to run', async (t) => {
  const home = folder(t), body = Buffer.from('not the package'), go = (get = page(body.toString()) as any) => install({ home, version: '0.2.0', to: '0.3.0', keys, get });
  assert.match((await go()).why!, /not ready to install/);
  put(home, NOTICE, notice('0.3.0', { bytes: body.length }));
  assert.match((await go()).why!, /not the one that was signed/);
  assert.match((await go(page('', 500))).why!, /could not be downloaded/);
  put(home, 'tensorsquare-0.3.0.tar.gz', 'something else');
  assert.match((await go(async () => assert.fail('the one in the folder is used'))).why!, /not the one that was signed/);
  // Signed and whole, but another version inside.
  const src = path.join(home, 'src', 'tensorsquare-0.3.0');
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, 'package.json'), JSON.stringify({ name: 'tensorsquare', version: '0.2.9' }));
  execFileSync('tar', ['-czf', 'p.tar.gz', 'tensorsquare-0.3.0'], { cwd: path.join(home, 'src') });
  const pack = fs.readFileSync(path.join(home, 'src', 'p.tar.gz'));
  put(home, NOTICE, notice('0.3.0', { bytes: pack.length, sha256: sum(pack) }));
  put(home, 'tensorsquare-0.3.0.tar.gz', pack);
  const s = await go();
  assert.match(s.why!, /says it is tensorsquare 0\.2\.9/);
  assert.equal(new Shelf(home, keys).state()!.step, 'failed');
  assert.deepEqual(fs.readdirSync(path.join(home, 'downloads')), [], 'nothing unpacked is left lying around');
});

test('a whole update: the new version’s own installer runs, told which version it has to be, and how it went is written down', { skip: process.platform === 'win32' && !BASH }, async (t) => {
  const good = 'mkdir -p "$TS_HOME/app" && cp "$(dirname "$0")/package.json" "$TS_HOME/app/"';
  for (const [script, step, why, left] of [
    [`${good}; echo "$1 $TS_UPDATE_TO ${'$'}{TS_BY_ITSELF:-pressed}"`, 'done', undefined, false],
    ['echo "Stopped: the disk is full." >&2; exit 1', 'failed', /^The disk is full\.$/, true],
    // It says nothing is wrong, and another version stands there.
    ['exit 0', 'failed', /ended without saying what is wrong/, true],
  ] as const) {
    const home = folder(t), pack = made(home, script), shelf = new Shelf(home, keys);
    put(home, NOTICE, notice('0.3.0', { bytes: pack.length, sha256: sum(pack) }));
    put(home, 'last.log', 'The one before went well.');
    const s = await install({ home, version: '0.2.0', to: '0.3.0', keys, get: (async () => new Response(pack)) as any }), log = fs.readFileSync(path.join(home, 'updates', 'last.log'), 'utf8');
    assert.deepEqual([s.step, s.from, shelf.state()!.step], [step, '0.2.0', step]);
    why ? assert.match(s.why!, why) : assert.equal(s.why, undefined);
    assert.ok(!log.includes('went well') && log.includes('From 0.2.0 to 0.3.0'), 'the log is about this one');
    if (step === 'done') assert.match(log, /^--upgrade 0\.3\.0 pressed$/m);
    assert.equal(fs.existsSync(path.join(home, 'updates', NOTICE)), true, 'it stays for another try, and for whoever goes back');
    assert.equal('0.3.0' in shelf.left(), left);
  }
});

test('H14: when an agent began to work at the last moment, the request goes and nothing is held against the version', { skip: process.platform === 'win32' && !BASH }, async (t) => {
  const home = folder(t), pack = made(home, 'echo "by itself: $TS_BY_ITSELF"; exit 75'), shelf = new Shelf(home, keys), { u, state } = kit(home);
  put(home, NOTICE, notice('0.3.0', { bytes: pack.length, sha256: sum(pack) }));
  state.how = 'night';
  assert.equal(await u.tick(Date.now(), () => true), '0.3.0');
  const s = await install({ home, version: '0.2.0', to: '0.3.0', by: shelf.wanted()!.by, keys, get: (async () => new Response(pack)) as any });
  assert.deepEqual([s.later, shelf.state(), shelf.left(), u.view().ready!.failed], [true, null, {}, false]);
  assert.match(fs.readFileSync(path.join(home, 'updates', 'last.log'), 'utf8'), /by itself: 1/);
  assert.equal(await u.tick(Date.now(), () => true), '0.3.0', 'asked again');
});

test('H18: an update that was looked at under another version does not begin', async (t) => {
  const home = folder(t);
  put(home, NOTICE, notice('0.3.0'));
  fs.mkdirSync(path.join(home, 'app'));
  fs.writeFileSync(path.join(home, 'app', 'package.json'), '{"version":"0.2.5"}');
  assert.match((await install({ home, version: '0.2.0', to: '0.3.0', keys, get: (async () => assert.fail('nothing is fetched')) as any })).why!, /is version 0\.2\.5 now, not 0\.2\.0/);
});

test('a step that changed the data stays as it was released: installed copies have run it already', () => {
  const shipped = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'shipped.json'), 'utf8')) as Record<string, string>;
  for (const [id, was] of Object.entries(shipped)) {
    const m = migrations.find((x) => x[0] === id);
    assert.ok(m && sum(m[1]) === was, `${id} was released, and is different or gone now. Put it back, and add a new step after it.`);
  }
  assert.equal(new Set(migrations.map((m) => m[0])).size, migrations.length);
});
