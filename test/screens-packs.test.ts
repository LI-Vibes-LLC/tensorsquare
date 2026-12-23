// The screen for feedback on an app, inside the real frame (app.js), on the small stand-in for a browser. A made-up server answers. Made-up data only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { body, focused, g, key, later, send, tap, type, El } from './browser.ts';
import { takesSeveral } from './several.ts';

type Row = Record<string, any>;
const beat = (o: Row = {}): Row => ({ id: 's1', pill: 'Today', say: '**Click a file,** and it covers your diff.', secs: 4.5, shot: null, to: null, do: 'click', x: null, y: null, near: false, ...o });
const idea = (o: Row = {}): Row => ({ id: 'i1', bug: false, name: 'File dialog', title: ['Open files', 'in a dialog.'], line: 'Files open over my diff', refs: ['12'], history: '', sure: true, looked: null, beats: [beat(), beat({ id: 's2', pill: '', say: '**Same click,** in a dialog.' })], came: '', pr: null, ...o });
const pack = (o: Row = {}): Row => ({ id: 'k1', rev: 3, app: 'Harbor', repo: 'example/harbor', who: '', intro: 'Small things I miss in Harbor:', ask: 'Can I PR any of these?', ideas: [idea()], unsafe: [], missing: [], post: 'Small things I miss in Harbor:\n\nFiles open over my diff\n\nCan I PR any of these?', reply: 'File dialog: https://github.com/example/harbor/issues/12', posted_at: null, posted_url: null, ...o });
let w: Row;
const calls: { path: string; body: Row | undefined }[] = [];
function serve(path: string, b: Row): { status?: number; json: unknown } {
  if (path === 'me') return { json: { paired: false } };
  if (path === 'packs') return { json: structuredClone({ packs: w.packs }) };
  const verb = /^packs\/(\w+)$/.exec(path)?.[1];
  if (verb === 'make') { w.packs = [pack({ id: 'k9', rev: 1, app: b.app, repo: b.repo || null, ideas: [], missing: [{ idea: null, what: 'Add the first idea.' }] })]; return { json: w.packs[0] }; }
  if (verb) {
    if (w.no) return { status: 400, json: { error: w.no } };
    const p = w.packs.find((x: Row) => x.id === b.id);
    if (!p || p.rev !== b.rev) return { status: 409, json: { error: 'This changed since you opened it. Look at it again first.' } };
    p.rev++;
    if (verb === 'idea') { const i = p.ideas.find((x: Row) => x.id === b.idea), was = i.beats; Object.assign(i, { line: b.line, title: [b.title, b.title2], beats: b.beats.map(({ from, ...x }: Row, n: number) => ({ ...(was[from] ?? { id: `n${n}`, shot: null, to: null }), ...x })) }); }
    if (verb === 'edit') Object.assign(p, b);
    if (verb === 'bin') w.packs = w.packs.filter((x: Row) => x !== p);
    if (verb === 'out') Object.assign(p, { posted_at: p.posted_at ?? Date.now() - 1000, posted_url: b.url });
    if (verb === 'came') p.ideas[0].came = b.came;
    return { json: p };
  }
  return { json: {} };
}
g.fetch = async (url: string, o?: { body?: string }) => {
  const path = String(url).slice(5), b = o?.body ? JSON.parse(o.body) : undefined;
  calls.push({ path, body: b });
  const r = serve(path, b ?? {}), status = r.status ?? 200;
  return { ok: status < 400, status, json: async () => r.json };
};
takesSeveral();
// A picture that is there at once, for the video on the page.
g.Image = class { onload = () => undefined; naturalWidth = 1600; naturalHeight = 900; set src(_: string) { later(() => this.onload(), 0); } };
g.Path2D = class {};
const app = await (import(pathToFileURL(new URL('../web/app.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')).href) as Promise<any>);
const rest = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => later(r, 1)); };
await rest();
app.S.me = { paired: true, version: '1', settings: { look: 'binary', mode: 'dark', motion: false, blocks: true } };
async function enter(o: Row = {}) {
  for (const d of body.querySelectorAll('dialog')) d.remove();
  body.querySelector('#toasts')!.replaceChildren();
  w = { packs: [], no: null, ...o };
  await app.load('packs');
  app.go('packs');
  await rest();
  calls.length = 0;
}
const page = () => body.querySelector('#v-page')!, dialog = () => body.querySelectorAll('dialog').filter((d) => d.open).at(-1)!, toasts = () => body.querySelector('#toasts')!.textContent;
const find = (name: string, root: El) => root.all().find((e) => ['BUTTON', 'A'].includes(e.tagName) && (e.textContent === name || e.attrs['aria-label'] === name));
const press = async (name: string, root: El = page()) => { const b = find(name, root); assert.ok(b, `something to press that says ${name}, in: ${root.textContent.slice(0, 300)}`); tap(b); /* A browser sends the form its button stands in. The stand-in does that for Enter only. */ if (b.type === 'submit' && !b.disabled) { const f = b.closest('form'); if (f) send(f, 'submit'); } await rest(); };
const box = (label: string, root: El = dialog()) => { const f = root.querySelectorAll('.field').find((e) => e.textContent.startsWith(label)); assert.ok(f, `a box called ${label}`); return f.all().find((e) => ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.tagName))!; };
const sent = (path: string) => calls.filter((c) => c.path === path).map((c) => c.body!);

test('the first one is started from an empty page, and says what comes next', async () => {
  await enter();
  assert.match(page().textContent, /No feedback yet/);
  await press('Start the first one');
  type(box('Its name'), 'Harbor');
  type(box('Where it is on GitHub'), 'example/harbor');
  await press('Start', dialog());
  await rest();
  assert.deepEqual(sent('packs/make'), [{ app: 'Harbor', repo: 'example/harbor' }]);
  assert.match(page().textContent, /1 to do.*Add the first idea\./);
  assert.equal(find('I posted it', page())!.disabled, true, 'nothing goes out before the list is empty');
});
test('a save that is refused keeps the form open with every word, and the next try goes through', async () => {
  await enter({ packs: [pack()], no: 'One line is too long (161 characters, limit 160).' });
  await press('Change it');
  type(box('In one line'), 'A better line');
  type(box('What it says'), 'New words for the first scene');
  await press('Keep it', dialog());
  assert.match(toasts(), /too long/);
  assert.ok(dialog(), 'the form is still there');
  assert.deepEqual([box('In one line').value, box('What it says').value], ['A better line', 'New words for the first scene']);
  w.no = null;
  await press('Keep it', dialog());
  const b = sent('packs/idea').at(-1)!;
  assert.deepEqual([b.id, b.idea, b.rev, b.line, b.beats.map((x: Row) => [x.from, x.say])] as unknown[], ['k1', 'i1', 3, 'A better line', [[0, 'New words for the first scene'], [1, '**Same click,** in a dialog.']]]);
  await rest();
  assert.ok(!dialog(), 'and it closes once it is kept');
});
test('a version that changed meanwhile is not written over, and what was typed is not lost', async () => {
  await enter({ packs: [pack()] });
  await press('Change it');
  type(box('In one line'), 'Typed on an old screen');
  Object.assign(w.packs[0], { rev: 8, ideas: [idea({ line: 'Changed on the phone' })] });
  await press('Keep it', dialog());
  await rest();
  assert.match(toasts(), /changed since you opened it/);
  assert.equal(w.packs[0].ideas[0].line, 'Changed on the phone');
  assert.equal(box('In one line').value, 'Typed on an old screen');
  // The window stands on the newer version now: it says what is there, and the next press goes through.
  assert.match(dialog().textContent, /changed somewhere else after you typed here.*In one line: “Changed on the phone”/);
  await press('Keep it', dialog());
  await rest();
  assert.deepEqual([w.packs[0].ideas[0].line, !!dialog(), sent('packs/idea').map((b) => b.rev)], ['Typed on an old screen', false, [3, 8]]);
  // It goes out with what is there now, and only the version that is on the screen.
  await enter({ packs: [pack()] });
  w.packs[0].rev = 8;
  await press('I posted it');
  type(box('The link of your post'), 'https://x.com/a/status/1');
  await press('It is out', dialog());
  assert.match(toasts(), /changed since you opened it/);
  assert.equal(w.packs[0].posted_at, null);
});
test('words that must not be said cannot be copied', async () => {
  const no = 'It mentions something on your never-say list: harbor.';
  await enter({ packs: [pack({ unsafe: [no], missing: [{ idea: null, what: no }] })] });
  assert.match(page().textContent, /never-say list: harbor/);
  for (const b of ['Copy the post', 'Copy the reply', 'I posted it']) assert.equal(find(b, page())!.disabled, true, b);
  await enter({ packs: [pack()] });
  for (const b of ['Copy the post', 'Copy the reply', 'I posted it']) assert.equal(find(b, page())!.disabled, false, b);
});
test('what GitHub has is shown as text with its links, and the owner says that nobody is on it', async () => {
  const hits = [{ n: 56, kind: 'pr', state: 'open', title: '<b>Open files on top</b>', url: 'https://github.com/example/harbor/pull/56', who: 'someone' }];
  await enter({ packs: [pack({ ideas: [idea({ looked: { words: 'file dialog', at: Date.now(), hits, none: false } })] })] });
  assert.match(page().textContent, /<b>Open files on top<\/b>#56, pull request, open, someone/);
  assert.ok(page().all().some((e) => e.tagName === 'A' && e.href === 'https://github.com/example/harbor/discussions?discussions_q=file%20dialog'));
  // Before it was looked for, its words were not checked, so they are in no link.
  await enter({ packs: [pack({ ideas: [idea()] })] });
  assert.ok(page().all().some((e) => e.tagName === 'A' && e.href === 'https://github.com/example/harbor/discussions'));
});
test('once it is out, it counts what shipped', async () => {
  await enter({ packs: [pack({ posted_at: Date.now() - 9e7, posted_url: 'https://x.com/a/status/1', ideas: [idea({ came: 'shipped' }), idea({ id: 'i2', line: 'Two' })] })] });
  assert.match(page().textContent, /1 of 2 shipped\./);
  assert.ok(!find('Change it', page()), 'what is out stays as it is');
});
test('Escape, a press beside the window and a reload lose no word of a scene, and scenes can be moved', async () => {
  await enter({ packs: [pack()] });
  await press('Change it');
  type(box('What it says'), 'Ten minutes of thought');
  type(box('Seconds'), '5.5');
  const label = box('Label');
  label.value = 'Settings';
  send(label, 'change');
  key('Escape');
  await rest();
  assert.ok(!dialog());
  await press('Change it');
  assert.deepEqual([box('What it says').value, box('Seconds').value, box('Label').value], ['Ten minutes of thought', '5.5', 'Settings']);
  assert.doesNotMatch(dialog().textContent, /changed somewhere else/, 'nothing changed but what was typed here');
  // Moved with the keyboard on its button: the keyboard stays with the scene.
  const down = dialog().querySelector('[data-f="dns1"]')!;
  down.focus();
  key('Enter');
  assert.equal(focused().dataset.f, 'ups1');
  await press('Add a scene', dialog());
  await press('Keep it', dialog());
  assert.deepEqual(sent('packs/idea').at(-1)!.beats.map((x: Row) => [x.from, x.say, x.secs]), [[1, '**Same click,** in a dialog.', 4.5], [0, 'Ten minutes of thought', 5.5], [null, '', 4]]);
  await press('Change it');
  assert.equal(box('What it says').value, '**Same click,** in a dialog.', 'what was sent is not kept twice');
  await press('Cancel', dialog());
});
test('a form that was open while something landed goes through, and nothing from elsewhere is taken out unseen', async () => {
  // A look at GitHub or a picture is a newer version, about the same words.
  await enter({ packs: [pack()] });
  await press('Change it');
  type(box('In one line'), 'Typed while GitHub was asked');
  Object.assign(w.packs[0], { rev: 4 });
  w.packs[0].ideas[0].beats[0].shot = 'f1';
  await app.load('packs');
  await press('Keep it', dialog());
  await rest();
  assert.deepEqual([sent('packs/idea').map((b) => [b.rev, b.line, b.beats[0].from]), !!dialog()], [[[4, 'Typed while GitHub was asked', 0]], false]);
  // Old words from this tab over newer ones: said, and a scene that came from the phone is kept.
  await enter({ packs: [pack()] });
  await press('Change it');
  type(box('What it says'), 'Old words from this tab');
  key('Escape');
  await rest();
  Object.assign(w.packs[0], { rev: 9, ideas: [idea({ beats: [beat({ say: 'Newer from the phone' }), beat({ id: 's2', pill: '', say: 'Same' }), beat({ id: 's3', pill: '', say: 'A third one' })] })] });
  await app.load('packs');
  await press('Change it');
  assert.match(dialog().textContent, /changed somewhere else.*“Newer from the phone”, “Same”, “A third one”/);
  assert.equal(box('What it says').value, 'Old words from this tab');
  await press('Keep it', dialog());
  assert.deepEqual(sent('packs/idea').at(-1)!.beats.map((x: Row) => [x.from, x.say]), [[0, 'Old words from this tab'], [1, '**Same click,** in a dialog.'], [2, 'A third one']]);
  // The other form is the same: the words are said, and can be dropped for what is there now.
  await rest();
  await press('Who and what');
  type(box('Who it is for'), '@old');
  key('Escape');
  await rest();
  Object.assign(w.packs[0], { rev: 20, who: '@newer' });
  await app.load('packs');
  await press('Who and what');
  assert.match(dialog().textContent, /Who it is for: “@newer”/);
  await press('Take what is there now', dialog());
  await rest();
  assert.equal(box('Who it is for').value, '@newer');
  await press('Cancel', dialog());
});
test('a version that went out, or an idea that was taken out, keeps the window and its words', async () => {
  await enter({ packs: [pack()] });
  await press('Change it');
  type(box('In one line'), 'Words to copy');
  Object.assign(w.packs[0], { rev: 5, ideas: [] });
  await press('Keep it', dialog());
  assert.match(toasts(), /taken out meanwhile.*still here/);
  Object.assign(w.packs[0], { rev: 6, posted_at: Date.now() });
  await press('Keep it', dialog());
  assert.match(toasts(), /went out meanwhile.*still here/);
  assert.equal(box('In one line').value, 'Words to copy');
  await press('Cancel', dialog());
});
test('nothing can be copied, saved or posted before the list is empty, and a long post says so', async () => {
  const shut = (names: string[]) => names.map((b) => find(b, page())!.disabled), ALL = ['Copy the post', 'Copy the reply', 'Save the video', 'I posted it'], full = () => idea({ beats: [beat({ shot: 'a' }), beat({ id: 's2', pill: '', shot: 'b' })] });
  await enter({ packs: [pack({ ideas: [full()], missing: [{ idea: null, what: 'The video takes 32.7 seconds, too quick for three ideas.' }] })] });
  assert.deepEqual(shut(ALL), [true, true, true, true]);
  assert.equal(find('Play', page())!.disabled, false);
  assert.match(page().textContent, /1 to do.*too quick for three ideas.*once nothing is left to do/s);
  assert.doesNotMatch(page().textContent, /Ready to post/);
  await enter({ packs: [pack({ ideas: [full()], post: 'x'.repeat(281) })] });
  assert.deepEqual(shut(ALL), [false, false, false, false]);
  assert.match(page().textContent, /Ready to post/);
  assert.match(page().textContent, /281 characters.*More than 280/);
  await enter({ packs: [pack({ post: 'x'.repeat(280) })] });
  assert.doesNotMatch(page().textContent, /More than 280/);
});
test('while it is recorded nothing else draws on it, the line stays through a redraw, and a tab in the back stops it', async () => {
  const doc = g.document, had = { set: g.setInterval, clear: g.clearInterval, rec: g.MediaRecorder, add: doc.addEventListener, off: doc.removeEventListener }, ticks = new Map<number, () => void>(), recs: any[] = [];
  let n = 0;
  g.setInterval = (f: () => void) => { ticks.set(++n, f); return n; };
  g.clearInterval = (k: number) => ticks.delete(k);
  g.MediaRecorder = class { static isTypeSupported = (x: string) => mp4 && x.startsWith('video/mp4;codecs=avc1'); state = 'inactive'; onstop = () => undefined; constructor() { recs.push(this); } start() { this.state = 'recording'; } stop() { this.state = 'inactive'; this.onstop(); } };
  (El.prototype as any).captureStream = () => ({});
  doc.addEventListener = () => undefined;
  doc.removeEventListener = () => undefined;
  let mp4 = false;
  try {
    await enter({ packs: [pack({ id: 'k7', ideas: [idea({ beats: [beat({ shot: 'a' }), beat({ id: 's2', pill: '', shot: 'b' })] })] })] });
    await press('Save the video');
    assert.match(toasts(), /cannot save MP4/);
    assert.equal(recs.length, 0, 'no WebM, which X does not take');
    mp4 = true;
    await press('Save the video');
    const off = () => [find('Save the video', page())!.disabled, find('Play', page())!.disabled], canvas = page().querySelector('.stagepic');
    assert.deepEqual([recs.length, off()], [1, [true, true]]);
    assert.match(page().textContent, /Recording, 0 of 15 s/);
    // An event from an agent, and a newer version: the same canvas goes on, with the same line.
    w.packs[0].rev++;
    await app.load('packs');
    assert.deepEqual([off(), page().querySelector('.stagepic') === canvas], [[true, true], true]);
    assert.match(page().textContent, /Recording, 0 of 15 s/);
    g.document.hidden = true;
    for (const f of [...ticks.values()]) f();
    await rest();
    assert.match(toasts(), /Keep this tab in front, and try again/);
    assert.doesNotMatch(toasts(), /Saved/);
    g.document.hidden = false;
    await rest();
    assert.deepEqual([ticks.size, recs[0].state, off()], [0, 'inactive', [false, false]]);
    assert.doesNotMatch(page().textContent, /Recording/);
  } finally {
    Object.assign(g, { setInterval: had.set, clearInterval: had.clear, MediaRecorder: had.rec });
    Object.assign(doc, { addEventListener: had.add, removeEventListener: had.off, hidden: false });
    delete (El.prototype as any).captureStream;
  }
});
test('what is out still shows its reply, a wrong link can be changed, and it can be thrown away', async () => {
  await enter({ packs: [pack()] });
  await press('I posted it');
  type(box('The link of your post'), 'https://x.com/a/status/1');
  await press('It is out', dialog());
  await rest();
  assert.equal(find('Copy the reply', page())!.disabled, false);
  assert.match(page().textContent, /issues\/12/);
  await press('Change the link');
  assert.equal(box('The link of your post').value, 'https://x.com/a/status/1');
  type(box('The link of your post'), 'https://x.com/a/status/2');
  await press('Keep it', dialog());
  await rest();
  assert.equal(w.packs[0].posted_url, 'https://x.com/a/status/2');
  await press('Fold it up');
  assert.ok(!find('Copy the reply', page()));
  // After a day it is folded by itself.
  await enter({ packs: [pack({ id: 'k3', posted_at: Date.now() - 2 * 86_400_000, posted_url: 'https://x.com/a/status/1' })] });
  assert.ok(!find('Copy the reply', page()));
  await press('Its words and video');
  assert.ok(find('Copy the reply', page()));
  await press('Throw it away');
  await press('Throw it away', dialog());
  await rest();
  assert.deepEqual([sent('packs/bin').length, w.packs.length], [1, 0]);
});
test('results stay unfolded until they are dealt with, in the same words as the list', async () => {
  const hits = [{ n: 56, kind: 'pr', state: 'open', title: 'Open files on top', url: 'https://github.com/example/harbor/pull/56', who: 'someone' }], at = (missing: Row[], none = false) => pack({ ideas: [idea({ looked: { words: 'file dialog', at: Date.now(), hits, none } })], missing }), fold = () => page().querySelectorAll('details').find((e) => e.dataset.f === 'looki1')!.open;
  await enter({ packs: [at([{ idea: 'i1', on: 'look', what: 'Somebody may be on it already: #56. Read that first, then tick “I read them. Nobody is building it yet”.' }])] });
  assert.equal(fold(), true);
  assert.match(page().textContent, /tick “I read them\. Nobody is building it yet”.* I read them\. Nobody is building it yet/);
  await enter({ packs: [at([], true)] });
  assert.equal(fold(), false);
});
test('the pointer is set where the picture is pressed, and by keyboard where the mark stands', async () => {
  await enter({ packs: [pack({ ideas: [idea({ beats: [beat({ shot: 'a', x: 0.5, y: 0.25 }), beat({ id: 's2', pill: '' })] })] })] });
  await press('Before the press. Press to show where the pointer goes');
  const pic = dialog().querySelector('.pointpic')!;
  pic.focus();
  key('ArrowRight');
  key('ArrowDown', { shiftKey: true });
  key('Enter');
  await rest();
  assert.deepEqual(sent('packs/idea').at(-1)!.beats.map((x: Row) => [x.x, x.y]), [[0.51, 0.35], [null, null]]);
  await press('Before the press. Press to show where the pointer goes');
  const again = dialog().querySelector('.pointpic')!;
  again.getBoundingClientRect = () => ({ left: 100, top: 50, width: 400, height: 200 });
  send(again, 'click', { detail: 1, clientX: 200, clientY: 100 });
  await rest();
  assert.deepEqual(sent('packs/idea').at(-1)!.beats[0], { from: 0, pill: 'Today', say: '**Click a file,** and it covers your diff.', secs: 4.5, do: 'click', near: false, x: 0.25, y: 0.25 });
});
test('a photo is turned as it was held before it goes, and anything else goes as it is', async () => {
  const { upright } = await (import(pathToFileURL(new URL('../web/ui.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')).href) as Promise<any>), had = g.createImageBitmap, png = { type: 'image/png' };
  let asked: unknown;
  g.createImageBitmap = async (_: unknown, o: unknown) => { asked = o; return { width: 6000, height: 8000 }; };
  (El.prototype as any).toBlob = function (this: Row, ok: (x: Row) => void, type: string) { ok({ type, size: [this.width, this.height] }); };
  try {
    assert.equal(await upright(png), png);
    assert.deepEqual([await upright({ type: 'image/jpeg' }), asked], [{ type: 'image/jpeg', size: [2880, 3840] }, { imageOrientation: 'from-image' }]);
    g.createImageBitmap = async () => { throw new Error('no'); };
    await assert.rejects(upright({ type: 'image/jpeg' }), /not a picture/);
  } finally {
    g.createImageBitmap = had;
    delete (El.prototype as any).toBlob;
  }
});
test('no name in the styles of this page is taken by another screen', async () => {
  const fs = await import('node:fs'), dir = new URL('../web/', import.meta.url), css = fs.readFileSync(new URL('app.css', dir), 'utf8'), mine = css.slice(css.indexOf('.p-packs .split')), names = new Set([...mine.slice(0, mine.lastIndexOf('.packwords,')).matchAll(/(?:^|[}\n])\.([\w-]+)/g)].map((m) => m[1]!).filter((x) => x !== 'p-packs'));
  assert.ok(names.has('tapmark') && names.has('scenepic'), [...names].join());
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js') && x !== 'packs.js')) for (const n of names) assert.doesNotMatch(fs.readFileSync(new URL(f, dir), 'utf8'), new RegExp(`h\\('\\w*(\\.[\\w-]+)*\\.${n}(?![\\w-])`), `${f} uses .${n}`);
  for (const n of names) assert.doesNotMatch(css.slice(0, css.indexOf('.p-packs .split')), new RegExp(`\\.${n}(?![\\w-])`), `.${n} has a style from another screen`);
});
