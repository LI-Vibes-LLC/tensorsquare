// The website's screens inside the real frame (app.js), on the small stand-in for a browser. A made-up server answers, and it refuses an old version as the real one does. Made-up data only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { body, focused, g, key, later, spots, tap, type, El } from './browser.ts';
import { takesSeveral } from './several.ts';

type Row = Record<string, any>;
const NOW = Date.now(), OLD = 'It changed since you looked. Look at it again.';
const site = (o: Row = {}): Row => ({ repo: 'example/harbor-site', address: 'https://harbor.example', preview: 'https://{branch}.harbor-site.pages.dev', hasKey: true, mailKey: 'works', speaks: true, mailAt: NOW - 240_000, signups: 212, trouble: null, ...o });
/** What the real server says can be pressed. */
const can = (state: string, o: Row = {}): string[] => (['sending', 'publishing', 'leaving'].includes(state) ? [] : [...(state === 'preview' ? [o.stale ? 'send' : 'publish'] : []), ...(['draft', 'back', 'failed'].includes(state) ? ['send'] : []), 'edit', ...(state === 'live' || o.onSite ? ['back'] : []), ...(state === 'live' ? [] : ['drop'])]);
const item = (o: Row = {}): Row => ({ id: 'pg1', kind: 'page', slug: 'seven-fields', rev: 2, title: 'Seven fields', summary: 'What we took out.', section: 'news', state: 'preview', piece: null, url: o.state === 'live' ? 'https://harbor.example/news/seven-fields' : null, previewUrl: ['draft', 'live', 'back'].includes(o.state) ? null : 'https://square-seven-fields.harbor-site.pages.dev/news/seven-fields', error: null, votes: null, stale: false, picture: null, onSite: o.state === 'live' ? 2 : null, can: can(o.state ?? 'preview', o), publishedAt: null, updatedAt: NOW - 60_000, ...o });
const piece = (o: Row = {}): Row => ({ id: 'p1', rev: 4, takes: '|', kind: 'article', status: 'picked', title: 'Seven fields', body: { headline: 'Seven fields', markdown: '# Seven fields\n\nWe measured the form.\n\n## What went\n\n- The phone number', text: 'We took out three questions.' }, origin: {}, sources: [], unsourced: [], stand: [], guessed: [], call: null, numbers: [], posted_at: null, posted_url: null, open: false, ...o });
const letter = (o: Row = {}): Row => ({ id: 'h1', kind: 'question', platform: 'site', handle: null, name: null, email: null, url: null, text: 'The menu covers the title.', at: NOW - 1000, status: 'new', topic: null, reply: null, others: [], ...o });
let w: Row;
const calls: { path: string; body: Row | undefined }[] = [], replies: Record<string, (b: Row) => { status?: number; json: unknown }> = {};
const NEXT: Row = { send: 'sending', publish: 'publishing', back: 'leaving' };
function serve(path: string, b: Row): { status?: number; json: unknown } {
  if (path === 'me') return { json: { paired: false } };
  if (path === 'site') return w.items ? { json: structuredClone({ site: w.site, items: w.items }) } : { status: 404, json: { error: 'Not here.' } };
  if (path.startsWith('share?')) return { json: { pieces: structuredClone(w.pieces), postedTotal: 0 } };
  if (path.startsWith('hear?')) return { json: { heard: structuredClone(w.heard), hidden: 0, visits: [], projects: [] } };
  if (path.startsWith('find?')) return { json: { tasks: [], pieces: [], episodes: [], heard: [], ideas: [], github: [], memory: [] } };
  const verb = /^site\/(\w+)$/.exec(path)?.[1];
  if (verb === 'page') { w.items.push(item({ id: 'pg9', state: 'draft', piece: b.piece, rev: 1, can: ['send', 'edit', 'drop'] })); return { json: { id: 'pg9' } }; }
  if (verb === 'mailkey') { w.site.mailKey = 'made'; return { json: { key: 'made-up-key-for-a-test' } }; }
  if (verb === 'connect') { w.site = site({ ...b, key: undefined, mailKey: 'none', mailAt: null, signups: null }); return { json: {} }; }
  if (verb === 'disconnect') { w.site = null; return { json: {} }; }
  if (verb && verb !== 'collect') {
    const i = w.items.find((x: Row) => x.id === b.id);
    if (!i || i.rev !== b.rev) return { status: 409, json: { error: OLD } };
    if (verb === 'drop') w.items.splice(w.items.indexOf(i), 1);
    else if (verb === 'edit') Object.assign(i, b, { rev: i.rev + 1, state: 'draft', previewUrl: null, can: can('draft', i) });
    else Object.assign(i, { state: NEXT[verb], can: [] });
    return { json: i };
  }
  return { json: {} };
}
g.fetch = async (url: string, o?: { body?: string }) => {
  const path = String(url).slice(5), b = o?.body ? JSON.parse(o.body) : undefined;
  calls.push({ path, body: b });
  const r = (replies[path] ?? ((x: Row) => serve(path, x)))(b ?? {}), status = r.status ?? 200;
  return { ok: status < 400, status, json: async () => r.json };
};
takesSeveral();
/** What this browser wrote down for itself. A key must never be in it. */
let stored = '';
g.sessionStorage.setItem = (_: string, v: string) => { stored = v; };
const copied: string[] = [];
Object.defineProperty(g.navigator, 'clipboard', { value: { writeText: async (t: string) => { copied.push(t); } }, configurable: true });

const load = (f: string): Promise<any> => import(pathToFileURL(new URL(`../web/${f}`, import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')).href);
const app = await load('app.js'), web = await load('site.js'), share = await load('share.js');
const rest = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => later(r, 1)); };
await rest();
app.S.me = { paired: true, version: '1', settings: { look: 'binary', mode: 'dark', motion: false, blocks: true } };
const ctx: any = { S: app.S, go: app.go, render: app.render, load: app.load, openTask() {}, openPiece() {}, openPalette() {} };
async function enter(o: Row = {}, view = 'site') {
  for (const d of body.querySelectorAll('dialog')) d.remove();
  body.querySelector('#toasts')!.replaceChildren();
  for (const k of Object.keys(replies)) delete replies[k];
  w = { site: site(), items: [], pieces: [], heard: [], ...o };
  await app.load('site', 'share', 'hear');
  app.go(view);
  await rest();
  calls.length = 0;
}
const page = () => body.querySelector('#v-page')!, dialog = () => body.querySelectorAll('dialog').filter((d) => d.open).at(-1)!, toasts = () => body.querySelector('#toasts')!.textContent;
const names = (root: El) => root.all().filter((e) => e.tagName === 'BUTTON' || (e.tagName === 'A' && e.href)).map((e) => e.textContent);
const named = (name: string, root: El = page()): El => { const b = root.all().find((e) => (e.tagName === 'BUTTON' || e.tagName === 'A') && (e.textContent === name || e.attrs['aria-label'] === name)); assert.ok(b, `something to press that says ${name}, in: ${root.textContent.slice(0, 700)}`); return b; };
const press = async (name: string, root?: El) => { tap(named(name, root)); await rest(); };
const row = (id: string) => page().querySelectorAll('[data-row]').find((r) => r.dataset.row === `si:${id}`)!;
const sentTo = (path: string) => calls.filter((c) => c.path === path).map((c) => c.body);
const box = (label: string, root: El = page()) => { const f = root.querySelectorAll('.field').find((e) => e.textContent.startsWith(label)); assert.ok(f, `a box called ${label}`); return f.all().find((e) => ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.tagName))!; };

/* ---- the page ---- */
test('One that waits for a yes stands first with a real look at it, and Publish names the version that was shown', async () => {
  await enter({ items: [item({ id: 'old', title: 'Prices', state: 'live', publishedAt: NOW }), item({ piece: 'p1' })], pieces: [piece()] });
  assert.match(page().textContent, /^Your site is live\. One page is ready\./);
  const card = page().querySelector('.yes')!;
  assert.match(card.textContent, /Seven fields.*What we took out\..*We measured the form\..*The phone number/);
  assert.match(card.textContent, /Live in about two minutes\. One press takes it back\./);
  assert.equal(named('See the preview', card).href, item().previewUrl);
  named('Publish', card).focus();
  key('Enter');
  await rest();
  assert.deepEqual(sentTo('site/publish'), [{ id: 'pg1', rev: 2 }]);
  assert.match(row('pg1').textContent, /Going live/);
  // The keyboard is on the same page's row, and a second Enter publishes nothing.
  assert.equal(focused().closest('[data-row]')?.dataset.row, 'si:pg1');
  key('Enter');
  await rest();
  assert.equal(sentTo('site/publish').length, 1);
});
test('A page that changed meanwhile is not published: it says so and shows what is there now', async () => {
  await enter({ items: [item()] });
  Object.assign(w.items[0], { rev: 5, title: 'Seven fields, again' });
  await press('Publish');
  assert.match(toasts(), /It changed since you looked/);
  assert.match(page().querySelector('.yes')!.textContent, /Seven fields, again/);
  assert.equal(w.items[0].state, 'preview');
  await press('Publish');
  assert.deepEqual(sentTo('site/publish').at(-1), { id: 'pg1', rev: 5 });
});
test('Every state offers what the server says it can do, and nothing else', async () => {
  const want: [Row, string[]][] = [
    [{ state: 'draft' }, ['Make the preview', 'Change it', 'Throw it away']], [{ state: 'sending' }, []], [{ state: 'publishing' }, []], [{ state: 'leaving' }, []],
    [{ state: 'preview' }, ['Publish', 'See the preview', 'Change it']], [{ state: 'preview', stale: true, previewUrl: null }, ['Make a new preview', 'Change it', 'Throw it away']],
    [{ state: 'live' }, ['Open the page', 'Change it', 'Take it back']], [{ state: 'back' }, ['Make a new preview', 'Change it', 'Throw it away']],
    [{ state: 'failed', error: 'The build stopped.', previewUrl: null }, ['Try again', 'Change it', 'Throw it away']],
    [{ state: 'failed', error: 'It did not show.', can: ['publish', 'send', 'edit', 'drop'] }, ['Try again', 'Make a new preview', 'See the preview', 'Change it', 'Throw it away']],
    [{ state: 'failed', error: 'It still shows.', previewUrl: null, onSite: 1, can: ['back', 'send', 'edit', 'drop'] }, ['Try again', 'Make a new preview', 'Change it', 'Drop the change']],
    [{ state: 'draft', onSite: 1, url: 'https://harbor.example/news/seven-fields' }, ['Make the preview', 'Open the page', 'Change it', 'Take the live one back', 'Drop the change']],
    [{ state: 'somethingnew', can: [], previewUrl: null }, []],
  ];
  for (const [o, names_] of want) {
    await enter({ items: [item(o)] });
    assert.deepEqual(names(row('pg1')), names_, JSON.stringify(o));
  }
});
test('Try again does what did not work, and not something else', async () => {
  for (const [what, o] of [['publish', {}], ['back', { onSite: 1 }], ['send', {}]] as [string, Row][]) {
    await enter({ items: [item({ state: 'failed', error: 'It did not work.', ...o, can: [what, ...(what === 'send' ? [] : ['send']), 'edit', 'drop'] })] });
    assert.match(page().textContent, /One page needs you\..*It did not work\./);
    await press('Try again');
    assert.deepEqual(calls.filter((c) => /^site\//.test(c.path)).map((c) => c.path), [`site/${what}`]);
  }
});
test('Newer words in Share: no Publish on the old ones, and nothing old is shown as if it were the page', async () => {
  await enter({ items: [item({ stale: true, piece: 'p1', previewUrl: null })], pieces: [piece()] });
  assert.match(page().textContent, /Your site is live\. One page needs you\..*The draft in Share has newer words\./);
  assert.doesNotMatch(page().textContent, /We measured the form|Live in about two minutes/);
  assert.ok(!names(page()).includes('Publish'));
});
test('A graphic goes along as a picture. When it changed, the new one is brought before the preview is made', async () => {
  const graphic = piece({ kind: 'graphic', body: { svg: '<svg></svg>', text: 'Look.', alt: 'Two bars' } });
  replies['piece?id=p1'] = () => ({ json: graphic });
  g.Image = class { src = ''; naturalWidth = 1080; naturalHeight = 1080; async decode() {} };
  (El.prototype as any).toBlob = (ok: (b: Blob) => void) => ok(new Blob(['made-up picture'], { type: 'image/png' }));
  await enter({ pieces: [graphic], items: [item({ state: 'back', stale: true, piece: 'p1' })] });
  replies['piece?id=p1'] = () => ({ json: graphic });
  replies['site/page'] = (b) => { w.items[0].rev = 8; return { json: { ...w.items[0], got: b } }; };
  await press('Make a new preview');
  await rest();
  const sent = calls.filter((c) => /^site\//.test(c.path));
  assert.deepEqual(sent.map((c) => c.path), ['site/page', 'site/send']);
  assert.deepEqual([sent[0]!.body!.piece, sent[0]!.body!.rev], ['p1', 4]);
  assert.match(sent[0]!.body!.picture, /^data:image\/png;base64,/);
  assert.deepEqual(sent[1]!.body, { id: 'pg1', rev: 8 });
});
test('Something wrong on a page that is live lights up too', async () => {
  const bad = item({ state: 'live', error: 'Your site does not show this page now.' });
  await enter({ items: [bad] });
  assert.match(page().textContent, /One page needs you\..*Your site does not show this page now\./);
  assert.deepEqual(web.lights({ site: { site: site(), items: [bad] } }, ctx).map((x: Row) => [x.state, x.title]), [['need', 'Seven fields. Your site does not show this page now.']]);
});
test('Take it back is one press. Throwing away is asked first', async () => {
  await enter({ items: [item({ id: 'a', state: 'live', rev: 7 }), item({ id: 'b', state: 'draft', rev: 3 })] });
  await press('Take it back');
  assert.deepEqual(sentTo('site/back'), [{ id: 'a', rev: 7 }]);
  await press('Throw it away', row('b'));
  assert.equal(sentTo('site/drop').length, 0);
  await press('Cancel', dialog());
  assert.equal(sentTo('site/drop').length, 0);
  await press('Throw it away', row('b'));
  await press('Throw it away', dialog());
  assert.deepEqual(sentTo('site/drop'), [{ id: 'b', rev: 3 }]);
  assert.equal(row('b'), undefined);
});
test('Nothing on it speaks of what is not built: tests, votes, the board, visits', async () => {
  await enter({ items: [item(), item({ id: 'x', state: 'live' })], heard: [letter()] });
  assert.doesNotMatch(page().textContent, /\btests?\b|\bvot|market|visits|numbers|soon/i);
  await press('Change it', row('pg1'));
  assert.deepEqual(box('Where on your site', dialog()).all().map((e) => e.textContent), ['News', 'Notes']);
});
test('Changing a page sends its version and only its own words. Cancel forgets them', async () => {
  await enter({ items: [item({ state: 'live', publishedAt: NOW })] });
  await press('Change it');
  assert.match(dialog().textContent, /The page that is live stays as it is until you publish the new one\..*Links to the old address stop working\./);
  type(box('Title', dialog()), 'Another title');
  await press('Cancel', dialog());
  await rest();
  await press('Change it');
  assert.equal(box('Title', dialog()).value, 'Seven fields');
  type(box('Title', dialog()), ' Four fields ');
  key('Enter');
  await rest();
  assert.deepEqual(sentTo('site/edit'), [{ id: 'pg1', rev: 2, title: 'Four fields', slug: 'seven-fields', summary: 'What we took out.', section: 'news' }]);
  assert.equal(body.querySelectorAll('dialog').filter((d) => d.open).length, 0);
});

/* ---- what is not right yet ---- */
test('A site that does not know the Square yet: pages can be prepared, publishing waits', async () => {
  await enter({ site: site({ speaks: false, mailKey: 'none', mailAt: null, signups: null }), items: [item(), item({ id: 'd', state: 'draft' })] });
  assert.match(page().textContent, /Your site is connected\..*Publishing starts when your site knows the Square\./);
  assert.doesNotMatch(page().textContent, /Live in about two minutes/);
  assert.equal(named('Publish').disabled, true);
  assert.equal(named('Make the preview').disabled, false);
  await press('Copy a note for its builder');
  assert.match(copied.at(-1)!, /src\/data\/square\/.*site-kit\/README\.md/);
});
test('What is wrong is said in the head line, at the side with one thing to do, and on the Square', async () => {
  await enter({ site: site({ trouble: 'GitHub did not take the key.' }), items: [] });
  assert.match(page().textContent, /Your site needs a look\..*GitHub did not take the key\./);
  await press('Look at the connection');
  // A new key alone is enough: the rest stays as it is.
  type(dialog().querySelector('[aria-label="GitHub key"]')!, 'made-up-new-key');
  key('Enter');
  await rest();
  assert.deepEqual(sentTo('site/connect'), [{ repo: 'example/harbor-site', address: 'https://harbor.example', preview: 'https://{branch}.harbor-site.pages.dev', key: 'made-up-new-key' }]);
  assert.deepEqual(web.lights({ site: { site: site({ trouble: 'It broke.' }), items: [] } }, ctx).map((x: Row) => [x.state, x.title]), [['need', 'Your website: It broke.']]);
});

/* ---- the first time ---- */
test('Three steps connect it. The GitHub key is never written down in the browser, and survives a redraw and a refusal', async () => {
  await enter({ site: null });
  assert.match(page().textContent, /Run your website from here\. Three steps, once\./);
  assert.equal(page().querySelectorAll('.steps')[0]!.kids.length, 3);
  assert.equal(named('Make one on GitHub').href, 'https://github.com/settings/personal-access-tokens/new');
  type(box('Its repository'), 'https://github.com/example/harbor-site.git');
  type(box('Its address'), 'https://harbor.example/');
  type(box('Its preview'), 'https://harbor-site.pages.dev/');
  type(page().querySelector('[aria-label="GitHub key"]')!, 'made-up-github-key');
  assert.match(stored, /harbor-site/);
  assert.doesNotMatch(stored, /made-up-github-key/);
  const enterIn = async () => { page().querySelector('[aria-label="GitHub key"]')!.focus(); key('Enter'); await rest(); };
  focused().blur();
  app.render();
  assert.equal(page().querySelector('[aria-label="GitHub key"]')!.value, 'made-up-github-key');
  replies['site/connect'] = () => ({ status: 400, json: { error: 'This key cannot write there.' } });
  await enterIn();
  assert.match(toasts(), /This key cannot write there\./);
  assert.equal(page().querySelector('[aria-label="GitHub key"]')!.value, 'made-up-github-key');
  assert.equal(box('Its address').value, 'https://harbor.example/');
  delete replies['site/connect'];
  await enterIn();
  assert.deepEqual(sentTo('site/connect').at(-1), { repo: 'example/harbor-site', address: 'https://harbor.example', preview: 'harbor-site.pages.dev', key: 'made-up-github-key' });
  assert.match(page().textContent, /Make the key/);
  // Gone from the page: whoever connects again starts with an empty box.
  w.site = null;
  await app.load('site');
  assert.equal(page().querySelector('[aria-label="GitHub key"]')!.value, '');
});
test('The mailbox key is on the screen once, says where it goes, and is written down nowhere', async () => {
  await enter({ site: site({ mailKey: 'none', mailAt: null, signups: null }) });
  await press('Make the key');
  assert.match(dialog().textContent, /shown once.*made-up-key-for-a-test.*SQUARE_KEY.*Collect now/);
  await press('Copy the key', dialog());
  assert.equal(copied.at(-1), 'made-up-key-for-a-test');
  await press('I have it', dialog());
  await rest();
  assert.doesNotMatch(body.textContent + stored, /made-up-key-for-a-test/);
  assert.match(page().textContent, /The key is made\. The mailbox opens when your site has it\./);
  // A second one ends the first, so it is asked.
  await press('Make a new key');
  assert.equal(sentTo('site/mailkey').length, 1);
  await press('Cancel', dialog());
  await rest();
  assert.equal(sentTo('site/mailkey').length, 1);
});
test('The mailbox counts what is new, leads to Hear, and never turns an unknown number into a zero', async () => {
  await enter({ heard: [letter(), letter({ id: 'h2', kind: 'request', text: 'Show the prices with tax.' }), letter({ id: 'h3', status: 'done' }), letter({ id: 'h4', platform: 'x', text: 'Elsewhere.' })] });
  assert.match(page().textContent, /1 new message.*1 new request.*212 people on the news list/);
  await press('Collect now');
  assert.equal(sentTo('site/collect').length, 1);
  const to = page().querySelectorAll('.row').find((b) => b.textContent.startsWith('1 new message'))!;
  tap(to);
  assert.equal(app.S.view === 'home' && app.S.side, 2);
  await enter({ site: site({ signups: null }) });
  assert.doesNotMatch(page().textContent, /news list|\b0\b/);
});
test('Settings: what it may do, a new key, and leaving is asked first', async () => {
  await enter();
  const card = (): El => { const c = web.siteCard(ctx); page().replaceChildren(c); return c; };
  assert.match(card().textContent, /harbor\.example, built from example\/harbor-site\..*two folders of one repository, and only when you press/);
  await press('Disconnect', card());
  assert.equal(sentTo('site/disconnect').length, 0);
  await press('Disconnect', dialog());
  assert.equal(sentTo('site/disconnect').length, 1);
  assert.match(toasts(), /Delete the key on GitHub too/);
});

/* ---- from Share, Ctrl K and the Square ---- */
test('A picked draft can be put on the website, and the keyboard goes to its new page', async () => {
  await enter({ pieces: [piece()] }, 'share');
  await share.studio(ctx, 'p1');
  await rest();
  await press('Put it on the website', dialog());
  await rest();
  assert.deepEqual(sentTo('site/page'), [{ piece: 'p1', rev: 4 }]);
  assert.equal(app.S.view, 'site');
  assert.equal(focused().dataset.row, 'si:pg9');
  assert.match(toasts(), /Nothing is online yet/);
  // Once it has a page, the draft leads there and makes no second one.
  assert.equal(web.toSite(ctx, piece())?.textContent, 'Its page');
});
test('A film, a draft nobody picked, and a Square without a site do not offer it', async () => {
  await enter({ pieces: [piece({ status: 'ready' })] }, 'share');
  await share.studio(ctx, 'p1');
  await rest();
  assert.ok(!names(dialog()).includes('Put it on the website'));
  assert.equal(web.toSite(ctx, piece({ kind: 'video' })), null);
  assert.equal(web.toSite(ctx, piece({ kind: 'video', posted_url: 'https://youtu.be/abc123def45' })).textContent, 'Put it on the website');
  await enter({ site: null });
  assert.equal(web.toSite(ctx, piece()), null);
});
test('A posted one shows its page on the website', async () => {
  await enter({ pieces: [piece({ status: 'posted', posted_at: NOW })], items: [item({ state: 'live', piece: 'p1', publishedAt: NOW })] }, 'share');
  await share.studio(ctx, 'p1');
  await rest();
  assert.match(dialog().textContent, /On your websiteLive since/);
  assert.equal(named('Open the page', dialog()).href, 'https://harbor.example/news/seven-fields');
});
test('The Share side lights up only when something there needs the owner, and its door says what', async () => {
  const lit = (o: Row) => web.lights({ site: { site: site(), items: [item(o)] } }, ctx).map((x: Row) => x.state);
  assert.deepEqual(['draft', 'live', 'back', 'preview', 'failed', 'publishing'].map((state) => lit({ state })), [[], [], [], ['need'], ['need'], ['run']]);
  await enter({ items: [item()] }, 'share');
  const door = body.querySelector('#panel')!.querySelector('.sitedoor')!;
  assert.match(door.textContent, /Your website1 page needs you/);
  tap(door);
  assert.equal(app.S.view, 'site');
});
test('Ctrl K finds it', async () => {
  await enter({}, 'share');
  key('k', { ctrlKey: true });
  await rest();
  type(focused(), 'websi');
  key('Enter');
  await rest();
  assert.equal(app.S.view, 'site');
});
test('A server that does not have this yet breaks nothing', async () => {
  await enter({ items: null }, 'share');
  delete app.S.data.site;
  app.render();
  assert.equal(body.querySelector('.sitedoor'), null);
  app.go('site');
  assert.match(page().textContent, /Not here\./);
  assert.equal(web.siteCard(ctx), null);
});

/* ---- Hear ---- */
test('Hear: a message from the site says who wrote, and opens the owner’s mail program with the drafted reply', async () => {
  await enter({ heard: [letter({ name: 'Ana Example', email: 'ana@example.com', reply: { text: 'Hello Ana,\nfixed & out.' } }), letter({ id: 'h2', kind: 'reply', email: 'lee@example.org', text: 'A word\n\nNice work.\nReally.' }), letter({ id: 'h3', handle: 'example_mika', text: 'No address.' })] }, 'hear');
  const at = (id: string) => body.querySelector('#panel')!.querySelectorAll('[data-row]').find((r) => r.dataset.row === `he:${id}`)!;
  assert.match(at('h1').textContent, /Question from Ana Example on your website/);
  const u = new URL(named('Answer by e-mail', at('h1')).href);
  assert.equal(u.pathname, 'ana@example.com');
  assert.equal(u.searchParams.get('body'), 'Hello Ana,\r\nfixed & out.');
  assert.ok(!new URL(named('Answer by e-mail', at('h2')).href).searchParams.has('body'));
  assert.match(at('h2').textContent, /^“A word”Nice work\.\nReally\./);
  assert.match(at('h2').textContent, /Message from lee@example\.org on your website/);
  assert.match(at('h3').textContent, /Question from @example_mika/);
  assert.ok(!names(at('h3')).some((n) => /e-mail|block/.test(n)));
});
test('Hear: an address cannot add anybody else to the mail', async () => {
  await enter({ heard: [letter({ email: 'ana@example.com?bcc=other@example.net&subject=x' })] }, 'hear');
  const u = new URL(named('Answer by e-mail', body.querySelector('#panel')!).href);
  assert.deepEqual([...u.searchParams.keys()], ['subject']);
  assert.equal(u.searchParams.get('subject'), 'Your message on our website');
});
test('Tab reaches everything that can be pressed on the page', async () => {
  await enter({ items: [item(), item({ id: 'l', state: 'live' })], heard: [letter()] });
  const all = spots(page()).map((e) => e.textContent);
  for (const n of ['Publish', 'See the preview', 'Take it back', 'Collect now']) assert.ok(all.includes(n), n);
});
