// A press that waits sends what stood there when it was pressed, and words typed after it are neither sent nor lost. Every form with something to wait for, on the stand-in for a browser. Made-up words only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { body, El, g, later, send, tap, type } from './browser.ts';

type Reply = unknown | ((b: any) => unknown);
const replies: Record<string, Reply> = {}, calls: { path: string; body: any }[] = [], gates = new Map<string, Promise<void>>();
g.fetch = async (url: string, o: any = {}) => {
  const p = String(url).replace(/^\/api\//, ''), name = p.split('?')[0]!, b = typeof o.body === 'string' ? JSON.parse(o.body) : null;
  calls.push({ path: name, body: b });
  await gates.get(name);
  const r = (replies[p] ?? replies[name] ?? {}) as Reply, v = typeof r === 'function' ? r(b) : r, status = (v as any)?.$status ?? 200;
  return { ok: status < 400, status, json: async () => structuredClone(v) };
};
/** Holds the answers of one kind back, until \`go\`. */
const hold = (name: string) => { let go = () => {}; gates.set(name, new Promise<void>((ok) => { go = ok; })); return () => { gates.delete(name); go(); }; };
const web = path.join(import.meta.dirname, '..', 'web'), load = (f: string): Promise<any> => import(pathToFileURL(path.join(web, f)).href), nap = (ms = 5) => new Promise((ok) => later(ok, ms));
const ui = await load('ui.js'), layer = body.querySelector('#layer')!, toasts = body.querySelector('#toasts')!;
/** The box that is typed into, by its name. The last one is the one on top. */
const box = (k: string) => layer.querySelectorAll('[data-keep]').filter((e) => e.dataset.keep === k).at(-1)!, button = (t: string | RegExp) => layer.querySelectorAll('button').filter((b) => (typeof t === 'string' ? b.textContent === t : t.test(b.textContent))).at(-1)!, submit = () => send(layer.querySelectorAll('form').at(-1)!, 'submit'), last = (p: string) => calls.findLast((c) => c.path === p)?.body, dialogs = () => layer.querySelectorAll('dialog').length;
const project = { key: 'general', name: 'General', links: [] }, make = { machines: [{ id: 'm1', label: 'Laptop', status: 'ok', signedIn: true }], projects: [{ machine: 'm1', id: 'p1', key: 'general', title: 'Shop' }], tasks: [], questions: [], memory: [] };
const ctx = (data: object = {}) => ({ S: { me: { settings: {} }, data: { make, bank: { projects: [project], facts: [], totals: {} }, ...data } }, load: async () => undefined, render: () => undefined, go: () => undefined }) as any;
afterEach(async () => { for (const d of layer.querySelectorAll('dialog')) d.close(); await nap(); ui.forgetAll(); calls.length = 0; gates.clear(); for (const k of Object.keys(replies)) delete replies[k]; });

test('What is settled is what stood there at the press, and the words typed since keep their project and subject', async () => {
  const bank = await load('bank.js'), c = ctx();
  replies.source = { standing: null };
  replies['bank/settle'] = (b: any) => ({ id: 'f1', ...b });
  bank.settle(c, { project: 'general', kind: 'rule', subject: 'Tuesday', statement: 'Send on Tuesday.' });
  type(box('se:new:e'), 'Not on holidays');
  const go = hold('source');
  submit();
  await nap();
  type(box('se:new:t'), 'Unfinished Wednesday draft');
  type(box('se:new:e'), 'Nor in August');
  go();
  await nap(20);
  assert.deepEqual([last('bank/settle').statement, last('bank/settle').exception, last('bank/settle').subject], ['Send on Tuesday.', 'Not on holidays', 'Tuesday']);
  assert.equal(dialogs(), 1, 'it stays open');
  // Nothing is drawn under a keyboard. When the typing pauses it is, with the letters that came in the meantime.
  type(box('se:new:t'), 'Unfinished Wednesday draft, and more');
  await nap(1400);
  assert.equal(box('se:new:t').value, 'Unfinished Wednesday draft, and more');
  assert.match(layer.textContent, /Settled as it was when you pressed/);
  assert.deepEqual(['p', 's', 't', 'k', 'e'].map((k) => ui.typed(`se:new:${k}`, null)), ['general', 'Tuesday', 'Unfinished Wednesday draft, and more', 'rule', 'Nor in August']);
  // A press of its own sends the rest.
  submit();
  await nap(20);
  assert.deepEqual([last('bank/settle').statement, last('bank/settle').project, last('bank/settle').subject], ['Unfinished Wednesday draft, and more', 'general', 'Tuesday']);
  assert.equal(dialogs(), 0);
  assert.equal(ui.typed('se:new:t', null), null);
});
test('Also over the question whether it replaces what stands, and with “Keep both”', async () => {
  const bank = await load('bank.js');
  replies.source = { standing: { id: 'old', statement: 'Send on Monday.', exception: null } };
  replies.asks = { asks: ['When do we send?'], rev: 'r1' };
  replies['bank/settle'] = (b: any) => ({ id: 'f2', ...b });
  bank.settle(ctx(), { project: 'general', kind: 'rule', subject: 'Sending', statement: 'Send on Tuesday.' });
  submit();
  await nap(20);
  assert.match(layer.textContent, /What you wrote, “Send on Tuesday\.”, replaces it/);
  ui.setTyped('se:new:t', 'Something half written');
  tap(button('Keep both'));
  await nap(20);
  assert.deepEqual([last('bank/settle').statement, last('bank/settle').subject, last('bank/settle').standing, last('bank/settle').asks], ['Send on Tuesday.', 'Send on Tuesday.', null, []]);
  assert.deepEqual([ui.typed('se:new:t'), ui.typed('se:new:s')], ['Something half written', 'Sending']);
});
test('A change goes on from what was just settled', async () => {
  const bank = await load('bank.js');
  replies.asks = { asks: [], rev: 'r1' };
  replies['bank/settle'] = (b: any) => ({ id: 'new1', project: b.project, kind: b.kind, subject: b.subject, statement: b.statement, value: b.value ?? null, exception: null, due: null, because: null, level: 'settled', status: 'current' });
  bank.settle(ctx(), { id: 'old1', project: 'general', kind: 'decision', subject: 'Price', statement: 'Pro is $29.', value: '$29', exception: null, due: null, status: 'current', replacing: true });
  await nap();
  type(box('se:c:old1:t'), 'Pro is $31.');
  const go = hold('bank/settle');
  submit();
  await nap();
  type(box('se:c:old1:t'), 'Pro is $33.');
  go();
  await nap(20);
  assert.equal(calls.find((x) => x.path === 'bank/settle')!.body.statement, 'Pro is $31.');
  submit();
  await nap(20);
  assert.deepEqual([last('bank/settle').statement, last('bank/settle').replaces, last('bank/settle').standing], ['Pro is $33.', 'new1', 'new1']);
});
test('Whoever changes only the sentence sees its value go along, and what was typed into the box of the value stays', async () => {
  const bank = await load('bank.js'), price = (o: object = {}) => ({ id: 'old1', project: 'general', kind: 'decision', subject: 'Price', statement: 'Pro is $29.', value: '$29', exception: null, due: null, status: 'current', replacing: true, ...o });
  replies.asks = { asks: [], rev: 'r1' };
  replies['bank/settle'] = (b: any) => ({ id: 'new1', ...b, level: 'settled', status: 'current' });
  bank.settle(ctx(), price());
  await nap();
  for (const [t, v] of [['Pro is $4', '$4'], ['Pro is $49.', '$49'], ['Pro is free.', ''], ['Pro is $49 a month.', '$49']] as const) { type(box('se:c:old1:t'), t); assert.equal(box('se:c:old1:v').value, v, t); }
  submit();
  await nap(20);
  assert.deepEqual([last('bank/settle').statement, last('bank/settle').value], ['Pro is $49 a month.', '$49']);
  // Typed by the owner: it is not written over, and it is sent even when it is what stood there before.
  bank.settle(ctx(), price({ id: 'old2' }));
  await nap();
  type(box('se:c:old2:t'), 'Pro is $49 from March.');
  type(box('se:c:old2:v'), '$29');
  type(box('se:c:old2:t'), 'Pro is $59 from March.');
  submit();
  await nap(20);
  assert.deepEqual([last('bank/settle').statement, last('bank/settle').value], ['Pro is $59 from March.', '$29']);
  // Nothing changed but the reason: the value is left out, so it stays.
  bank.settle(ctx(), price({ id: 'old3' }));
  await nap();
  type(box('se:c:old3:w'), 'Nobody bought the cheaper plan');
  submit();
  await nap(20);
  assert.equal(last('bank/settle').value, undefined);
  // A suggestion without a value of its own does not bring the one of what it replaces.
  bank.settle(ctx(), price({ id: 'sug1', status: 'suggested', replacing: undefined, statement: 'Pro is $39.', value: null, standing: { id: 'old3', statement: 'Pro is $29.', value: '$29', exception: null, due: null } }));
  await nap();
  assert.equal(box('se:s:sug1:v').value, '$39');
  submit();
  await nap(20);
  assert.equal(last('bank/settle').value, '$39');
});
test('A sentence from the search box does not mix with a draft that was never sent', async () => {
  const bank = await load('bank.js');
  ui.setTyped('se:new:t', 'Orders need a deposit'), ui.setTyped('se:new:e', 'Not for schools'), ui.setTyped('se:new:p', 'general');
  bank.settleThis(ctx(), 'The shop opens at ten');
  assert.deepEqual([box('se:new:t').value, box('se:new:e').value], ['The shop opens at ten', '']);
  assert.match(layer.textContent, /did not send it: “Orders need a deposit”/);
  tap(button('Put it back'));
  assert.deepEqual([box('se:new:t').value, box('se:new:e').value], ['Orders need a deposit', 'Not for schools']);
  assert.match(layer.textContent, /did not send it: “The shop opens at ten”/);
  tap(button('Throw it away'));
  assert.doesNotMatch(layer.textContent, /did not send it/);
  assert.equal(ui.typed('se:new:t'), 'Orders need a deposit');
});
test('Words typed while a task was starting stay open, and the next request puts them aside instead of writing over them', async () => {
  const { startDialog } = await load('make.js'), c = ctx();
  replies['task/start'] = { machine: 'm1', thread_id: 't1' };
  replies.agents = [];
  ui.setTyped('start', 'First request');
  startDialog(c, 'First request');
  await nap();
  const go = hold('task/start');
  tap(button('Start'));
  await nap();
  type(box('st:text'), 'Notes typed during start');
  go();
  await nap(20);
  assert.equal(last('task/start').message, 'First request');
  assert.equal(dialogs(), 1, 'it stays open with them');
  assert.match(toasts.textContent, /Started\. What you typed since then is still here/);
  assert.equal(ui.typed('start', ''), '', 'the request that was sent is not in the box any more');
  for (const d of layer.querySelectorAll('dialog')) d.close();
  await nap();
  startDialog(c, 'Second request');
  assert.equal(box('st:text').value, 'Second request');
  assert.match(layer.textContent, /did not send it: “Notes typed during start”/);
  tap(button('Put it back'));
  assert.equal(box('st:text').value, 'Notes typed during start');
  tap(button('Put it back'));
  assert.equal(box('st:text').value, 'Second request');
  // Sent: the one that was put aside is still offered the next time.
  tap(button('Start'));
  await nap(20);
  assert.equal(last('task/start').message, 'Second request');
  for (const d of layer.querySelectorAll('dialog')) d.close();
  await nap();
  startDialog(c, 'Third request');
  assert.match(layer.textContent, /Notes typed during start/);
});
test('A link that was shared here before does not hide the new one', async () => {
  const { dropDialog } = await load('loop.js'), c = ctx({ loop: { aims: [], finds: [] } });
  dropDialog(c, 'https://example.com/one');
  layer.querySelector('dialog')!.close();
  await nap();
  dropDialog(c, 'https://example.com/two');
  assert.equal(box('lp:shared').value, 'https://example.com/two');
  assert.match(layer.textContent, /example\.com\/one/);
});
test('What was pasted for the Loop is read at the press, also when a goal has to be made first', async () => {
  const { dropDialog } = await load('loop.js'), c = ctx({ loop: { aims: [], finds: [], on: true } });
  replies['loop/bring'] = { added: 1, here: 0, bare: 0, lost: 0 };
  replies['loop/read'] = {};
  dropDialog(c, 'A post worth keeping');
  const go = hold('loop/aim');
  tap(button('Sort it now'));
  await nap();
  type(box('lp:shared'), 'Another thought');
  go();
  await nap(20);
  assert.equal(last('loop/bring').text, 'A post worth keeping');
  assert.deepEqual([ui.typed('lp:shared'), dialogs()], ['Another thought', 1]);
});
test('A page that changed, or was typed on while it was saved, opens again with those words', async () => {
  const site = await load('site.js'), item = { id: 'it1', rev: '1', kind: 'page', title: 'About', summary: 'We bake.', slug: 'about', section: 'news', state: 'draft', can: ['edit'], updatedAt: Date.now() }, data = { site: { site: { address: 'https://example.com', repo: 'me/site' }, items: [item] } }, c = ctx(data);
  c.S.data.site = data.site;
  const saved = { ...item, rev: '2', title: 'About us' };
  replies['site/edit'] = saved;
  c.load = async () => { c.S.data.site.items = [saved]; };
  const card = body.querySelector('#app')!;
  card.replaceChildren(site.page(c));
  const change = card.querySelectorAll('button').find((b) => /Change/.test(b.textContent))!;
  tap(change);
  type(box('si:it1:1:title'), 'About us');
  const go = hold('site/edit');
  submit();
  await nap();
  type(box('si:it1:1:summary'), 'We bake bread.');
  go();
  await nap(20);
  assert.equal(last('site/edit').title, 'About us');
  assert.equal(box('si:it1:2:summary').value, 'We bake bread.');
  replies['site/edit'] = { $status: 409, error: 'It changed.' };
  c.load = async () => { c.S.data.site.items = [{ ...saved, rev: '3' }]; };
  submit();
  await nap(20);
  assert.equal(box('si:it1:3:summary').value, 'We bake bread.');
  assert.match(toasts.textContent, /It changed/);
  card.replaceChildren();
});
test('A change asked of an agent is the one that was typed when it was pressed, though the words are saved first', async () => {
  const share = await load('share.js'), piece = { id: 'pc1', rev: 'a', takes: 0, kind: 'post', status: 'ready', title: 'A post', body: { text: 'Old words' }, origin: { from: [], lessons: [] }, unsourced: [], sources: [], numbers: [], guessed: [], updated_at: Date.now(), stand: [] }, c = ctx({ share: { pieces: [piece] } });
  replies['share/edit'] = { ...piece, rev: 'b', body: { text: 'My words' } };
  replies['share/revise'] = { ...piece, rev: 'c', status: 'making' };
  await share.studio(c, 'pc1');
  type(box('s:pc1:text'), 'My words');
  type(box('s:pc1:chg'), 'Make it shorter');
  const go = hold('share/edit');
  send(layer.querySelectorAll('form').find((f) => /Change it/.test(f.textContent))!, 'submit');
  await nap();
  ui.setTyped('s:pc1:chg', 'And sadder');
  go();
  await nap(20);
  assert.equal(last('share/revise').change, 'Make it shorter');
  assert.equal(ui.typed('s:pc1:chg'), 'And sadder');
});
test('Whatever is typed after a press stays whole, and what is a change of something keeps only what is new', () => {
  ui.setTyped('a', '1'), ui.setTyped('b', '2');
  const form = ui.snap(['a', 'b']);
  ui.setTyped('b', '3');
  assert.equal(form.forget(), false);
  assert.deepEqual([ui.typed('a'), ui.typed('b')], ['1', '3']);
  const each = ui.snap(['a', 'b'], true);
  ui.setTyped('b', '4');
  assert.equal(each.forget(), false);
  assert.deepEqual([ui.typed('a', null), ui.typed('b')], [null, '4']);
});
test('A report is read whole before it can go to GitHub, what is typed meanwhile stays, and nothing of it outlives its window', async () => {
  const { reportDialog } = await load('report.js'), draft = (b: any, id = 'own') => ({ id, at: 1, title: 'It stops', area: b.area ?? 'unsure', masked: 1, cut: false, said: 'What it printed', url: 'https://github.com/LI-Vibes-LLC/tensorsquare/issues/new?template=bug.yml', fields: { what: b.what, steps: b.steps, install: 'By hand', version: '1', area: 'Not sure', logs: 'TensorSquare 1\n\nWhat it printed' }, known: { newer: null, guide: [], issues: [{ n: 7, title: '<b>Same</b>', open: true, url: 'https://github.com/x' }], looked: true } });
  const c = ctx({ make: { ...make, report: null, erased: 0 } }), part = (k: string) => layer.querySelectorAll('textarea').filter((e: any) => e.dataset.f === `report-${k}`).at(-1)!, out = () => button(/^Take it to GitHub/) as any;
  replies.report = { draft: null, erased: 0 };
  replies['report/make'] = (b: any) => draft(b);
  await reportDialog(c);
  type(part('what'), 'It stops.');
  type(part('steps'), '1. Press.');
  type(part('logs'), 'password hunter2hunter');
  const go = hold('report/make');
  submit();
  await nap();
  type(part('what'), 'It stops, and more');
  go();
  await nap(20);
  assert.deepEqual([last('report/make').what, part('what').value], ['It stops.', 'It stops, and more']);
  submit();
  await nap(20);
  assert.equal(last('report/make').what, 'It stops, and more');
  assert.match(layer.textContent, /Nothing was sent\./);
  assert.match(layer.textContent, /takes this text to GitHub/);
  assert.match(layer.textContent, /It stops, and more[\s\S]*1\. Press\.[\s\S]*TensorSquare 1/);
  assert.match(layer.textContent, /#7 <b>Same<\/b>/, 'a title from outside is text');
  const went: string[] = [], shut: number[] = [];
  g.open = () => ({ opener: 1, location: { replace: (x: string) => went.push(x) }, close: () => shut.push(1) });
  tap(out());
  await nap(20);
  assert.deepEqual([went, shut], [['https://github.com/LI-Vibes-LLC/tensorsquare/issues/new?template=bug.yml'], []]);
  // From now on nobody says that nothing was sent.
  assert.match(layer.textContent, /GitHub has this text now/);
  assert.doesNotMatch(layer.textContent, /Nothing was sent/);
  // A click beside the window, or Escape, does not throw away what stands only there.
  const d = layer.querySelectorAll('dialog').at(-1)!;
  send(d, 'click');
  assert.equal(send(d, 'cancel').defaultPrevented, true);
  assert.equal(dialogs(), 1);
  // Back to the form, closed, and opened again: it begins empty, and the browser kept none of it.
  tap(button('Change it'));
  assert.deepEqual([part('what').value, part('logs').value], ['It stops, and more', 'What it printed']);
  tap(button('Close'));
  await nap(20);
  await reportDialog(c);
  assert.deepEqual([part('what').value, part('steps').value, part('logs').value], ['', '', '']);
  const e = layer.querySelectorAll('dialog').at(-1)!;
  assert.equal(send(e, 'cancel').defaultPrevented, false, 'an empty one closes as every window does');
  assert.deepEqual(ui.typedLike('report'), [], 'nothing of it is in what this browser keeps over a reload');
});
test('A report that was dropped, replaced or is older than something forgotten cannot go out of a window that is still open', async () => {
  const { reportDialog } = await load('report.js'), draft = (id: string) => ({ id, at: 1, title: 'T', area: 'unsure', masked: 0, cut: false, said: '', url: 'https://github.com/LI-Vibes-LLC/tensorsquare/issues/new?what=Forgotten', fields: { what: 'Forgotten', steps: '1.', install: '', version: '1', area: '', logs: '' }, known: { newer: null, guide: [], issues: [], looked: true } });
  const out = () => button(/^Take it to GitHub/) as any;
  const went: string[] = [], shut: number[] = [];
  g.open = () => ({ opener: 1, location: { replace: (x: string) => went.push(x) }, close: () => shut.push(1) });
  // The page may not have heard of it yet. So the Square is asked at the press.
  for (const now of [{ draft: null, erased: 3 }, { draft: draft('b'), erased: 3 }, { draft: draft('a'), erased: 4 }]) {
    replies.report = { draft: draft('a'), erased: 3 };
    await reportDialog(ctx({ make: { ...make, report: { id: 'a', at: 1 }, erased: 3 } }));
    assert.ok(out());
    replies.report = now;
    tap(out());
    await nap(20);
    assert.equal(dialogs(), 0, JSON.stringify(now));
  }
  assert.deepEqual([went, shut.length], [[], 3]);
  replies.report = { draft: draft('a'), erased: 3 };
  // Taken to GitHub: it does not wait here any more, so another task can write one.
  calls.length = 0;
  await reportDialog(ctx({ make: { ...make, report: { id: 'a', at: 1 }, erased: 3 } }));
  tap(out());
  await nap(20);
  assert.deepEqual([went.length, last('report/drop')], [1, { id: 'a' }]);
  tap(button('Close'));
  await nap();
  assert.equal(dialogs(), 0);
  // Dropped in this window: only the very one that was read.
  const c = ctx({ make: { ...make, report: { id: 'a', at: 1 }, erased: 3 } });
  await reportDialog(c);
  tap(button('Drop it'));
  await nap(20);
  assert.deepEqual([last('report/drop'), dialogs()], [{ id: 'a' }, 0]);
});
test('A value the owner typed or emptied is never guessed over, and what the box shows is what is settled', async () => {
  const bank = await load('bank.js'), price = (o: object = {}) => ({ id: 'v1', project: 'general', kind: 'decision', subject: 'Price', statement: 'Pro is $29.', value: '$29', exception: null, due: null, status: 'current', replacing: true, ...o });
  replies.asks = { asks: [], rev: 'r1' };
  replies['bank/settle'] = (b: any) => ({ id: 'n1', ...b, level: 'settled', status: 'current' });
  bank.settle(ctx(), price());
  await nap();
  type(box('se:c:v1:v'), '');
  for (const s of ['Pro is $4', 'Pro is ', 'Pro is $49.']) type(box('se:c:v1:t'), s);
  assert.equal(box('se:c:v1:v').value, '', 'emptied, and it stays empty');
  submit();
  await nap(20);
  assert.equal(last('bank/settle').value, '');
  bank.settle(ctx(), price({ id: 'v2' }));
  await nap();
  type(box('se:c:v2:v'), '$59');
  for (const s of ['Pro is $5', 'Pro is $59', 'Pro is $69.']) type(box('se:c:v2:t'), s);
  submit();
  await nap(20);
  assert.equal(last('bank/settle').value, '$59');
  // A suggestion with a value of its own, in the same words as what stands: the owner wants the one that stands.
  bank.settle(ctx(), price({ id: 's9', status: 'suggested', replacing: undefined, value: '$49', standing: { id: 'v1', statement: 'Pro is $29.', value: '$29', exception: null, due: null } }));
  await nap();
  type(box('se:s:s9:v'), '$29');
  submit();
  await nap(20);
  assert.equal(last('bank/settle').value, '$29');
});
test('Nothing in any screen reads a box again after it waited', () => {
  // These read what was typed since on purpose. What a recording said is put behind it, and what a page or a decision has no place for any more goes along to where it has.
  const may = ['five.js typed(k, \'\')', 'bank.js typed(\'pr:text\', \'\')', 'bank.js typed(K(k)', 'site.js typed(k(x)'], bad: string[] = [];
  for (const f of fs.readdirSync(web).filter((x) => x.endsWith('.js') && x !== 'ui.js')) {
    const s = fs.readFileSync(path.join(web, f), 'utf8');
    for (const m of s.matchAll(/async (?:function (\w+))?\([^)]*\)(?: =>)? \{/g)) {
      if (['studio', 'episode', 'openTask', 'typePlan', 'reportDialog'].includes(m[1]!)) continue; // they open a window, and each press in it is looked at by itself
      let n = 1, i = m.index + m[0].length;
      const from = i;
      for (; n && i < s.length; i++) n += s[i] === '{' ? 1 : s[i] === '}' ? -1 : 0;
      const text = s.slice(from, i), first = text.search(/\bawait\b/), wait = first < 0 ? text.length : text.indexOf(';', first);
      for (const r of text.slice(wait).matchAll(/(?<![\w.])(?:typed|snap)\([^)]*\)/g)) if (!may.includes(`${f} ${r[0]}`)) bad.push(`${f}:${s.slice(0, from + wait + r.index).split('\n').length} ${r[0]}`);
    }
  }
  assert.deepEqual(bad, []);
});
test('A browser that keeps nothing starts all the same, and says that a reload loses what is typed', async () => {
  const was = g.sessionStorage;
  const again = (n: string) => import(`${pathToFileURL(path.join(web, 'ui.js')).href}?${n}`) as Promise<any>;
  try {
    const no = () => { throw new Error('Storage unavailable'); };
    for (const [n, s] of [['blocked', { getItem: no, setItem: no }], ['full', { getItem: () => null, setItem: no }]] as const) {
      g.sessionStorage = s;
      toasts.replaceChildren();
      const u = await again(n);
      u.setTyped('a', 'Some words');
      assert.equal(u.typed('a'), 'Some words');
      assert.match(toasts.textContent, /not keeping what you type. A reload loses it/);
    }
    Object.defineProperty(g, 'sessionStorage', { configurable: true, get: no });
    assert.equal((await again('none')).typed('a', 'nothing'), 'nothing');
    for (const [i, s] of ['not json', '{"a":1}', 'null', '[1,["b","kept"],[3,4]]'].entries()) {
      Object.defineProperty(g, 'sessionStorage', { configurable: true, writable: true, value: { getItem: () => s, setItem() {} } });
      const u = await again(`odd${i}`);
      assert.equal(u.typed('a', null), null, s);
      assert.equal(u.typed('b', null), i === 3 ? 'kept' : null);
    }
  } finally {
    Object.defineProperty(g, 'sessionStorage', { configurable: true, writable: true, value: was });
  }
});
void El;
