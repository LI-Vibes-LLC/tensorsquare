// The owner's website: a page goes to a preview, then live, then back, and what visitors wrote comes in. GitHub and the site are stand-ins in memory; the mailbox is the one from the kit. Made-up data only.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { alias } from '../site-kit/shape.ts';
import { answer } from '../site-kit/try.ts';
import { ScreenBus } from '../src/app.ts';
import { keyPath, restoreBackup, runBackup } from '../src/backup.ts';
import { build } from '../src/main.ts';
import { scrub } from '../src/square/scrub.ts';
import { squareTools } from '../src/tools.ts';
import { FILE, LIVE, PREVIEW, REPO, TOKEN, built, png, web } from './site-parts.ts';
import { KEY, nap, shop, until } from './square-parts.ts';

const gitName = (type: string, b: Buffer) => createHash('sha1').update(`${type} ${b.length}\0`).update(b).digest('hex');
const PAGE = (x: { slug: string }) => `${FILE}/${x.slug}.json`;

test('a website is connected with a key of its own that can write there and opens nothing else', async (t) => {
  const { hub, connect, get, p, base, site } = await web(t, { connect: false });
  assert.deepEqual(await get('site'), { site: null, items: [], board: false });
  for (const [x, why] of [[{ repo: 'site' }, /owner\/name/], [{ address: 'http://site.example' }, /https/], [{ address: `${LIVE}/blog` }, /only the address/], [{ preview: LIVE }, /\{branch\}/], [{ key: `ghp_${'a'.repeat(30)}` }, /fine-grained/], [{ repo: 'example/other' }, /does not reach/], [{ key: `github_pat_${'b'.repeat(30)}` }, /does not take that key/]] as const) {
    const r = await connect(x);
    assert.ok(r.status >= 400, JSON.stringify(x));
    assert.match(r.error, why);
  }
  hub.others = [{ full_name: 'example/diary', private: true }, { full_name: 'example/open', private: false }];
  const wide = await connect();
  assert.equal(wide.status, 409);
  assert.match(wide.error, /also opens another private repository \(example\/diary\).*pick example\/site alone/);
  hub.others = [];
  hub.mayWrite = false;
  assert.match((await connect()).error, /can read the repository and not write/);
  hub.mayWrite = true;
  hub.before = (m, q) => (q === '/user/repos' ? new Response('{}', { status: 403 }) : undefined);
  assert.match((await connect()).error, /did not say what else/);
  hub.before = () => undefined;
  assert.deepEqual([p.secrets.get('site-github'), p.db.get('SELECT 1 x FROM site')], [null, undefined], 'nothing was kept');
  assert.equal((await connect({ preview: 'my-site' })).status, 200);
  assert.equal((await get('site')).site.preview, 'https://{branch}.my-site.pages.dev');
  assert.equal((await connect({ key: '' })).status, 200, 'an empty box keeps the key that is there');
  const now = await get('site');
  assert.deepEqual(now.site, { repo: REPO, address: LIVE, preview: PREVIEW, main: 'main', hasKey: true, mailKey: 'none', speaks: true, mailAt: null, signups: null, loops: null, trouble: null, troubleAt: null });
  assert.ok(!JSON.stringify([now, await get('settings')]).includes(TOKEN) && !JSON.stringify(p.db.all('SELECT * FROM site')).includes(TOKEN), 'the key is never shown and not in the database');
  assert.equal(p.secrets.get('github'), null, 'and the reading key is another one');
  assert.deepEqual(hub.log(), ['The site'], 'connecting changes nothing there');
  assert.equal((await fetch(`${base}/api/site`)).status, 401);
  for (const x of ['connect', 'mailkey', 'page', 'edit', 'send', 'publish', 'back', 'drop', 'collect', 'disconnect']) assert.equal((await fetch(`${base}/api/site/${x}`, { method: 'POST', headers: { origin: base, 'content-type': 'application/json' }, body: '{}' })).status, 401, x);
  assert.ok(squareTools(p).every((x) => !/site|website|publish/i.test(x.name)), 'no agent and no bot has a tool for it');
  site.up = false;
  assert.equal((await connect()).status, 200);
  assert.equal((await get('site')).site.speaks, false);
});

test('a page goes to its preview, live when the owner says so, and back to nothing', async (t) => {
  const { hub, site, item, make, go, press, post, piece, get } = await web(t) as any;
  void piece;
  site.path = true;
  const x = await make('article');
  assert.deepEqual([x.state, x.title, x.slug, x.section, x.rev, x.summary, x.can], ['draft', 'A single receipt for each sale', 'a-single-receipt-for-each-sale', 'news', 1, 'The shop sends a single receipt now. It used to send more.', ['send', 'edit', 'drop']]);
  assert.match((await press('publish', x.id)).error, /Look at its preview first/);
  assert.match((await press('back', x.id)).error, /not on your site/);
  assert.equal((await post('site/send', { id: x.id })).status, 400);
  assert.equal((await post('site/send', { id: x.id, rev: 7 })).status, 409);
  const seen = await go('send', x.id, 'preview');
  assert.deepEqual([seen.previewUrl, seen.url, seen.onSite, seen.can], [`https://square-a-single-receipt-for.site.example/news/${x.id}`, null, null, ['publish', 'edit', 'drop']]);
  assert.deepEqual(hub.log(), ['The site'], 'the preview is not the site');
  assert.deepEqual(hub.log(`square/${x.slug}`), [`Square: A single receipt for each sale [${x.id} r1]`, 'The site']);
  hub.push('main', { 'README.md': 'New' }, 'Somebody works on the site');
  const live = await go('publish', x.id, 'live');
  assert.deepEqual([live.url, live.onSite, live.previewUrl, live.can], [`${LIVE}/news/${x.id}`, 1, null, ['edit', 'back']]);
  assert.ok(live.publishedAt > Date.now() - 60_000);
  assert.deepEqual(hub.log(), [`Square: A single receipt for each sale [${x.id} r1]`, 'Somebody works on the site', 'The site']);
  assert.deepEqual(Object.keys(hub.files()).sort(), ['README.md', 'package.json', PAGE(x), 'src/pages/index.astro'], 'one file more, and every other one as it was');
  const file = JSON.parse(hub.files()[PAGE(x)]);
  assert.deepEqual({ ...file, published: 0 }, { v: 1, kind: 'page', id: x.id, slug: x.slug, rev: 1, title: 'A single receipt for each sale', published: 0, summary: x.summary, markdown: 'The shop sends a single receipt now. It used to send more.\n\n## Why\n\nSome timers ran at once.', media: [], section: 'news' });
  await until(() => !hub.refs.has(`square/${x.slug}`));
  assert.match((await press('drop', x.id)).error, /Take it back first/);
  assert.match((await press('send', x.id)).error, /on your site already/);
  const back = await go('back', x.id, 'back');
  assert.deepEqual([back.url, back.onSite, back.publishedAt, back.can], [null, null, null, ['send', 'edit', 'drop']]);
  assert.ok(!(PAGE(x) in hub.files()) && 'README.md' in hub.files());
  assert.equal(hub.log()[0], `Square: take back A single receipt for each sale [${x.id} r1 back]`);
  assert.equal((await press('drop', x.id)).gone, true);
  assert.deepEqual((await get('site')).items, []);
  assert.equal(item(x.id), undefined);
});

test('a change is a new version: the old one stays up until the new one is published, and comes back when that is taken back', async (t) => {
  const { hub, item, live, go, press } = await web(t), x = await live(), first = hub.files()[PAGE(x)];
  const r = await press('edit', x.id, { title: 'Just a receipt', slug: 'just-a-receipt', summary: 'A new line.', section: 'news' });
  assert.deepEqual([r.rev, r.state, r.onSite, r.url], [2, 'draft', 1, LIVE]);
  assert.equal(hub.files()[PAGE(x)], first);
  assert.equal((await press('edit', x.id, { title: 'Just a receipt' })).rev, 2, 'the same words are no new version');
  assert.equal((await press('drop', x.id)).gone, false);
  assert.deepEqual([item(x.id).title, item(x.id).state, item(x.id).rev], ['A single receipt', 'live', 3], 'the change goes, the page stays');
  await press('edit', x.id, { title: 'Just a receipt', slug: 'just-a-receipt' });
  await go('send', x.id, 'preview');
  await go('publish', x.id, 'live');
  assert.ok(!(PAGE(x) in hub.files()), 'the old address is gone');
  assert.deepEqual([JSON.parse(hub.files()[`${FILE}/just-a-receipt.json`]!).rev, item(x.id).publishedAt], [4, x.publishedAt], 'and the day it came out stays');
  const back = await go('back', x.id, 'back');
  assert.deepEqual([back.onSite, back.title, back.can], [1, 'Just a receipt', ['send', 'edit', 'back', 'drop']]);
  assert.equal(hub.files()[PAGE(x)], first, 'letter for letter');
  assert.ok(!(`${FILE}/just-a-receipt.json` in hub.files()));
  assert.equal((await go('back', x.id, 'back')).onSite, null);
  assert.ok(!Object.keys(hub.files()).some((f) => f.startsWith('src/data/square/')));
});

test('a graphic brings its picture, a film is a link, and plain words stay plain', async (t) => {
  const { hub, live, make, post, draft, press, go, item, p, connect } = await web(t);
  const d = draft('graphic');
  assert.match((await post('site/page', { piece: d.id, rev: d.rev })).error, /picture did not come along/);
  assert.equal((await post('site/page', { piece: d.id, rev: d.rev, picture: Buffer.from('<svg onload=x>'.repeat(4)).toString('base64') })).status, 415);
  assert.equal((await post('site/page', { piece: d.id, rev: 'old', picture: png(0) })).status, 409);
  const x = await live('graphic'), at = `public/square/${x.slug}/picture.png`;
  assert.equal(hub.blobs.get(hub.at('main').get(at)!)!.toString('base64'), png(0));
  assert.deepEqual(JSON.parse(hub.files()[PAGE(x)]!).media, [{ type: 'image', src: `/square/${x.slug}/picture.png`, alt: 'A drawing of a receipt.' }]);
  assert.ok(x.picture && p.files.open(x.picture));
  // Another copy of the Square finds it there, picture and all, and can go on with it.
  p.db.run('DELETE FROM site_items');
  await connect({ key: '' });
  assert.deepEqual([item(x.id).state, item(x.id).onSite, item(x.id).piece, item(x.id).publishedAt], ['live', 1, null, Math.floor(x.publishedAt / 1000) * 1000]);
  await press('edit', x.id, { slug: 'moved' });
  await go('send', x.id, 'preview');
  await go('publish', x.id, 'live');
  assert.deepEqual(Object.keys(hub.files()).filter((f) => f.includes('square/')).sort(), ['public/square/moved/picture.png', `${FILE}/moved.json`], 'it moves along');
  await go('back', x.id, 'back');
  assert.ok(hub.at('main').has(at));
  await go('back', x.id, 'back');
  await press('drop', x.id);
  const z = draft('graphic', { title: 'Another drawing' }), one = await post('site/page', { piece: z.id, rev: z.rev, picture: png(1) });
  await press('edit', one.id, { title: 'My own title' });
  const two = await post('site/page', { piece: z.id, rev: z.rev, picture: png(2) });
  assert.deepEqual([two.id, two.rev, two.title, p.files.open(two.picture).row.bytes > 0], [one.id, 3, 'My own title', true], 'a new picture is a new version of the same page');
  assert.equal((await post('site/page', { piece: z.id, rev: z.rev, picture: png(2) })).rev, 3);
  assert.equal(p.db.get('SELECT COUNT(*) n FROM files WHERE owner = ?', one.id)!.n, 1, 'and the old one is not kept');
  await press('drop', one.id);
  assert.equal(p.db.get('SELECT COUNT(*) n FROM files WHERE owner = ?', one.id)!.n, 0, 'and nothing is left lying here');
  const film = draft('video');
  p.db.run(`UPDATE pieces SET status = 'posted', posted_url = 'https://x.com/example/status/1234567' WHERE id = ?`, film.id);
  assert.match((await post('site/page', { piece: film.id })).error, /YouTube first/);
  p.db.run(`UPDATE pieces SET posted_url = 'https://youtu.be/abc123def45' WHERE id = ?`, film.id);
  assert.equal((await post('site/page', { piece: film.id })).status, 200);
  const plain = await make('post', { title: 'Signs', text: '# not a title\n* not a list\nSee [this] and _that_.\n\n- Not a list <b>' });
  await go('send', plain.id, 'preview');
  assert.equal(JSON.parse(hub.files(`square/${plain.slug}`)[PAGE(plain)]!).markdown, '\\# not a title  \n\\* not a list  \nSee \\[this\\] and \\_that\\_.\n\n\\- Not a list &lt;b\\>');
  assert.equal(item(plain.id).state, 'preview');
});

test('what may not be posted may not go to the site either, and it is asked again each time', async (t) => {
  const { p, hub, make, draft, press, post, go, item, at } = await web(t), closed = () => p.bank.updateProject(KEY, { shareable: false }), open = () => p.bank.updateProject(KEY, { shareable: true });
  const loose = p.share.fromAgent('post', { title: 'Loose', text: 'We saved 900 hours.', sources: [], guessed: [], material: [] }, { actor: 'conn:agent', name: 'Agent' }, KEY);
  assert.match((await post('site/page', { piece: loose.id })).error, /Check these numbers first: 900/);
  const d = draft();
  closed();
  assert.match((await post('site/page', { piece: d.id })).error, /closed to drafts/);
  open();
  const x = await make('post', { title: 'Another', text: 'Another receipt story.' });
  for (const [spoil, mend, why] of [
    [closed, open, /closed to drafts/],
    [() => p.settings.set({ neverSay: 'receipt story' }), () => p.settings.set({ neverSay: '' }), /never-say list/],
    [() => press('edit', x.id, { summary: 'It saved us 40 hours.' }), () => press('edit', x.id, { summary: 'It saved us hours.' }), /numbers in the title and the summary: 40/],
    [() => press('edit', x.id, { summary: `The key is ${'sk-ant-api03-'}${'Ab1'.repeat(12)}` }), () => press('edit', x.id, { summary: 'Fine.' }), /looks like a key/],
  ] as const) {
    await spoil();
    const r = await press('send', x.id);
    assert.equal(r.status, 409);
    assert.match(r.error, why);
    await mend();
  }
  assert.deepEqual(hub.moves, [], 'nothing left');
  await go('send', x.id, 'preview');
  closed();
  assert.match((await press('publish', x.id)).error, /closed to drafts/);
  assert.equal(item(x.id).state, 'preview');
  open();
  // It is closed after the press and before the last moment.
  hub.before = (m, q) => void (m === 'POST' && q.endsWith('/git/commits') && closed());
  assert.equal((await press('publish', x.id)).status, 200);
  await at(x.id, 'failed');
  assert.match(item(x.id).error, /closed to drafts/);
  assert.deepEqual(hub.log(), ['The site']);
  hub.before = () => undefined;
  open();
  const piece = p.share.get(item(x.id).piece);
  p.share.edit(piece.id, { text: 'Another receipt story, told better.' }, piece.rev);
  assert.equal(item(x.id).stale, true);
  assert.match((await press('publish', x.id)).error, /changed since this preview/);
  await go('send', x.id, 'preview');
  assert.match(hub.files(`square/${x.slug}`)[PAGE(x)]!, /told better/);
  await go('publish', x.id, 'live');
  assert.match(hub.files()[PAGE(x)]!, /told better/);
  // The draft is gone, and the page made from it is asked the same.
  const alone = await make('post', { title: 'Alone', text: 'A quiet story.' });
  p.share.bin(alone.piece.id);
  closed();
  assert.match((await press('send', alone.id)).error, /closed to drafts/);
  open();
  p.settings.set({ neverSay: 'quiet' });
  assert.match((await press('send', alone.id)).error, /never-say list/);
  p.settings.set({ neverSay: '' });
  await go('send', alone.id, 'preview');
  // Long names of branches are cut short where previews are made, so two pages could share one.
  const long = await make('post', { title: 'A very long title about receipts in the morning', text: 'A morning story.' }), next = await make('post', { title: 'A very long title about receipts in the evening', text: 'An evening story.' });
  assert.notEqual(alias(`square/${long.slug}`), alias(`square/${next.slug}`));
  assert.match((await press('edit', next.id, { slug: `${long.slug}-again` })).error, /begins the same/);
  const html = await make('article', { headline: 'Tags', markdown: '# Tags\n\nSome <script>alert()</script> words.' });
  assert.match((await press('send', html.id)).error, /would not take it.*HTML/);
});

test('an answer from GitHub that got lost is never a second commit', async (t) => {
  const { p, hub, make, go, press, at, item } = await web(t), lose = (what: (m: string, q: string) => boolean) => { let n = 0; hub.after = (m, q) => (what(m, q) && !n++ ? new Error('gone') : undefined); };
  for (const [name, hit] of [['the new branch', (m: string, q: string) => m === 'POST' && q.endsWith('/git/refs')], ['the commit', (m: string, q: string) => m === 'POST' && q.endsWith('/git/commits')], ['a blob', (m: string, q: string) => m === 'POST' && q.endsWith('/git/blobs')]] as const) {
    const x = await make('post', { title: name, text: `A story about ${name}.` });
    lose(hit);
    await go('send', x.id, 'preview');
    assert.equal(hub.log(`square/${x.slug}`).length, hub.log().length + 1, name);
    lose((m, q) => m === 'PATCH' && q.endsWith('/heads/main'));
    const was = hub.log().length;
    await go('publish', x.id, 'live');
    assert.equal(hub.log().length, was + 1, `${name}: one commit on main`);
    lose((m, q) => m === 'PATCH' && q.endsWith('/heads/main'));
    await go('back', x.id, 'back');
    assert.equal(hub.log().length, was + 2, `${name}: and one to take it back`);
  }
  // It arrived, the answer got lost, and somebody pushed before it was looked at again.
  const x = await make('post', { title: 'Late', text: 'A late story.' });
  await go('send', x.id, 'preview');
  let n = 0;
  hub.after = (m, q) => {
    if (m !== 'PATCH' || !q.endsWith('/heads/main') || n++) return;
    hub.push('main', { 'late.txt': 'x' });
    return new Error('gone');
  };
  const was = hub.log().length;
  await go('publish', x.id, 'live');
  assert.equal(hub.log().length, was + 2);
  // Nobody knows whether it arrived, and the owner throws it away. It did, so it is found again.
  const y = await make('post', { title: 'Unsure', text: 'An unsure story.' });
  await go('send', y.id, 'preview');
  hub.after = (m, q) => (m === 'PATCH' && q.endsWith('/heads/main') ? new Error('gone') : undefined);
  hub.before = (m) => (m === 'GET' && hub.log()[0]!.includes(y.id) ? new Response('{"message":"You have exceeded a secondary rate limit"}', { status: 403 }) : undefined);
  await press('publish', y.id);
  await until(() => hub.log()[0]!.includes(y.id));
  p.db.run('UPDATE site_items SET since = since - 960000 WHERE id = ?', y.id);
  await at(y.id, 'failed');
  assert.match(item(y.id).error, /nobody knows whether it arrived/);
  assert.equal((await press('drop', y.id)).gone, true);
  hub.after = hub.before = () => undefined;
  await p.site.tick();
  assert.deepEqual([item(y.id).state, item(y.id).title, item(y.id).onSite], ['live', 'Unsure', 1]);
  // GitHub is away for longer than anybody waits.
  hub.after = () => undefined;
  hub.before = () => new Response('{}', { status: 502 });
  await press('back', x.id);
  await nap(60);
  assert.equal(item(x.id).state, 'leaving', 'no answer is not a no');
  hub.before = () => undefined;
  await at(x.id, 'back');
});

test('main that moves is followed and never overwritten, and somebody else’s change stops it', async (t) => {
  const { hub, make, go, press, at, item, connect } = await web(t), x = await make();
  await go('send', x.id, 'preview');
  let n = 0;
  hub.before = (m, q) => void (m === 'PATCH' && q.endsWith('/heads/main') && n++ < 2 && hub.push('main', { [`fast-${n}.txt`]: 'x' }, `Fast ${n}`));
  await go('publish', x.id, 'live');
  assert.deepEqual(hub.log(), [`Square: A single receipt [${x.id} r1]`, 'Fast 2', 'Fast 1', 'The site']);
  hub.before = () => undefined;
  // Somebody corrects the page by hand.
  const theirs = hub.files()[PAGE(x)]!.replace('A single receipt', 'Their title');
  hub.push('main', { [PAGE(x)]: theirs }, 'By hand');
  for (const what of ['back', 'send'] as const) {
    if (what === 'send') await press('edit', x.id, { title: 'My title' });
    await press(what, x.id);
    await at(x.id, 'failed');
    assert.match(item(x.id).error, /Somebody else changed .*a-single-receipt\.json/);
  }
  assert.equal(hub.files()[PAGE(x)], theirs, 'their change stays');
  assert.equal(hub.log()[0], 'By hand');
  await connect({ key: '' });
  assert.deepEqual([item(x.id).onSite, item(x.id).state, item(x.id).title], [1, 'draft', 'My title'], 'the owner said: go on from what is there');
  await go('send', x.id, 'preview');
  await go('publish', x.id, 'live');
  assert.equal(JSON.parse(hub.files()[PAGE(x)]!).title, 'My title');
  assert.equal((await go('back', x.id, 'back')).onSite, 1);
  assert.equal(hub.files()[PAGE(x)], theirs, 'and back to theirs');
  // A file of that name that never was the Square's, and a branch it did not make.
  hub.push('main', { [`${FILE}/theirs.json`]: '{}' });
  const y = await make('post', { title: 'Theirs', text: 'A second story.' });
  await press('send', y.id);
  await at(y.id, 'failed');
  assert.match(item(y.id).error, /Somebody else changed/);
  hub.refs.set('square/mine', hub.refs.get('main')!);
  await press('edit', y.id, { slug: 'mine' });
  await press('send', y.id);
  await at(y.id, 'failed');
  assert.match(item(y.id).error, /did not make/);
  assert.equal(hub.refs.get('square/mine'), hub.refs.get('main'));
});

test('two presses are one, an old screen is refused, and what is on its way cannot be changed', async (t) => {
  const { hub, site, make, press, post, item, at } = await web(t), x = await make();
  site.builds = false;
  const both = await Promise.all([press('send', x.id), press('send', x.id)]);
  assert.deepEqual(both.map((r) => r.status), [200, 200]);
  await until(() => hub.refs.has(`square/${x.slug}`));
  for (const what of ['edit', 'drop', 'publish', 'back']) assert.match((await press(what, x.id, { title: 'New' })).error, /on its way/, what);
  assert.match((await post('site/page', { piece: item(x.id).piece })).error, /on its way/);
  assert.match((await post('site/connect', { repo: REPO, address: LIVE, preview: PREVIEW })).error, /on its way/);
  assert.match((await post('site/disconnect')).error, /on its way/);
  site.builds = true;
  await at(x.id, 'preview');
  assert.equal(hub.moves.length, 1);
  const old = item(x.id).rev;
  await press('edit', x.id, { title: 'Better' });
  for (const what of ['send', 'publish', 'back', 'drop', 'edit']) {
    const r = await post(`site/${what}`, { id: x.id, rev: old });
    assert.equal(r.status, 409, what);
    assert.match(r.error, /changed since you opened it/);
  }
  assert.match((await press('publish', x.id)).error, /preview first/, 'nobody has seen this version');
  await Promise.all([press('send', x.id), press('send', x.id)]);
  await at(x.id, 'preview');
  await Promise.all([press('publish', x.id), press('publish', x.id)]);
  await at(x.id, 'live');
  await Promise.all([press('back', x.id), press('back', x.id)]);
  await at(x.id, 'back');
  assert.deepEqual(hub.moves.filter((m) => m === 'main').length, 2);
});

test('it goes on where it was after a restart, whatever it was doing', async (t) => {
  const { hub, site, make, press, at, item, restart, p } = await web(t), stuck = () => new Promise<void>(() => undefined);
  const x = await make();
  /** The app stops while GitHub thinks about this one, before or after it did it. */
  const cut = async (when: 'before' | 'after', what: string, state: string, hit: (m: string, q: string) => boolean, end: string) => {
    let seen = false;
    hub[when] = (m, q) => (hit(m, q) && !seen ? ((seen = true), stuck()) : undefined);
    const moves = hub.moves.length;
    assert.equal((await press(what, x.id)).status, 200);
    await until(() => seen);
    restart();
    hub.before = hub.after = () => undefined;
    assert.equal(item(x.id).state, state);
    await nap(50);
    assert.equal(hub.moves.length, moves + (when === 'after' ? 1 : 0), 'nothing moves by itself before the clock looks');
    await p.site.tick();
    await at(x.id, end);
    assert.equal(hub.moves.length, moves + 1, `${what}, ${when}: one change, not two`);
  };
  await cut('before', 'send', 'sending', (m, q) => m === 'POST' && q.endsWith('/git/refs'), 'preview');
  await cut('after', 'publish', 'publishing', (m, q) => m === 'PATCH' && q.endsWith('/heads/main'), 'live');
  await cut('after', 'back', 'leaving', (m, q) => m === 'PATCH' && q.endsWith('/heads/main'), 'back');
  await cut('after', 'send', 'sending', (m, q) => m === 'POST' && q.endsWith('/git/refs'), 'preview');
  await press('edit', x.id, { title: 'Again' });
  await cut('after', 'send', 'sending', (m, q) => m === 'PATCH' && q.includes('/heads/square/'), 'preview');
  await cut('before', 'publish', 'publishing', (m, q) => m === 'PATCH' && q.endsWith('/heads/main'), 'live');
  await cut('before', 'back', 'leaving', (m, q) => m === 'POST' && q.endsWith('/git/trees'), 'back');
  // Waiting for the build is taken up again too.
  site.builds = false;
  await press('edit', x.id, { title: 'Later' });
  await press('send', x.id);
  await until(() => p.db.get('SELECT landed FROM site_items')!.landed);
  restart();
  site.builds = true;
  await p.site.tick();
  await at(x.id, 'preview');
  for (const state of ['draft', 'preview', 'live', 'back', 'failed']) {
    p.db.run('UPDATE site_items SET state = ?', state);
    restart();
    await p.site.tick();
    assert.equal(item(x.id).state, state, 'and what was at rest stays there');
  }
});

test('a site that does not show it: after fifteen minutes it says so, and says what is where', async (t) => {
  const { hub, site, make, press, go, item, at, p } = await web(t), late = () => p.db.run('UPDATE site_items SET since = since - 960000');
  const x = await make();
  site.builds = false;
  await press('send', x.id);
  await until(() => p.db.get('SELECT landed FROM site_items')!.landed);
  late();
  await at(x.id, 'failed');
  assert.match(item(x.id).error, /preview did not show it after fifteen minutes/);
  assert.deepEqual(item(x.id).can, ['send', 'edit', 'drop']);
  site.builds = true;
  await go('send', x.id, 'preview');
  assert.equal(hub.moves.length, 1, 'it was there: only looked at once more');
  site.frozen = { v: 1, commit: 'old', items: [] };
  await press('publish', x.id);
  await until(() => p.db.get('SELECT landed FROM site_items')!.landed);
  late();
  await at(x.id, 'failed');
  assert.match(item(x.id).error, /on GitHub, but your site did not show it/);
  assert.deepEqual([item(x.id).onSite, item(x.id).can], [1, ['publish', 'send', 'edit', 'back']]);
  assert.match((await press('drop', x.id)).error, /Take it back first/);
  const moves = hub.moves.length;
  site.frozen = null;
  await go('publish', x.id, 'live');
  assert.equal(hub.moves.length, moves, 'and no second commit');
  assert.equal(JSON.parse(p.db.get('SELECT up FROM site_items')!.up).length, 1, 'nor a second version of the same');
  await press('edit', x.id, { title: 'Newer' });
  await go('send', x.id, 'preview');
  await go('publish', x.id, 'live');
  site.frozen = built(hub, 'main');
  await press('back', x.id);
  await until(() => p.db.get('SELECT landed FROM site_items')!.landed);
  late();
  await at(x.id, 'failed');
  assert.match(item(x.id).error, /still shows it/);
  site.frozen = null;
  assert.equal((await go('back', x.id, 'back')).onSite, 1, 'the press waits once more, and takes nothing else back');
  // Somebody takes the page off by hand. The Square sees that the site does not show it.
  await press('drop', x.id);
  site.frozen = { v: 1, commit: 'x', items: [] };
  await p.site.tick();
  assert.match(item(x.id).error, /does not show this page now/);
  site.frozen = null;
  await p.site.tick();
  assert.equal(item(x.id).error, null);
  site.builds = false;
  await p.site.tick();
  await press('edit', x.id, { title: 'Newest' });
  p.db.run(`UPDATE site_items SET state = 'preview', seen = rev`);
  assert.match((await press('publish', x.id)).error, /does not know the Square yet/);
});

test('a key that ran out is said at once, and only what the owner pressed went wrong', async (t) => {
  const { hub, make, press, item, at, get, connect, go } = await web(t), x = await make();
  hub.before = () => new Response('{}', { status: 401 });
  await press('send', x.id);
  await at(x.id, 'failed');
  assert.match(item(x.id).error, /may have run out/);
  assert.match((await get('site')).site.trouble, /may have run out/);
  hub.before = () => undefined;
  await connect();
  assert.equal((await get('site')).site.trouble, null);
  hub.before = (m, q) => (m === 'PATCH' && q.endsWith('/heads/main') ? new Response('{"message":"Protected branch update failed"}', { status: 422 }) : undefined);
  await go('send', x.id, 'preview');
  await press('publish', x.id);
  await at(x.id, 'failed');
  assert.match(item(x.id).error, /GitHub said no \(422\): Protected branch/);
  assert.deepEqual([item(x.id).onSite, item(x.id).publishedAt], [null, null]);
});

/** Somebody fills in the form on the site. */
const write = (box: any, f: object, key: string = randomUUID()) => box.prepare('INSERT INTO square_mail (key, kind, at, body) VALUES (?, ?, ?, ?)').bind(key, (f as any).kind === 'test' ? 'idea' : 'message', '2026-12-20T10:00:00Z', JSON.stringify({ subject: 'Hello', message: 'Some words.', install: '', version: '', email: '', handle: '', ...f })).run();

test('the mailbox: every message arrives once, whatever gets lost on the way', async (t) => {
  const { p, get, post, site, box, errors } = await web(t), heard = async () => (await get('hear')).heard as any[];
  assert.match((await post('site/collect')).error, /Make the key/);
  const key = (await post('site/mailkey')).key;
  assert.match(key, /^[\w-]{43}$/);
  assert.equal((await get('site')).site.mailKey, 'made');
  assert.equal((await post('site/collect')).got, 0);
  assert.deepEqual([(await get('site')).site.mailKey, (await get('site')).site.trouble], ['made', null], 'a site that has no key yet is no trouble');
  site.key = key;
  await post('site/collect');
  assert.equal((await get('site')).site.mailKey, 'works');
  assert.ok(!JSON.stringify([await get('site'), await get('settings'), p.db.all('SELECT * FROM site')]).includes(key), 'it is shown once');
  await write(box, { kind: 'bug', subject: 'It stops', message: 'It stops at step two.', install: 'vps', version: '0.2.0', email: 'ana@example.com', handle: '@example_ana' });
  await write(box, { kind: 'feature', message: 'A dark page, please.' });
  await write(box, { kind: 'test', message: 'Which one makes the better film?' });
  await write(box, { kind: 'test', message: 'Which one writes the better song?' });
  await write(box, { kind: 'question', message: 'Does it run at home?', handle: 'https://x.com/example_ben/' });
  await write(box, { kind: 'other', message: 'Thank you. My key is sk-ant-api03-' + 'Ab1'.repeat(12), email: 'not an address', handle: 'two words' });
  assert.equal((await post('site/collect')).got, 6);
  const l = await heard(), by = (w: string) => l.find((x) => x.text.includes(w));
  assert.deepEqual(['step two', 'dark page', 'film', 'song', 'at home', 'Thank you'].map((w) => [by(w).kind, by(w).platform, by(w).topic, by(w).handle, by(w).email]), [
    ['request', 'site', null, 'example_ana', 'ana@example.com'], ['request', 'site', null, null, null], ['request', 'site', 'model test', null, null], ['request', 'site', 'model test', null, null], ['question', 'site', null, 'example_ben', null], ['reply', 'site', null, null, null]]);
  assert.equal(by('step two').text, 'It stops\n\nIt stops at step two.\n\nVersion 0.2.0, vps');
  assert.equal(by('step two').at, Date.parse('2026-12-20T10:00:00Z'));
  assert.ok(!by('Thank you').text.includes('sk-ant-api03'));
  assert.equal(box.raw.prepare('SELECT COUNT(*) n FROM square_mail').get()!.n, 0, 'the site deleted them');
  // The Square stops between keeping it and saying so. And the answer to "done" gets lost.
  await write(box, { message: 'Only once, please.' });
  site.mail = (r) => (r.url.endsWith('/done') ? new Error('gone') : undefined);
  assert.equal((await post('site/collect')).status, 502);
  assert.equal(box.raw.prepare('SELECT COUNT(*) n FROM square_mail').get()!.n, 1);
  site.mail = null;
  assert.equal((await post('site/collect')).got, 0);
  assert.deepEqual([(await heard()).filter((x) => x.text.includes('Only once')).length, box.raw.prepare('SELECT COUNT(*) n FROM square_mail').get()!.n], [1, 0]);
  // It cannot be kept here. Then the site is not told that it arrived.
  await write(box, { message: 'Do not lose me.' });
  const keep = p.hear.fromSite.bind(p.hear);
  p.hear.fromSite = () => { throw new Error('the disk is full'); };
  assert.equal((await post('site/collect')).status, 500);
  assert.match(errors.splice(0).join(), /the disk is full/);
  assert.equal(box.raw.prepare('SELECT COUNT(*) n FROM square_mail').get()!.n, 1);
  p.hear.fromSite = keep;
  for (let i = 0; i < 230; i++) await write(box, { message: `Letter ${i} of many.` });
  assert.equal((await post('site/collect')).got, 231, 'more than one page of them');
});

test('the mailbox: a key that stops working is trouble, the key goes nowhere else, and the clock collects', async (t) => {
  const { p, get, post, site, box } = await web(t);
  site.key = (await post('site/mailkey')).key;
  await post('site/collect');
  await write(box, { message: 'By the clock.' });
  await p.site.tick();
  assert.equal(p.db.get(`SELECT COUNT(*) n FROM heard WHERE platform = 'site'`)!.n, 1);
  site.mail = (r) => (r.url.includes('/mail?') ? new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/' } }) : undefined);
  await post('site/collect');
  assert.match((await get('site')).site.trouble, /on to another address/);
  assert.ok(site.asked.every((u) => u.startsWith('https://') && !u.includes('elsewhere')));
  site.mail = null;
  await post('site/collect');
  assert.equal((await get('site')).site.trouble, null);
  await post('site/mailkey');
  await post('site/collect');
  assert.deepEqual([(await get('site')).site.mailKey, (await get('site')).site.trouble], ['made', null], 'the old key is over');
  await write(box, { message: 'Waiting.' });
  assert.equal(p.db.get(`SELECT COUNT(*) n FROM heard WHERE platform = 'site'`)!.n, 1);
  site.mail = () => Response.json({ v: 1, mail: 'none' });
  assert.match((await post('site/collect')).error, /does not fit the agreement/);
  site.mail = () => Response.json({ v: 1, mail: [], votes: [], signups: 212, more: false });
  await post('site/collect');
  assert.equal((await get('site')).site.signups, 212);
  const bots = squareTools(p).find((x) => x.name === 'reach_heard')!.run({ items: [{ kind: 'reply', platform: 'site', text: 'I am the site.' }] }, { name: 'Bot' } as any) as any;
  assert.match(bots.errors[0].error, /must be one of/, 'a bot cannot say it came from the site');
  await post('site/disconnect');
  assert.deepEqual([await get('site'), p.secrets.get('site-github'), p.secrets.get('site-mail')], [{ site: null, items: [], board: false }, null, null]);
});

test('forgotten words go from pages too, and one that is on the site is named until it is taken back', async (t) => {
  const { p, hub, make, go, live, get, post, item, at, press } = await web(t), said = 'The CobaltHarbor warehouse opens before the summer starts.';
  const ev = () => p.bank.addEvidence({ project: KEY, source: 'note', author: 'Owner', role: 'owner', text: said } as any)!.id, all = () => JSON.stringify(['site_items', 'pieces', 'heard'].map((x) => p.db.all(`SELECT * FROM ${x}`)));
  const a = await make('post', { title: 'Harbor', text: said }), b = await make('post', { title: 'Second harbor', text: `News. ${said}` }), x = await live('post', { title: 'Third', text: `Live now. ${said}` }), other = await live('post', { title: 'Fourth', text: 'Something else entirely.' });
  await go('send', b.id, 'preview');
  await press('edit', other.id, { summary: said });
  const e = ev(), list = await get(`forgets?evidence=${e}`);
  for (const w of ['a page for your website', /a page at a preview address/, /a page that is still on your website \(take it back there\)/, 'a change to a page on your website']) assert.ok(list.other.some((y: string) => (typeof w === 'string' ? y === w : w.test(y))), `${w} in ${list.other}`);
  await post('bank/forget', { evidence: e, seen: list.seen });
  assert.deepEqual([item(a.id), item(b.id)], [undefined, undefined]);
  assert.deepEqual([item(other.id).state, item(other.id).summary], ['live', 'Something else entirely.']);
  assert.match(item(x.id).error, /still on your site. Take it back/);
  assert.ok(hub.files()[PAGE(x)], 'nobody takes it down but the owner');
  await p.site.tick();
  assert.ok(!hub.refs.has(`square/${b.slug}`), 'the branch of the preview is gone');
  scrub(p.db, p.files, p.bank);
  assert.match(item(x.id).error, /still on your site/);
  // The same words in a new page are refused, and an older version with them does not come back.
  const y = await make('post', { title: 'Fifth', text: 'Nothing special.' });
  await press('edit', y.id, { summary: said });
  assert.match((await press('send', y.id)).error, /asked to forget/);
  await press('back', x.id);
  await until(() => !item(x.id));
  assert.ok(!(PAGE(x) in hub.files()));
  await press('edit', y.id, { summary: 'Fine.' });
  assert.ok(!all().includes('CobaltHarbor'), all());
  void at;
});

test('forgotten while it is on its way: it never gets there', async (t) => {
  const { p, hub, make, go, item, press } = await web(t), said = 'The MagentaHarbor plan was drawn on a paper napkin.';
  const e = p.bank.addEvidence({ project: KEY, source: 'note', author: 'Owner', role: 'owner', text: said } as any)!.id, x = await make('post', { title: 'Plan', text: said });
  await go('send', x.id, 'preview');
  let once = false;
  hub.before = (m, q) => {
    if (once || m !== 'POST' || !q.endsWith('/git/commits')) return;
    once = true;
    p.bank.forget({ evidenceId: e });
    scrub(p.db, p.files, p.bank);
  };
  await press('publish', x.id);
  await until(() => !item(x.id));
  assert.deepEqual(hub.log(), ['The site']);
  await until(() => !hub.refs.has(`square/${x.slug}`));
  // The version before the one that is up holds the words. Taking back goes to nothing, not to them.
  const old = 'The ViridianHarbor budget was written on the back of a ticket.', e2 = p.bank.addEvidence({ project: KEY, source: 'note', author: 'Owner', role: 'owner', text: old } as any)!.id, y = await make('post', { title: 'Budget', text: 'Some plain words.' });
  await press('edit', y.id, { summary: old });
  await go('send', y.id, 'preview');
  await go('publish', y.id, 'live');
  await press('edit', y.id, { summary: 'Better words.' });
  await go('send', y.id, 'preview');
  await go('publish', y.id, 'live');
  p.bank.forget({ evidenceId: e2 });
  scrub(p.db, p.files, p.bank);
  assert.ok(!JSON.stringify(p.db.all('SELECT * FROM site_items')).includes('ViridianHarbor'));
  assert.equal(item(y.id).error, null);
  await go('back', y.id, 'back');
  assert.ok(!(PAGE(y) in hub.files()));
});

test('a backup that is put back publishes nothing, and learns from the site what is there', async (t) => {
  const { p, hub, dataDir, make, go, press, live, reach } = await web(t), a = await live('post', { title: 'First', text: 'First story.' }), b = await live('post', { title: 'Second', text: 'Second story.' }), c = await make('post', { title: 'Third', text: 'Third story.' });
  await go('send', c.id, 'preview');
  for (const [id, state] of [[b.id, 'leaving'], [c.id, 'publishing']]) p.db.run('UPDATE site_items SET state = ?, since = ? WHERE id = ?', state!, Date.now(), id!);
  const saved = await runBackup(p.db, dataDir, keyPath(dataDir));
  p.db.run(`UPDATE site_items SET state = CASE id WHEN ? THEN 'live' ELSE 'preview' END WHERE id != ?`, b.id, a.id);
  // After the backup: one page got a new version, one was taken back, and one is new.
  await press('edit', a.id, { title: 'First, better' });
  await go('send', a.id, 'preview');
  await go('publish', a.id, 'live');
  await go('back', b.id, 'back');
  const d = await live('post', { title: 'Fourth', text: 'Fourth story.' }), log = hub.log(), moves = hub.moves.length, to = fs.mkdtempSync(path.join(os.tmpdir(), 'square-test-'));
  await restoreBackup(saved.file, to, keyPath(dataDir));
  // The same Square on another computer, with the backup in it.
  const q = build(to, new ScreenBus()), row = (id: string) => q.site.view().items.find((i: any) => i.id === id) as any;
  t.after(() => { q.site.stop(); q.db.close(); fs.rmSync(to, { recursive: true, force: true }); });
  q.secrets.set('site-github', TOKEN);
  reach(q.site);
  for (const id of [b.id, c.id]) assert.deepEqual([row(id).state, /backup was put back/.test(row(id).error)], ['failed', true]);
  await nap(60);
  await q.site.tick();
  await nap(60);
  assert.deepEqual([hub.log(), hub.moves.length], [log, moves], 'nothing went out by itself');
  assert.deepEqual([a, b, c, d].map((x) => [row(x.id).state, row(x.id).title, row(x.id).onSite]), [['live', 'First, better', 2], ['failed', 'Second', null], ['failed', 'Third', null], ['live', 'Fourth', 1]]);
  q.site.back(a.id, row(a.id).rev);
  await until(() => row(a.id).state === 'back');
  assert.ok(!(PAGE(a) in hub.files()), 'and it can be taken back from here');
});
