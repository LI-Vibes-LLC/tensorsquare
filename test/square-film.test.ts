// A loop for a model test: a short film without sound, read box by box, emptied of notes, and put on the website under a neutral name. The films are the examples of the kit, recorded by Chrome.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { leaks, problems } from '../site-kit/shape.ts';
import { silent, wordsIn } from '../src/square/film.ts';
import { bench } from './model-parts.ts';
import { filesOf, LIVE } from './site-parts.ts';
import { until } from './square-parts.ts';

const HERE = new URL('../site-kit/examples/public/square/example-paper-boat/', import.meta.url), file = (n: string) => fs.readFileSync(new URL(n, HERE)), A = file('a-loop.mp4'), B = file('b-loop.mp4'), STILL = file('a-still.jpg').toString('base64');
const box = (type: string, body: Buffer | string) => { const b = Buffer.from(body as string), n = Buffer.alloc(4); n.writeUInt32BE(b.length + 8); return Buffer.concat([n, Buffer.from(type), b]); };
/** The same film with other letters in one place. */
const swap = (b: Buffer, from: string, to: string, at = 0) => { const x = Buffer.from(b), i = x.indexOf(from, at, 'latin1'); assert.ok(i >= 0); x.write(to, i, 'latin1'); return x; };
/** Where the film itself lies, by its boxes at the top. */
const tops = (b: Buffer) => { const out: string[] = []; for (let at = 0; at < b.length; at += b.readUInt32BE(at)) out.push(b.toString('latin1', at + 4, at + 8)); return out; };

test('a film keeps how to play it and nothing about its making, and every byte stays in its place', () => {
  const r = silent(A);
  assert.ok(Math.abs(r.secs - 4) < 0.3, String(r.secs));
  assert.deepEqual(r.film, A, 'one that was cleaned before is the same again');
  // A name in every place where a program writes one: a box of its own, beside the track, in the name of the track, and in the codec's 32 letters.
  const noted = Buffer.concat([A, box('uuid', 'made by Alder 5.6'), box('meta', 'Birch 6.3'), box('XYZ ', 'Alder')]), h = noted.indexOf('hdlr', 0, 'latin1'), c = noted.indexOf('avc1', noted.indexOf('stsd', 0, 'latin1'), 'latin1');
  noted.write('Alder', h + 4 + 24, 'latin1');
  noted.write('Birch 6.3', c + 4 + 43, 'latin1');
  const out = silent(noted);
  assert.ok(!/Alder|Birch|made by/.test(out.film.toString('latin1')));
  assert.deepEqual([out.film.length, out.film.subarray(0, A.length).equals(A), tops(out.film).slice(-3)], [noted.length, true, ['free', 'free', 'free']]);
  assert.equal(wordsIn(Buffer.from('\x00\x01made by Alder\x02xy\x00')), 'made by Alder');
});

test('sound, another codec, two films in one, something else and a cut-off file are refused', () => {
  const v = A.indexOf('vide', 0, 'latin1'), s = A.indexOf('stsd', 0, 'latin1');
  for (const [b, why] of [
    [swap(A, 'vide', 'soun', v), /sound track/], [swap(A, 'vide', 'text', v), /something else than one film/], [swap(A, 'avc1', 'hvc1', s), /MP4 with H\.264/], [swap(A, 'avc1', 'vp09', s), /H\.264/],
    [Buffer.from('<html>not a film</html>'), /not an MP4|cut off/], [Buffer.concat([box('free', ''), A]), /not an MP4/], [A.subarray(0, A.length - 40), /cut off/], [A.subarray(0, 60), /cut off/], [box('ftyp', 'isom'), /something else/], [Buffer.alloc(0), /something else/],
    [Buffer.concat([A.subarray(0, 36), Buffer.from('7fffffff', 'hex'), A.subarray(40)]), /cut off/],
  ] as [Buffer, RegExp][]) assert.throws(() => silent(b), why, b.toString('latin1', 0, 20));
  // Whatever stands in it, it ends: with a film, or with a sentence for the owner.
  for (let i = 0; i < 400; i++) {
    const b = Buffer.from(A);
    for (let k = 0; k < 4; k++) b[Math.floor(((i * 7919 + k * 104_729) % 9973) / 9973 * 1200)] = (i * 31 + k * 17) & 255;
    try { silent(b); } catch (e) { assert.equal((e as any).status, 415, String(e)); }
  }
});

/** A film made by hand, with one thing or another in it. */
const u32 = (...n: number[]) => { const b = Buffer.alloc(4 * n.length); n.forEach((x, i) => b.writeUInt32BE(x >>> 0, i * 4)); return b; }, none = Buffer.alloc(0);
const made = (o: Record<string, Buffer> = {}) => {
  const stsd = o.stsd ?? box('stsd', Buffer.concat([u32(0, 1), box('avc1', Buffer.concat([Buffer.alloc(78), o.codec ?? none])), o.behind ?? none])), url = box('url ', Buffer.concat([u32(0), o.path ?? none]));
  const trak = box('trak', Buffer.concat([box('tkhd', Buffer.concat([Buffer.alloc(84), o.track ?? none])), box('mdia', Buffer.concat([box('mdhd', u32(0, 0, 0, 1000, 5000, 0)), o.hdlr ?? box('hdlr', Buffer.concat([u32(0, 0), Buffer.from('vide'), Buffer.alloc(13)])), box('minf', Buffer.concat([box('dinf', box('dref', Buffer.concat([u32(0, 1), url]))), box('stbl', Buffer.concat([stsd, o.table ?? none]))]))]))]));
  return Buffer.concat([box('ftyp', o.kind ?? 'isom\0\0\x02\0isom'), box('moov', Buffer.concat([box('mvhd', o.head ?? Buffer.alloc(100)), trak, o.more ?? none])), box('mdat', o.mdat ?? 'x')]);
};
test('a note is emptied wherever it can stand, and a film that hides a second track or its codec is refused', () => {
  const say = Buffer.from('GPS +48.1 Alder'), head = Buffer.alloc(100);
  head.write('GPS +48.1 Alder', 72 + 4, 'latin1');
  for (const [where, o] of Object.entries({ 'inside the codec': { codec: box('uuid', say) }, 'a colour profile': { codec: box('colr', Buffer.concat([Buffer.from('prof'), say])) }, 'rubble behind the codec': { codec: say }, 'behind the codec': { behind: say }, 'where it lay on the computer': { path: say }, 'its kind': { kind: Buffer.concat([Buffer.from('isom\0\0\x02\0'), say]) }, 'spare room at the top': { head }, 'spare room of the track': { track: say }, 'which pictures need others': { table: box('sdtp', say) }, 'a box in a wrong place': { more: box('trun', Buffer.concat([u32(0, 0), say])) } } as Record<string, Record<string, Buffer>>)) {
    const b = made(o), r = silent(b);
    assert.deepEqual([/GPS|48\.1|Alder/.test(r.film.toString('latin1')), r.film.length, r.secs], [false, b.length, 5], where);
    assert.deepEqual(silent(r.film).film, r.film, `${where}: clean stays clean`);
  }
  // What a player needs to know stays.
  const colr = box('colr', Buffer.concat([Buffer.from('nclx'), Buffer.from('00010001000100', 'hex')])), avcC = box('avcC', Buffer.from('014d0028ffe1', 'hex'));
  assert.ok(silent(made({ codec: Buffer.concat([avcC, colr]) })).film.includes(Buffer.concat([avcC, colr])));
  for (const o of [{ stsd: none }, { hdlr: none }, { more: box('trak', box('mdia', box('mdhd', u32(0, 0, 0, 1000, 5000, 0)))) }, { more: box('trak', box('mdia', box('minf', box('stbl', box('stsd', Buffer.concat([u32(0, 1), box('mp4a', Buffer.alloc(80))])))))) }] as Record<string, Buffer>[]) assert.throws(() => silent(made(o)), /something else than one film|H\.264/);
});
test('a name of two or three signs is looked for beside the pictures, not in them, and a made-up film stops nobody', async (t) => {
  const s = await bench(t), x = await s.ready({ models: [{ name: 'o3', agent: 'claudeAgent', model: 'alder-5-6' }, { name: 'Birch 6.3', agent: 'codex', model: 'birch-6-3' }] }), m = A.indexOf('mdat', 0, 'latin1');
  const send = async (film: Buffer) => { const y = await s.one(x.id); return s.post('tests/loop', { id: y.id, rev: y.rev, on: 'A', alt: 'A boat', film: film.toString('base64'), still: STILL }); }, named = (w: string) => { const b = Buffer.from(A); b.write(w, m + 40, 'latin1'); return b; };
  assert.equal((await send(named('xq; o3 ;qx'))).status, 200, 'two million made small bytes hold every short word');
  assert.match((await send(named(' birch 6.3 '))).error, /names one of the two/);
  // Beside the pictures it is a name. Nothing there is left to hold one, so this only asks for the words of both parts.
  const r = silent(Buffer.concat([A, box('mdat', '  inside  ')]));
  assert.deepEqual([wordsIn(r.drawn).includes('inside'), wordsIn(r.rest).includes('inside'), r.drawn.length + r.rest.length > A.length], [true, false, true]);
  // As many "<" as fit: read once, not once for each of them.
  const t0 = Date.now(), big = Buffer.concat([A, box('mdat', '<'.repeat(1_600_000))]);
  assert.equal((await send(big)).status, 200);
  assert.deepEqual(leaks({ id: 't', state: 'open' } as any, { v: 1, t: { A: 'Alder 5.6', B: 'Birch 6.3' } } as any, { it: '<'.repeat(400_000), tag: 'Alder <b>5.6</b> <' }).length, 1);
  assert.ok(Date.now() - t0 < 5000, `${Date.now() - t0} ms`);
});

/** A film, a canvas and a recorder on a clock of their own, so that twelve seconds are over at once. `speed`: how fast the film really plays. */
function studio(t: any, o: { length?: number; says?: number; speed?: (at: number) => number; size?: number; types?: RegExp; each?: (video: any, now: number) => void } = {}) {
  const g = globalThis as any, length = o.length ?? 30, log: string[] = [];
  let now = 0, at = 0, coming = 0;
  const video = new (class extends EventTarget {
    videoWidth = 640; videoHeight = 360; duration = o.says ?? length; muted = false; playbackRate = 2; paused = true; seeking = false;
    get ended() { return at >= length; }
    get currentTime() { return this.seeking ? coming : at; }
    set currentTime(v: number) { coming = v; this.seeking = true; setTimeout(() => { at = v; this.seeking = false; this.dispatchEvent(new Event('seeked')); }, 2); }
    pause() { this.paused = true; }
    async play() { this.paused = false; }
    requestVideoFrameCallback(f: () => void) { setTimeout(f, 1); }
  })();
  g.document = { hidden: false, createElement: () => ({ width: 0, height: 0, getContext: () => ({ drawImage: () => log.push(video.seeking ? 'the old place' : at.toFixed(1)) }), toBlob: (f: any) => { log.push(`still ${log.at(-1)}`); f(new Blob(['still'])); }, captureStream: () => ({}) }) };
  g.window = { MediaRecorder: { isTypeSupported: (x: string) => (o.types ?? /avc1/).test(x) } };
  g.MediaRecorder = class { state = 'inactive'; ondataavailable: any; onstop: any; start() { this.state = 'recording'; log.push('rec'); } stop() { this.state = 'inactive'; log.push('stop'); setTimeout(() => { this.ondataavailable({ data: new Blob([Buffer.alloc(o.size ?? 1000)]) }); this.onstop(); }); } };
  t.mock.method(performance, 'now', () => now);
  t.mock.method(g, 'setInterval', (f: () => void) => { const c = { on: true }, go = () => { if (!c.on) return; now += 1000 / 30; if (!video.paused && !video.seeking) at = Math.min(length, at + (o.speed?.(at) ?? 1) / 30); o.each?.(video, now); f(); setImmediate(go); }; setImmediate(go); return c; });
  t.mock.method(g, 'clearInterval', (c: any) => { if (c) c.on = false; });
  t.after(() => { delete g.document; delete g.window; delete g.MediaRecorder; });
  return { video, log, clock: () => now / 1000 };
}
const filmJs = () => import(new URL('../web/film.js', import.meta.url).href) as Promise<any>;
test('making a loop: closed is closed, it begins with the picture it stood at, and the film stands there again afterwards', async (t) => {
  const { cut } = await filmJs();
  // Closed at two thirds: it ends right there, and nobody gets a film.
  await t.test('closed', async (t) => {
    const left = new AbortController(), s = studio(t, { each: (_, now) => { if (now > 8000) left.abort(); } });
    s.video.currentTime = 2;
    await assert.rejects(cut(s.video, null, () => undefined, left.signal), (e) => e === left.signal.reason);
    assert.deepEqual([s.clock() < 8.1, s.log.at(-1), s.video.paused, s.video.currentTime], [true, 'stop', true, 2]);
  });
  await t.test('closed while it still looks for the place', async (t) => {
    const left = new AbortController(), s = studio(t);
    s.video.currentTime = 2;
    left.abort();
    await assert.rejects(cut(s.video, null, () => undefined, left.signal));
    assert.ok(!s.log.includes('rec'));
  });
  // The owner jumped and pressed at once. The still waits for the place, also the second time, when it came out too large.
  await t.test('the still', async (t) => {
    const s = studio(t);
    s.video.currentTime = 13;
    const r = await cut(s.video, { shape: { w: 180, h: 360 }, middle: 1 }, () => undefined);
    assert.deepEqual([s.log.slice(0, 3), s.log.includes('the old place'), s.video.currentTime, Math.round(r.secs), await r.still.text(), s.video.playbackRate], [['13.0', 'still 13.0', 'rec'], false, 13, 12, 'still', 1]);
  });
  await t.test('too large', async (t) => {
    const s = studio(t, { size: 2_000_001 });
    s.video.currentTime = 5;
    await assert.rejects(cut(s.video, null), /larger than 2 MB/);
    assert.deepEqual([s.log.filter((x) => x === 'rec').length, s.log.filter((x) => x.startsWith('still')), s.log.includes('the old place'), s.video.currentTime], [2, ['still 5.0'], false, 5]);
  });
  // It stopped, or the computer is busy: a loop that stands still is none.
  for (const [name, o] of Object.entries({ 'stands after a second': { length: 4, speed: (at: number) => +(at < 1) }, 'too slow': { speed: () => 0.7 }, 'the tab went to the back': { each: (_: any, now: number) => { if (now > 1000) (globalThis as any).document.hidden = true; } } })) await t.test(name, async (t) => { await assert.rejects(cut(studio(t, o).video, null), /stopped or ran slowly/); });
  await t.test('a little slow', async (t) => { assert.equal(Math.round((await cut(studio(t, { speed: () => 0.9 }).video, null)).secs), 12); });
  // A recording of the screen often does not say how long it is. It ends where the film ends.
  await t.test('no length', async (t) => { const s = studio(t, { length: 7, says: Infinity }); assert.equal(Math.round((await cut(s.video, null)).secs), 7); });
  await t.test('no length, and short', async (t) => { await assert.rejects(cut(studio(t, { length: 2, says: Infinity }).video, null), /at least 3 seconds/); });
  // One that only says "MP4" would record a kind that is refused afterwards.
  await t.test('another MP4', async (t) => { const s = studio(t, { types: /^video\/mp4$/ }); await assert.rejects(cut(s.video, null), /cannot save MP4/); assert.ok(!s.log.includes('rec')); });
});

test('the cut: as the site wants it, with the middle the owner chose, even numbers, and never larger than it was', async (t) => {
  const { piece } = await import(new URL('../web/film.js', import.meta.url).href) as any, A5 = { w: 576, h: 720 }, B2 = { w: 360, h: 720 };
  assert.deepEqual(piece(1920, 1080, A5, 0), { x: 0, y: 0, w: 864, h: 1080, out: [576, 720], moves: 'x' });
  assert.deepEqual(piece(1920, 1080, B2, 1), { x: 1380, y: 0, w: 540, h: 1080, out: [360, 720], moves: 'x' });
  assert.deepEqual(piece(1080, 1920, A5), { x: 0, y: 285, w: 1080, h: 1350, out: [576, 720], moves: 'y' });
  assert.deepEqual([piece(640, 360, B2).out, piece(1920, 1080, null).out, piece(1920, 1080, null).moves, piece(720, 720, { w: 720, h: 720 }).moves], [[180, 360], [960, 540], null, null]);
  for (const [w, h] of [[1919, 1079], [853, 480], [101, 777]]) for (const s of [A5, B2, null]) for (const m of [0, 0.37, 1]) { const p = piece(w, h, s, m); assert.ok(p.out.every((n: number) => n % 2 === 0) && p.x >= 0 && p.y >= 0 && p.x + p.w <= w! + 1e-6 && p.y + p.h <= h! + 1e-6, JSON.stringify([w, h, s, m, p])); }
  // The site says so itself, on a preview before the live one knows it. Another site does not inherit it.
  const { p, site, get, connect, make, go } = await bench(t), cuts = { A: A5, B: B2 };
  assert.equal((await get('site')).site.loops, null);
  const now = async () => (await get('site')).site.loops, y = await make('article'), real = p.site.fetch;
  site.loops = cuts;
  await go('send', y.id, 'preview');
  assert.deepEqual(await now(), cuts);
  site.loops = null;
  await p.site.look();
  assert.equal(await now(), null, 'the live site asks for nothing any more');
  // One that does not fit is no reason to stop publishing, and the other one still counts.
  for (const [odd, left] of [[{ A: { w: 90, h: 720 }, B: B2 }, { B: B2 }], [{ ...cuts, both: A5 }, cuts], [{ A: { ...A5, fit: 'x'.repeat(99) } }, { A: A5 }], [[1], null], ['x', null], [{ A: null, B: 'x' }, {}]] as [any, any][]) {
    site.loops = odd;
    await p.site.look();
    const z = (await get('site')).site;
    assert.deepEqual([z.speaks, z.loops], [true, left], JSON.stringify(odd));
  }
  // The old address answers when the new one is there already.
  let open = () => undefined as void, held = false;
  const wait = new Promise<void>((ok) => (open = ok));
  site.loops = cuts;
  await p.site.look();
  p.site.fetch = async (u: string, o: any) => { if (u !== `${LIVE}/square.json` || held) return real(u, o); held = true; const r = await real(u, o); await wait; return r; };
  const late = p.site.look();
  await until(() => held);
  site.loops = null;
  assert.equal((await connect({ address: 'https://other.example', key: '' })).status, 200);
  open();
  await late;
  assert.equal(await now(), null, 'another site does not inherit it');
});

test('a loop goes to the website with its still, a new one takes its place, and nothing is left behind', async (t) => {
  const { p, post, one, draft, done, reply, words, up, hub, base, cookie, errors } = await bench(t);
  let x = await draft();
  x = await post('tests/start', { id: x.id, rev: x.rev });
  await done(4);
  await done(5);
  await reply(/Describe a model test/, words());
  x = await one(x.id);
  const send = (on: string, film: Buffer, more: object = {}) => post('tests/loop', { id: x.id, rev: x.rev, on, alt: 'A boat', film: film.toString('base64'), still: STILL, ...more }), kept = () => p.db.all('SELECT name FROM files ORDER BY name').map((f: any) => f.name);
  for (const [r, why] of [[await send('C', A), /Whose/], [await send('both', A), /Whose/], [await send('A', swap(A, 'vide', 'soun')), /sound/], [await send('A', A, { still: 'eA==' }), /PNG or a JPEG/], [await send('A', A, { rev: 1 }), /changed since/], [await send('A', Buffer.concat([A, box('free', Buffer.alloc(2_000_000))])), /2 MB at most/], [await send('A', A, { alt: '' }), /What it shows/]] as [any, RegExp][]) assert.match(r.error, why);
  // A name inside the film itself, where nothing can be emptied.
  const m = A.indexOf('mdat', 0, 'latin1'), named = Buffer.from(A);
  named.write('  Alder 5.6  ', m + 40, 'latin1');
  assert.match((await send('A', named)).error, /The file itself names one/);
  assert.deepEqual(kept(), [], 'nothing of what was refused is kept');
  x = await send('A', A);
  assert.deepEqual([x.status, x.media.length, x.media[0].secs, x.missing.length], [200, 1, 4, 1], x.error);
  const played = await fetch(`${base}/files/${x.media[0].value}`, { headers: { cookie, range: 'bytes=0-9' } });
  assert.deepEqual([played.status, played.headers.get('content-type')], [206, 'video/mp4']);
  x = await send('B', A);
  x = await send('B', B, { alt: 'Another boat' });
  assert.deepEqual([x.status, x.media.map((y: any) => [y.on, y.alt]), kept()], [200, [['A', 'A boat'], ['B', 'Another boat']], ['loop.mp4', 'loop.mp4', 'still.jpg', 'still.jpg']], x.error);
  await up(x);
  const f = filesOf(hub, 'main') as any, e = f['tests/a-page-with-buttons.json'].entries, at = '/square/a-page-with-buttons';
  assert.deepEqual([e.map((y: any) => [y.still, y.loop, y.media.length]), problems(f)], [[[`${at}/a-still.jpg`, `${at}/a-loop.mp4`, 0], [`${at}/b-still.jpg`, `${at}/b-loop.mp4`, 0]], []]);
  assert.ok(hub.blobs.get(hub.at('main').get(`public${at}/b-loop.mp4`)).equals(silent(B).film));
  assert.match((await one(x.id)).site.picture ?? '', /\.jpg$/, 'the card on the website’s page shows the still');
  // The disk is full halfway: what was written already goes again.
  x = await one(x.id);
  const save = p.files.save.bind(p.files), before = kept();
  let n = 0;
  p.files.save = (...a: any[]) => { if (++n === 2) throw new Error('No space'); return save(...a); };
  assert.equal((await send('A', B)).status, 500);
  p.files.save = save;
  assert.match(errors.splice(0).join(), /No space/);
  assert.deepEqual([kept(), (await one(x.id)).media.length], [before, 2]);
  // Taken away: its files go here, and from the site with the next version.
  x = await one(x.id);
  x = await post('tests/unshow', { id: x.id, rev: x.rev, n: 0 });
  assert.equal(p.db.all("SELECT 1 x FROM files WHERE owner LIKE 'pic_%'").length, 2);
});
