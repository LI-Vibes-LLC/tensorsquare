// A page that brings what it shows, files a browser may keep, and answers that are not sent twice. Made-up data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync, readdirSync } from 'node:fs';
import { OPENING } from '../src/app.ts';
import { shop } from './square-parts.ts';

const parts = Object.keys(OPENING), all = Object.entries(OPENING).map(([t, q]) => `${t}=${encodeURIComponent(q)}`).join('&');
const first = (html: string) => { const m = /<script type="application\/json" id="first">([^<]*)<\/script>/.exec(html); return m ? JSON.parse(m[1]!) : null; };

test('the page holds everything its screens begin with, for a browser that is signed in and for no other', async (t) => {
  const { base, cookie, p } = await shop(t), evil = '</script><script>alert(1)</script><!--';
  p.settings.set({ ownerName: evil });
  const stranger = await fetch(base), theirs = await stranger.text();
  assert.equal(first(theirs), null);
  assert.ok(!theirs.includes('alert(1)') && !theirs.includes('"parts"'));
  const mine = await fetch(base, { headers: { cookie } }), html = await mine.text(), got = first(html);
  assert.equal(mine.headers.get('cache-control'), 'no-store', 'what is private is not kept by the browser');
  assert.equal(got.me.settings.ownerName, evil);
  assert.equal(html.split('<script').length, 3, 'no text can end the block and begin a script');
  // The two long lists that the first screen does not show are asked for a moment later.
  assert.deepEqual(Object.keys(got.parts), parts.filter((k) => k !== 'github' && k !== 'bank'));
  for (const [k, q] of Object.entries(OPENING)) if (k in got.parts) {
    const alone = await (await fetch(`${base}/api/${k}${q ? `?${q}` : ''}`, { headers: { cookie } })).json();
    assert.deepEqual(got.parts[k].data, alone, k);
  }
});

test('several parts come in one answer, what is the same is only said, and one that fails takes no other with it', async (t) => {
  const { base, cookie, p } = await shop(t), ask = async (q: string) => (await fetch(`${base}/api/several?${q}`, { headers: { cookie } })).json() as Promise<any>;
  const one = await ask(all), again = await ask(parts.map((k) => `${k}=${encodeURIComponent(`${OPENING[k as keyof typeof OPENING]}&was=${one[k].mark}`)}`).join('&'));
  assert.deepEqual(again, Object.fromEntries(parts.map((k) => [k, { same: true }])));
  p.settings.set({ ownerName: 'Someone else' });
  const third = await ask(`settings=${encodeURIComponent(`was=${one.settings.mark}`)}&blocks=${encodeURIComponent(`was=${one.blocks.mark}`)}`);
  assert.equal(third.settings.data.settings.ownerName, 'Someone else');
  assert.deepEqual(third.blocks, { same: true });
  const odd = await ask(`share=${encodeURIComponent('older=no')}&make=&constructor=&find=q&__proto__=x`);
  assert.deepEqual(Object.keys(odd), ['share', 'make']);
  assert.match(odd.share.error, /How many/);
  assert.ok(odd.make.data);
  assert.equal((await fetch(`${base}/api/several?${all}`)).status, 401);
});

test('a file under the name of its edition is kept for good, and any other way it is asked for again', async (t) => {
  const { base } = await shop(t), html = await (await fetch(base)).text(), at = /href="(\/w\/[0-9a-f]{12})\/app\.css"/.exec(html)![1]!;
  assert.ok(html.includes(`src="${at}/app.js"`));
  for (const f of readdirSync(new URL('../web', import.meta.url)).filter((x) => x.endsWith('.js'))) assert.ok(html.includes(`modulepreload" href="${at}/${f}"`), f);
  const kept = async (path: string, accept = 'br') => { const u = new URL(base); return new Promise<{ status: number; cache: string; enc: string | undefined; type: string; bytes: number }>((ok) => http.get({ host: u.hostname, port: u.port, path, headers: { 'accept-encoding': accept } }, (r) => { let n = 0; r.on('data', (c) => { n += c.length; }); r.on('end', () => ok({ status: r.statusCode!, cache: String(r.headers['cache-control']), enc: r.headers['content-encoding'], type: String(r.headers['content-type']), bytes: n })); })); };
  const js = await kept(`${at}/loop.js`), whole = readFileSync(new URL('../web/loop.js', import.meta.url)).length;
  assert.match(js.cache, /immutable/);
  assert.equal(js.enc, 'br');
  assert.ok(js.bytes < whole / 2.5, `${js.bytes} of ${whole}`);
  assert.deepEqual([(await kept(`${at}/loop.js`, 'identity')).enc, (await kept(`${at}/loop.js`, 'identity')).bytes], [undefined, whole]);
  const older = await kept(`${at}/loop.js`, 'gzip, deflate');
  assert.equal(older.enc, 'gzip', 'and the older way for whoever takes only that');
  assert.ok(older.bytes < whole / 2.2, `${older.bytes} of ${whole}`);
  assert.match((await kept(`${at}/inter.woff2`)).type, /woff2/);
  assert.equal((await kept('/w/000000000000/loop.js')).cache, 'no-cache', 'another edition: still an answer, but not for good');
  assert.equal((await kept('/loop.js')).cache, 'no-cache');
  for (const x of [`${at}/../package.json`, `${at}/..%2fpackage.json`, `${at}/`, `${at}/a/b.js`, '/w/x/loop.js']) assert.equal((await kept(x)).status, 404, x);
});

test('a page hears what changed between the moment it was made and the moment it listens', async (t) => {
  const { base, cookie, p } = await shop(t);
  await new Promise((ok) => setTimeout(ok, 120)); // what the start of this test did is still being told
  const at = first(await (await fetch(base, { headers: { cookie } })).text()).me.at as string;
  const heard = async (q: string) => { const r = await fetch(`${base}/api/events${q}`, { headers: { cookie } }), it = r.body!.getReader(); let s = ''; const end = Date.now() + 400; while (Date.now() < end && !s.includes('data:')) { const x = await Promise.race([it.read(), new Promise<null>((ok) => setTimeout(() => ok(null), 150))]); if (x?.value) s += Buffer.from(x.value).toString(); } void it.cancel(); return /data: (.*)/.exec(s)?.[1] ?? null; };
  assert.equal(await heard(`?since=${at}`), null, 'nothing happened');
  p.bus.emit('blocks');
  assert.deepEqual(JSON.parse((await heard(`?since=${at}`))!), ['blocks']);
  assert.deepEqual(JSON.parse((await heard('?since=other.3'))!).sort(), [...parts].sort(), 'from another run of the app: everything');
});
