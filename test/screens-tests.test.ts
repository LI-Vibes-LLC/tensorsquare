// The screens for model tests and for guesses at a day, inside the real frame (app.js), on the small stand-in for a browser. A made-up server answers. Made-up data only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { body, g, later, send, tap, type, El } from './browser.ts';
import { takesSeveral } from './several.ts';

type Row = Record<string, any>;
const NOW = Date.now(), DAY = 86_400_000, MODELS = [{ name: 'Alder 5.6', agent: 'claudeAgent', model: 'alder-5-6' }, { name: 'Birch 6.3', agent: 'codex', model: 'birch-6-3' }];
const run = (letter: string, o: Row = {}): Row => ({ letter, turn: letter === 'A' ? 0 : 1, ...MODELS[letter === 'A' ? 0 : 1], state: 'done', thread: 't', link: 't3-thread://x', from: NOW - 3e6, to: NOW, minutes: 46, tokens: null, ran: null, ...o });
const one = (o: Row = {}): Row => ({ id: 't1', rev: 3, title: 'A clock of words', question: 'Which clock is nicer?', prompt: 'Make a clock.', minutes: 60, machine: 'm1', t3_project: null, state: 'ready', page: 'open', tries: 1, error: null, runs: [run('A'), run('B', { minutes: 37 })], words: { A: { summary: 'Six lines light up.', wrong: ['Two at once.'] }, B: { summary: 'One sentence.', wrong: [] } }, media: [{ on: 'A', type: 'text', value: 'IT IS NOON', alt: 'Noon' }], notes: [], auto: [], unsourced: [], stand: [], missing: [], posts: [], asked: null, said: null, heard: null, site: null, due: false, ...o });
const onSite = (was: string, o: Row = {}): Row => ({ id: 't1', kind: 'test', state: 'live', was, onSite: 1, rev: 1, url: 'https://harbor.example/tests/clock/', votes: { A: 61, B: 39, tie: 4 }, publishedAt: NOW - 2 * DAY, ...o });
const call = (o: Row = {}): Row => { const d = Math.floor(NOW / DAY); return { id: 'c1', what: 'The next Alder', unit: 'date', status: 'open', closes_at: NOW + 40 * DAY, shown: true, ref: null, result: null, asked: [{ name: 'Alder', status: null, error: null }, { name: 'Birch', status: 'failed', error: 'It never started.' }], guesses: [{ who: 'You', mine: true, value: d + 20, because: null, at: NOW, stale: false }], ...o }; };
let w: Row;
const calls: { path: string; body: Row | undefined }[] = [];
function serve(path: string, b: Row): { status?: number; json: unknown } {
  if (path === 'me') return { json: { paired: false } };
  if (path === 'tests') return { json: structuredClone({ tests: w.tests, models: w.models, projects: [{ machine: 'm1', id: 'p1', title: 'Harbor', key: 'h' }], machines: [{ id: 'm1', label: 'Laptop', signedIn: true }] }) };
  if (path === 'site') return { json: structuredClone({ site: w.site, items: w.items, board: w.board }) };
  if (path.startsWith('hear?')) return { json: { heard: structuredClone(w.heard), hidden: 0, visits: [], projects: [] } };
  if (path.startsWith('learn?')) return { json: { calls: structuredClone(w.calls), closedTotal: w.calls.filter((c: Row) => c.status === 'closed').length, scores: [], days: w.days, board: w.stamp ?? 'now', models: w.models, stops: [], patterns: [], goals: [], ripple: [], account: [] } };
  if (path.startsWith('agents?')) return { json: [{ agent: 'claudeAgent', name: 'One', models: ['alder-5-6', 'claude-cedar-4-1'] }] };
  if (path === 'settings/set') { w.models = b.patch.contenders; return { json: { ...app.S.me.settings, contenders: w.models } }; }
  const verb = /^tests\/(\w+)$/.exec(path)?.[1];
  if (verb === 'make') { const t = one({ id: 't9', rev: 1, state: 'draft', title: b.title || 'A new test', prompt: '', runs: [], words: { A: null, B: null }, media: [], heard: b.heard ?? null, said: b.heard ? { handle: 'example_ana', text: 'A clock please' } : null }); w.tests.push(t); return { json: t }; }
  if (verb) {
    const t = w.tests.find((x: Row) => x.id === b.id);
    if (!t || t.rev !== b.rev) return { status: 409, json: { error: 'This test changed since you opened it.' } };
    if (verb === 'edit') Object.assign(t, { title: b.title, words: b.words ?? t.words, prompt: b.prompt ?? t.prompt, rev: t.rev + 1 });
    if (verb === 'start') { if (w.no) return { status: 409, json: { error: w.no } }; Object.assign(t, { state: 'running', rev: t.rev + 1, runs: [run('A', { state: 'runs', from: NOW - 12 * 60_000 }), run('B', { state: 'waits', thread: null, link: null })] }); }
    return { json: t };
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
const app = await (import(pathToFileURL(new URL('../web/app.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')).href) as Promise<any>), tests = await (import(pathToFileURL(new URL('../web/tests.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')).href) as Promise<any>);
const rest = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => later(r, 1)); };
await rest();
app.S.me = { paired: true, version: '1', settings: { look: 'binary', mode: 'dark', motion: false, blocks: true } };
async function enter(o: Row = {}, view = 'tests') {
  for (const d of body.querySelectorAll('dialog')) d.remove();
  body.querySelector('#toasts')!.replaceChildren();
  w = { site: { repo: 'example/harbor', address: 'https://harbor.example', speaks: true, hasKey: true, mailKey: 'works', trouble: null }, items: [], board: false, heard: [], tests: [], models: MODELS, calls: [], days: [], no: null, ...o };
  delete app.S.me.settings.contenders;
  await app.load('tests', 'site', 'hear', 'learn');
  app.go(view);
  await rest();
  calls.length = 0;
}
const page = () => (app.S.view === 'home' ? body.querySelector('#panel')! : body.querySelector('#v-page')!), dialog = () => body.querySelectorAll('dialog').filter((d) => d.open).at(-1)!, toasts = () => body.querySelector('#toasts')!.textContent;
const names = (root: El) => root.all().filter((e) => e.tagName === 'BUTTON' || (e.tagName === 'A' && e.href)).map((e) => e.textContent || e.attrs['aria-label']);
const press = async (name: string, root: El = page()) => { const b = root.all().find((e) => (e.tagName === 'BUTTON' || e.tagName === 'A') && (e.textContent === name || e.attrs['aria-label'] === name)); assert.ok(b, `something to press that says ${name}, in: ${root.textContent.slice(0, 700)}`); const f = b.tagName === 'BUTTON' && b.type === 'submit' ? b.closest('form') : null; if (f) send(f, 'submit'); else tap(b); await rest(); };
const box = (label: string, root: El = dialog()) => { const f = root.querySelectorAll('.field').find((e) => e.textContent.startsWith(label)); assert.ok(f, `a box called ${label}`); return f.all().find((e) => ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.tagName))!; };
const sent = (path: string) => calls.filter((c) => c.path === path).map((c) => c.body!);

test('A new test is nothing until it is kept or started, and then it is one test, also when the first try is refused', async () => {
  await enter({ no: 'The prompt names one of the two.' });
  await press('New test');
  await press('Keep it for later', dialog());
  assert.equal(sent('tests/make').length, 1);
  await enter({ no: 'The prompt names one of the two.' });
  await press('New test');
  assert.deepEqual(sent('tests/make'), [], 'looking at the form makes nothing');
  type(box('Its name'), 'A clock');
  type(box('What should they make?'), 'Make a clock.');
  await press('Start the test', dialog());
  assert.match(toasts(), /names one of the two/);
  assert.ok(dialog(), 'the form stays, with what was typed');
  w.no = null;
  await press('Start the test', dialog());
  assert.equal(sent('tests/make').length, 1, 'the second try is the same test');
  const e = sent('tests/edit').at(-1)!;
  assert.deepEqual([e.title, e.prompt, e.models.map((m: Row) => m.name), e.machine, e.t3Project, e.minutes], ['A clock', 'Make a clock.', ['Alder 5.6', 'Birch 6.3'], 'm1', '', 60]);
  await rest();
  assert.match(page().textContent, /A clock is running\./);
  assert.match(page().textContent, /At work for 12 minutes.*Waits for its turn/);
  assert.ok(names(page()).includes('End A now'));
});
test('Each stage has its one next step, and says what is still missing', async () => {
  const main = () => page().querySelectorAll('.btn.main').map((b) => b.textContent);
  const want: [Row, string[], RegExp][] = [
    [{ missing: ['Show what B made: a film, a picture, a link or words.'] }, [], /1 to do.*Show what B made: a film/],
    [{}, ['Make its page'], /Ready for your website/],
    [{ site: onSite('open', { state: 'preview', onSite: null, votes: null }) }, ['Go to its page'], /Its page waits for your yes/],
    [{ site: onSite('open') }, [], /People are voting.*A 61.*4 ties.*39 B/],
    [{ site: onSite('open'), due: true }, ['Show who was who'], /A day has passed/],
    [{ site: onSite('revealed'), page: 'revealed' }, [], /Everybody knows who was who/],
  ];
  for (const [o, mains, says] of want) {
    await enter({ tests: [one(o)] });
    assert.deepEqual(main(), mains, JSON.stringify(o));
    assert.match(page().textContent, says);
  }
  // One that is over is one line with who won.
  await enter({ tests: [one({ site: onSite('closed'), page: 'closed' })] });
  assert.match(page().textContent, /Over.*A clock of words.*Alder 5\.6 won, 61 to 39/);
  await enter({ tests: [one()], site: null });
  assert.deepEqual(main(), ['Connect your website']);
});
test('Showing who was who says it first, names the version, and a changed test is not shown', async () => {
  await enter({ tests: [one({ site: onSite('open'), due: true })] });
  await press('Show who was who');
  assert.match(dialog().textContent, /A was Alder 5\.6, B was Birch 6\.3\. It goes to your website right away/);
  assert.deepEqual(sent('tests/reveal'), []);
  await press('Show it', dialog());
  await rest();
  assert.deepEqual(sent('tests/reveal'), [{ id: 't1', rev: 3 }]);
  await enter({ tests: [one({ site: onSite('open'), due: true })] });
  w.tests[0].rev = 8;
  await press('Show who was who');
  await press('Show it', dialog());
  await rest();
  assert.match(toasts(), /changed since you opened it/);
});
test('The form sends what it shows: the two models a draft had, and one alone stays alone', async () => {
  const four = [...MODELS, { name: 'Cedar 4.1', agent: 'claudeAgent', model: 'cedar-4-1' }, { name: 'Dogwood 2', agent: 'codex', model: 'dogwood-2' }], go = (i: number, letter: string) => run(letter, { ...four[i], state: 'waits' });
  for (const [runs, want] of [[[go(2, 'A'), go(3, 'B')], ['Cedar 4.1', 'Dogwood 2']], [[go(3, 'A')], ['Dogwood 2']]] as [Row[], string[]][]) {
    await enter({ models: four, tests: [one({ state: 'draft', words: { A: null, B: null }, media: [], runs })] });
    await press('Open');
    const shown = [box('One of them').value, box('Against').value].filter((v) => v !== 'none').map((v) => v.split('|')[2]);
    await press('Start the test', dialog());
    assert.deepEqual([shown, sent('tests/edit').at(-1)!.models.map((m: Row) => m.name)], [want, want]);
  }
});
test('The words window never writes old words over newer ones: it opens again on the newest, with what was typed', async () => {
  await enter({ tests: [one()] });
  await press('Change the words');
  Object.assign(w.tests[0], { rev: 9, words: { A: { summary: 'Seven lines light up.', wrong: [] }, B: { summary: 'One sentence.', wrong: [] } } });
  type(box('Anything else people should know'), 'Both saw one example.');
  await press('Save', dialog());
  await rest();
  assert.match(toasts(), /changed since you opened it/);
  assert.equal(box('What it made').value, 'Seven lines light up.');
  assert.equal(box('Anything else people should know').value, 'Both saw one example.');
  await press('Save', dialog());
  assert.deepEqual([sent('tests/edit').at(-1)!.rev, sent('tests/edit').at(-1)!.words.A.summary, sent('tests/edit').at(-1)!.notes], [9, 'Seven lines light up.', 'Both saw one example.']);
});
test('One that stopped can go on, begin anew or go, and names nobody who is not at work. End says whom it means', async () => {
  await enter({ tests: [one({ state: 'stopped', error: 'T3 Code does not know the task of B any more.', runs: [run('A'), run('B', { state: 'runs' })] })] });
  assert.deepEqual(names(page().querySelector('.card')!).filter((n) => !/T3 Code/.test(n!)), ['Go on', 'Start over', 'Throw it away']);
  await enter({ tests: [one({ state: 'running', runs: [run('A', { state: 'runs', asked: true, waiting: false }), run('B', { state: 'waits' })] })] });
  assert.doesNotMatch(page().textContent, /Nobody answers in a test/);
  await press('End A now');
  await press('End it', dialog());
  await rest();
  assert.deepEqual(sent('tests/end'), [{ id: 't1', rev: 3, letter: 'A' }]);
  await enter({ tests: [one({ runs: [run('A'), run('B', { state: 'broke', minutes: 4 })] })] });
  assert.match(page().textContent, /Birch 6\.3ended early, after 4 minutes/);
});
test('A loop plays by itself, and stands still for somebody who wants no motion. Without a film nothing can be made', async () => {
  const loop = { on: 'A', type: 'loop', value: 'f1.mp4', still: 'f2.jpg', secs: 12, alt: 'Six lines' }, film = () => page().querySelector('video')! as any, root = g.document.documentElement;
  root.dataset.motion = 'on';
  await enter({ tests: [one({ media: [loop] })] });
  assert.deepEqual([film().attrs.src ?? film().src, film().attrs.poster ?? film().poster, film().attrs.autoplay !== undefined || film().autoplay === true, film().attrs.controls !== undefined], ['/files/f1.mp4', '/files/f2.jpg', true, false]);
  assert.match(page().textContent, /Plays by itself, 12 seconds\. Six lines/);
  root.dataset.motion = 'off';
  await enter({ tests: [one({ media: [loop] })] });
  assert.deepEqual([film().attrs.autoplay, film().attrs.controls !== undefined || film().controls === true], [undefined, true]);
  await press('Make a loop');
  assert.match(dialog().textContent, /A loop of what B made.*It stays on this computer/);
  assert.equal(dialog().querySelector('button[type=submit]')!.disabled, true, 'no film yet');
  const cuts = () => dialog().querySelectorAll('option').map((o) => o.textContent);
  assert.deepEqual([cuts()[0], cuts().length], ['The whole picture', 4]);
  // The site has shapes of its own, one for each letter: then that is what the form begins with.
  await enter({ tests: [one()], site: { ...w.site, loops: { A: { w: 576, h: 720 }, B: { w: 360, h: 720 } } } });
  await press('Make a loop', page().querySelectorAll('.vs')[1]!);
  assert.deepEqual([cuts()[0], box('Its cut').value], ['As your website wants it, 360 × 720', 'site']);
  await enter({ tests: [one({ media: [loop], page: 'revealed', site: onSite('revealed') })] });
  assert.ok(!names(page()).some((n) => /loop/.test(n!)), 'it stays as people voted on it');
});
test('A loop is made while the form is held, told in quarters, and a closed window ends it without a word', async () => {
  const now = performance.now, every = g.setInterval, shown = w.site, P = El.prototype as any;
  let at = 0, tick = () => undefined as void;
  performance.now = () => at * 1000;
  g.setInterval = (f: () => void) => { tick = f; return 1; };
  P.toBlob = (f: (b: Blob) => void) => f(new Blob(['still']));
  P.captureStream = () => ({});
  g.MediaRecorder = class { static isTypeSupported = () => true; state = 'inactive'; ondataavailable: any; onstop: any; start() { this.state = 'recording'; } stop() { this.state = 'inactive'; later(() => { this.ondataavailable({ data: new Blob(['film']) }); this.onstop(); }, 0); } };
  const begin = async () => {
    await press('Make a loop', page().querySelectorAll('.vs')[1]!);
    const film = dialog().querySelector('video')! as any, file = box('The film') as any;
    Object.assign(film, { videoWidth: 640, videoHeight: 360, duration: 20, currentTime: 2, play: async () => undefined, pause() {} });
    file.files = [new Blob(['x'])];
    send(file, 'change');
    send(film, 'loadeddata');
    type(box('What it shows'), 'A clock');
    await press('Make the loop', dialog());
    assert.deepEqual([file.disabled, box('Its cut').disabled], [true, true], 'nobody swaps the film under it');
    const said: string[] = [];
    return { file, said, go: (secs: number) => { for (let i = 0; i < secs; i++) { at++; film.currentTime++; tick(); const s = dialog().querySelector('[role=status]')!.textContent; if (s !== said.at(-1)) said.push(s); } } };
  };
  try {
    await enter({ tests: [one()], site: { ...shown, loops: null } });
    let run = await begin();
    run.go(8);
    await press('Cancel', dialog());
    tick();
    await rest();
    assert.deepEqual([sent('tests/loop'), toasts()], [[], '']);
    run = await begin();
    run.go(12);
    for (let i = 0; i < 4; i++) await rest();
    assert.deepEqual(run.said.map((s) => s.replace(/\. Keep.*/, '')), ['Making it: 0%', 'Making it: 25%', 'Making it: 50%', 'Making it: 75%', 'Making it: 100%']);
    assert.deepEqual([sent('tests/loop').map((b) => [b.on, b.alt, Buffer.from(b.film, 'base64').toString()]), toasts()], [[['B', 'A clock', 'film']], 'It plays by itself on the page']);
  } finally { performance.now = now; g.setInterval = every; delete P.toBlob; delete P.captureStream; delete g.MediaRecorder; }
});
test('A site that has not said that it plays loops may show nothing there, and the form and the test say so', async () => {
  const loop = { on: 'A', type: 'loop', value: 'f1.mp4', still: 'f2.jpg', secs: 12, alt: 'Six lines' }, text = { on: 'B', type: 'text', value: 'NOON', alt: 'Noon' }, cuts = { ...w.site, loops: { A: { w: 576, h: 720 } } }, silentSite = { ...w.site, loops: null };
  await enter({ tests: [one({ media: [loop, text] })], site: silentSite });
  assert.match(page().textContent, /Of A there is only a loop, and your website has not said that it plays loops\. Look at the preview/);
  await press('Make a loop');
  assert.match(dialog().textContent, /has not said that it plays loops\. Show a picture or a link as well/);
  for (const o of [{ tests: [one({ media: [loop, { ...text, on: 'A' }] })], site: silentSite }, { tests: [one({ media: [loop, text] })], site: cuts }, { tests: [one({ media: [loop, text], site: onSite('open') })], site: silentSite }]) { await enter(o); assert.doesNotMatch(page().textContent, /only a loop/); }
  await enter({ tests: [one({ media: [loop, text] })], site: cuts });
  await press('Make a loop', page().querySelectorAll('.vs')[1]!);
  assert.doesNotMatch(dialog().textContent, /has not said/);
});
test('What somebody asked for stands beside the prompt, and is not in it', async () => {
  const wish = { id: 'h1', kind: 'request', platform: 'site', handle: 'example_ana', text: 'A clock please', at: NOW, status: 'new', topic: 'model test', reply: null, others: [], idea: null, test: null, url: null, email: null };
  await enter({ heard: [wish] });
  await press('Make it a test');
  await new Promise((r) => later(r, 20));
  assert.deepEqual(sent('tests/make'), [{ heard: 'h1' }]);
  assert.match(dialog().textContent, /What @example_ana asked for\. The models do not see it\..*A clock please/);
  assert.equal(box('What should they make?').value, '');
  await enter({ heard: [wish] }, 'hear');
  assert.ok(names(page()).includes('Make it a model test'));
});
test('Models are chosen from what T3 Code has, with a name that people can read', async () => {
  assert.deepEqual(['claude-opus-5-6', 'gpt-6.3-astra', 'grok-build', 'claude-haiku-5-5[1m]'].map(tests.nice), ['Opus 5.6', 'GPT 6.3 Astra', 'Grok Build', 'Haiku 5.5']);
  await enter({ models: [] });
  await press('Choose them');
  await rest();
  assert.equal(box('The name people read').placeholder, 'Alder 5.6');
  await press('Add it', dialog());
  await rest();
  assert.deepEqual(sent('settings/set'), [{ patch: { contenders: [MODELS[0]] } }]);
  assert.match(dialog().textContent, /Alder 5\.6alder-5-6, with One/);
});
test('A guess at a day: the row says who is off by how much, asks the models, and takes the day it came out', async () => {
  const d = Math.floor(NOW / DAY);
  await enter({ calls: [call(), call({ id: 'c2', what: 'Birch 6.3', status: 'closed', result: d - 5, asked: [], guesses: [{ who: 'You', mine: true, value: d - 9 }, { who: 'Birch', mine: false, value: d - 4 }] })], days: [{ who: 'Birch', mine: false, n: 1, off: 1 }, { who: 'You', mine: true, n: 1, off: 4 }] }, 'learn');
  assert.match(page().textContent, /Beat the Market.*Birchusually 1 day off.*Youusually 4 days off/);
  assert.match(page().textContent, /You .*, 4 days off\. Birch .*, 1 day off/);
  assert.match(page().textContent, /Birch did not answer: It never started\./);
  assert.ok(!page().textContent.includes('Settled'), 'days are not mixed with the other results');
  await press('Ask again');
  assert.deepEqual(sent('learn/ask'), [{ id: 'c1' }]);
  type(page().all().find((e) => e.attrs['aria-label'] === 'The day of The next Alder')!, '2026-12-20');
  await press('It came out');
  assert.deepEqual(sent('learn/close'), [{ id: 'c1', result: '2026-12-20' }]);
  await press('On the board');
  assert.deepEqual(sent('learn/show'), [{ id: 'c1', shown: false }]);
  await enter({ calls: [call()], board: true, items: [{ id: 'board', kind: 'board', state: 'live', can: [], title: 'Beat the Market' }] }, 'learn');
  await press('Take the new board to your website');
  assert.deepEqual(sent('learn/site'), [{ seen: 'now' }], 'the board that was on the screen, and no other');
  // The reason a model gave is read before it is public: beside the guess, and where Publish is.
  const why = { who: 'Birch', mine: false, value: Math.floor(NOW / DAY) + 9, because: 'A quiet spring.' };
  await enter({ calls: [call({ shown: false, guesses: [why] })], items: [{ id: 'board', kind: 'board', state: 'live', can: [], title: 'Beat the Market' }], board: true }, 'learn');
  assert.match(page().textContent, /Birch: A quiet spring\./);
  assert.ok(names(page()).includes('Take the new board to your website'), 'also when the last guess was taken off it');
  await enter({ items: [{ id: 'board', kind: 'board', slug: 'board', rev: 2, title: 'Beat the Market', summary: '1 open, 0 settled', section: 'tests', state: 'preview', piece: null, url: 'https://harbor.example/board/', previewUrl: null, onSite: 1, can: ['publish', 'back', 'drop'], votes: null, updatedAt: NOW, publishedAt: NOW, error: null, stale: false, guesses: [{ what: 'The next Alder', guesses: [{ who: 'Birch', day: '2027-01-31', because: 'A quiet spring.' }] }] }] }, 'site');
  assert.match(page().querySelector('.yes')!.textContent, /The next Alder.*Birch, Jan 31, 2027: A quiet spring\./);
});
test('On the website’s page a test leads back to the test, and only its address is changed there', async () => {
  const i = { id: 't1', kind: 'test', slug: 'clock', rev: 2, title: 'A clock of words', summary: 'Which clock is nicer?', section: 'tests', state: 'preview', piece: null, url: null, previewUrl: 'https://p.example/tests/clock/', onSite: null, can: ['publish', 'edit', 'drop'], votes: null, updatedAt: NOW, publishedAt: null, error: null, stale: false };
  await enter({ items: [i], tests: [one()] }, 'site');
  assert.deepEqual(names(page().querySelector('.yes')!), ['Publish', 'See the preview', 'The test', 'Change its address']);
  await press('Change its address');
  assert.equal(dialog().querySelectorAll('.field').length, 1);
  type(box('End of its address'), 'word-clock');
  await press('Save', dialog());
  assert.deepEqual(sent('site/edit'), [{ id: 't1', rev: 2, slug: 'word-clock' }]);
});
