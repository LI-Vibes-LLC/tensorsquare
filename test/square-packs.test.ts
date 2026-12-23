// Feedback for an app the owner uses: what is missing, what is looked up, what goes out and what came of it. Made-up data, no GitHub.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
// @ts-expect-error: plain JavaScript with no type declarations, on purpose.
import { BOX, draw, faults, fit, problems, ready, timeline } from '../web/stage.js';
import { png } from './site-parts.ts';
import { scrub } from '../src/square/scrub.ts';
import { KEY, shop } from './square-parts.ts';

const hit = (n: number, o: object = {}) => ({ number: n, title: `Thing ${n}`, state: 'open', user: { login: 'someone' }, ...o });
async function desk(t: TestContext) {
  const s = await shop(t, { demo: false }), asked: string[] = [], hub = s.p.github as any;
  let prs: object[] = [], issues: object[] = [];
  hub.fetch = async (url: string, o: RequestInit) => {
    asked.push(`${o.method ?? 'GET'} ${decodeURIComponent(url)}`);
    return new Response(JSON.stringify({ items: url.includes('pull-request') ? prs : issues }), { headers: { 'content-type': 'application/json' } });
  };
  let p = await s.post('packs/make', { app: 'Harbor', repo: 'https://github.com/Example/Harbor' });
  /** Presses something and keeps the version that came back, as the screen does. */
  const go = async (what: string, body: object = {}) => {
    const r = await s.post(`packs/${what}`, { id: p.id, rev: p.rev, ...body });
    if (r.status === 200 && r.ideas) p = r;
    return r;
  };
  const picture = async (beat: number, side: string, o: Record<string, string> = {}, mime = 'image/png', data: Buffer = Buffer.from(png(90), 'base64')) => {
    const r = await fetch(`${s.base}/api/upload?${new URLSearchParams({ for: p.id, role: 'scene', idea: p.ideas[0].id, beat: String(beat), side, rev: String(p.rev), ...o })}`, { method: 'POST', headers: { origin: s.base, cookie: s.cookie, 'content-type': mime }, body: new Uint8Array(data) }), j = await r.json() as any;
    if (r.ok) p = j;
    return { ...j, status: r.status };
  };
  const form = (o: object = {}) => ({ idea: p.ideas[0].id, bug: false, name: 'File dialog', title: 'Open files', title2: 'in a dialog.', line: 'Files open over my diff.', refs: '#12, 34', history: 'Asked for twice.', sure: true, beats: p.ideas[0].beats.map((b: any, from: number) => ({ ...b, from, say: b.pill === 'Today' ? '**Click a file,** and it covers your diff.' : '**Same click,** in a dialog.', x: 0.5, y: 0.25 })), ...o });
  return { ...s, asked, go, picture, form, hub, now: () => p, github: (a: object[], b: object[]) => { prs = a; issues = b; } };
}

test('an idea goes out only when nothing a maintainer would ask is left open', async (t) => {
  const d = await desk(t);
  assert.equal(d.now().repo, 'example/harbor');
  await d.go('add', { line: 'Files open over my diff' });
  const left = () => d.now().missing.map((m: any) => m.what).join('\n');
  for (const x of [/title/, /not so/, /GitHub first/, /no number/, /better way/, /today/]) assert.match(left(), x);
  assert.match((await d.go('out', { url: 'https://x.com/a/status/1' })).error, /Not yet/);
  assert.equal((await d.go('idea', d.form())).status, 200);
  for (const [n, side] of [[0, 'shot'], [0, 'to'], [1, 'shot']] as const) assert.equal((await d.picture(n, side)).status, 200);
  assert.match(left(), /^Look for it on GitHub first\.$/);
  // Somebody has it open already: it says so before anything else, and only the owner can say that it is something else.
  d.github([hit(56)], [hit(12)]);
  assert.equal((await d.go('look', { idea: d.now().ideas[0].id, words: 'file "dialog" is:closed' })).status, 200);
  assert.match(left(), /on it already: #56/);
  assert.equal((await d.go('none', { idea: d.now().ideas[0].id, on: true })).status, 200);
  assert.equal(left(), '');
  // The post has no link in it. The reply has them all.
  assert.equal(d.now().post, 'Small things I miss in Harbor:\n\nFiles open over my diff\n\nCan I PR any of these?');
  assert.match(d.now().reply, /^File dialog: https:\/\/github\.com\/example\/harbor\/issues\/12 https:\/\/github\.com\/example\/harbor\/issues\/34\nAsked for twice\.$/);
  assert.doesNotMatch(d.now().post, /https?:/);
  const r = await d.go('out', { url: 'https://x.com/a/status/1' });
  assert.ok(r.posted_at);
  assert.equal((await d.go('idea', d.form())).status, 409, 'what went out stays as it went out');
  assert.equal((await d.go('came', { idea: d.now().ideas[0].id, came: 'shipped', pr: 77 })).ideas[0].came, 'shipped');
});

test('GitHub is only read, with plain words, and what strangers wrote stays text', async (t) => {
  const d = await desk(t);
  await d.go('add', { line: 'One' });
  d.github([hit(1, { pull_request: { merged_at: '2026-01-01' }, state: 'closed' })], [hit(2, { title: '<img src=x onerror=alert(1)>' })]);
  const r = await d.go('look', { idea: d.now().ideas[0].id, words: 'open repo:evil/other "x"' });
  assert.ok(d.asked.length === 2 && d.asked.every((x) => x.startsWith('GET ') && x.includes('repo:example/harbor')), d.asked.join('\n'));
  assert.ok(!d.asked.some((x) => /repo:evil/.test(x)), 'a filter that was typed is only a word');
  assert.deepEqual(r.ideas[0].looked.hits.map((x: any) => [x.n, x.kind, x.state]), [[1, 'pr', 'merged'], [2, 'issue', 'open']]);
  assert.equal(r.ideas[0].looked.hits[0].url, 'https://github.com/example/harbor/pull/1');
});

test('three ideas at most, an old screen is refused, and pictures go when nothing shows them', async (t) => {
  const d = await desk(t), files = () => fs.readdirSync(path.join(d.dataDir, 'files')).length;
  await d.go('add', { line: 'One' });
  const old = d.now().rev;
  await d.go('add', { line: 'Two' });
  await d.go('add', { line: 'Three' });
  assert.match((await d.go('add', { line: 'Four' })).error, /Three is the most/);
  assert.equal((await d.go('add', { line: 'x', rev: old })).status, 409);
  await d.picture(0, 'shot');
  await d.picture(0, 'shot');
  assert.equal(files(), 1, 'the newer picture took the place of the older');
  await d.picture(1, 'shot');
  await d.go('idea', d.form({ beats: [{ ...d.form().beats[1], from: 1 }] }));
  assert.equal(files(), 1, 'a scene that was taken out takes its picture along');
  assert.equal(d.now().ideas[0].beats[0].near, false, 'all of the picture, unless the owner wants it close');
  assert.equal((await d.picture(4, 'shot')).status, 404);
  assert.equal((await d.picture(0, 'shot', {}, 'image/svg+xml', Buffer.from('<svg></svg>'))).status, 415);
  assert.equal((await d.go('bin')).status, 200);
  assert.equal(files(), 0);
  assert.deepEqual((await d.get('packs')).packs, []);
});

const SAID = 'The ViridianHarbor launch moves to the second week of March.';
/** Ready to go out: its words, its number, its pictures, and GitHub was asked. */
async function whole(d: Awaited<ReturnType<typeof desk>>, o: object = {}) {
  await d.go('add', { line: 'Files open over my diff' });
  await d.go('idea', d.form(o));
  await d.picture(0, 'shot');
  await d.picture(1, 'shot');
  await d.go('look', { idea: d.now().ideas[0].id, words: 'file dialog' });
}
const kept = (d: Awaited<ReturnType<typeof desk>>) => fs.readdirSync(path.join(d.dataDir, 'files')).length;

test('a save that is refused takes no picture with it, and two scenes never share one', async (t) => {
  const d = await desk(t);
  await whole(d);
  const one = d.form().beats[1], was = d.now().ideas[0];
  for (const bad of [{ title: 'x'.repeat(41) }, { line: '' }, { refs: 'twelve' }, { history: 'x'.repeat(601) }]) assert.equal((await d.go('idea', d.form({ ...bad, beats: [{ ...one, from: 1 }] }))).status, 400);
  assert.deepEqual([kept(d), d.now().ideas[0]], [2, was]);
  assert.equal((await fetch(`${d.base}/files/${was.beats[0].shot}`, { headers: { cookie: d.cookie } })).status, 200);
  assert.match((await d.go('idea', d.form({ beats: [{ ...one, from: 1 }, { ...one, from: 1 }] }))).error, /stand there once/);
  // A new one takes the place of the old one, and only of that one.
  await d.picture(0, 'shot');
  assert.deepEqual([kept(d), d.now().ideas[0].beats[1].shot], [2, was.beats[1].shot]);
});

test('what must not be said is found in the post, the reply and the scenes, and is not sent to GitHub', async (t) => {
  const d = await desk(t), key = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
  await whole(d);
  assert.deepEqual([d.now().missing, d.now().unsafe], [[], []]);
  await d.post('settings/set', { patch: { neverSay: 'ViridianHarbor' } });
  await d.post('bank/forget', { evidence: (d.p.bank.addEvidence({ project: KEY, source: 'note', author: 'Owner', role: 'owner', text: 'The TangerineLedger prices rise thirty percent before next autumn.' }) as any).id });
  const beats = (say: string) => d.form().beats.map((b: any, i: number) => (i ? { ...b, say } : b)), forgotten = 'The TangerineLedger prices rise thirty percent before next autumn.';
  for (const [o, want] of [[{ line: 'ViridianHarbor opens over my diff' }, /never-say list: viridianharbor/i], [{ history: `The key is ${key}` }, /a key or a password/], [{ beats: beats('Now in ViridianHarbor') }, /never-say/], [{ title: 'ViridianHarbor' }, /never-say/], [{ history: forgotten }, /asked to forget/]] as const) {
    await d.go('idea', d.form(o));
    assert.match(d.now().missing[0]?.what ?? '', want, JSON.stringify(o));
    assert.equal(d.now().unsafe.length, 1);
    assert.equal((await d.go('out', { url: 'https://x.com/a/status/1' })).status, 409);
  }
  const before = d.asked.length;
  for (const words of ['ViridianHarbor menu', key, forgotten.slice(0, 100)]) assert.match((await d.go('look', { idea: d.now().ideas[0].id, words })).error, /^Not sent to GitHub\./);
  assert.equal(d.asked.length, before, 'nothing left the machine');
});

test('forgotten words go from feedback that waits, with its pictures. What is out stays, without what was looked for', async (t) => {
  const d = await desk(t), ev = () => (d.p.bank.addEvidence({ project: KEY, source: 'note', author: 'Owner', role: 'owner', text: SAID }) as any).id, rows = () => JSON.stringify(d.p.db.all('SELECT * FROM packs'));
  // One is out. Only a title that GitHub gave holds the words.
  d.github([], [hit(12, { title: SAID })]);
  await whole(d);
  await d.go('none', { idea: d.now().ideas[0].id, on: true });
  await d.go('out', { url: 'https://x.com/a/status/1' });
  const out = d.now();
  // One waits, and holds them in what the owner typed.
  d.github([], []);
  const w = await d.post('packs/make', { app: 'Harbor', repo: 'example/harbor' });
  await d.post('packs/add', { id: w.id, rev: w.rev, line: SAID });
  const old = d.p.db.get('SELECT * FROM packs WHERE id = ?', w.id)!, id = ev(), first = await d.get(`forgets?evidence=${id}`);
  assert.deepEqual([...first.other].sort(), ['what you looked for on GitHub', 'your feedback for Harbor']);
  assert.equal((await d.post('bank/forget', { evidence: id })).status, 200);
  assert.equal(rows().includes('ViridianHarbor'), false);
  const left = (await d.get('packs')).packs;
  assert.deepEqual([left.length, left[0].id, left[0].post, left[0].reply, kept(d)], [1, out.id, out.post, out.reply, 2], 'what is public stays as it went out');
  // A backup from before brings it back, and it goes again.
  d.p.db.run(`INSERT INTO packs(${Object.keys(old).join(', ')}) VALUES(${Object.keys(old).map(() => '?').join(', ')})`, ...Object.values(old) as any[]);
  scrub(d.p.db, d.p.files, d.p.bank);
  assert.equal(rows().includes('ViridianHarbor'), false);
});

test('an answer from GitHub that comes too late changes nothing', async (t) => {
  const d = await desk(t), ask = d.hub.fetch;
  await whole(d);
  let meanwhile: () => Promise<unknown> = async () => undefined;
  d.hub.fetch = async (...a: unknown[]) => { const now = meanwhile; meanwhile = async () => undefined; await now(); return ask(...a); };
  const p = d.now();
  meanwhile = () => d.post('packs/out', { id: p.id, rev: p.rev, url: 'https://x.com/a/status/1' });
  d.github([], [hit(99)]);
  assert.match((await d.post('packs/look', { id: p.id, rev: p.rev, idea: p.ideas[0].id, words: 'something else' })).error, /It went out while/);
  const now = (await d.get('packs')).packs[0];
  assert.deepEqual([!!now.posted_at, now.ideas[0].looked.words, now.reply], [true, 'file dialog', p.reply]);
});

test('the same words give the same video, and it says what makes a video too long or too full', () => {
  const beat = (o: object = {}) => ({ pill: 'Today', say: '**Click a file,** and it covers your diff.', secs: 4, shot: 'a', steps: [{ at: 1.5, do: 'click', x: 10, y: 10, to: 'b' }], ...o }), one = (o: object = {}) => ({ name: 'N', title: ['Open files', 'in a dialog.'], refs: ['#1'], beats: [beat(), beat({ pill: undefined })], ...o });
  const pack = (ideas: object[]) => ({ app: 'Harbor', shot: [1440, 810], ideas });
  assert.deepEqual(problems(pack([one()])), []);
  const tl = timeline(ready(pack([one(), one(), one()])));
  assert.deepEqual(tl.parts.map((p: any) => p.kind), ['card', 'beat', 'beat', 'card', 'beat', 'beat', 'card', 'beat', 'beat', 'close']);
  assert.ok(Math.abs(tl.parts.reduce((n: number, p: any) => n + p.secs, 0) - tl.secs) < 1e-9);
  const bad = problems(pack([one({ refs: [], beats: [beat({ pill: undefined, say: 'one two three four five six seven eight nine ten' }), beat({ secs: 7 }), beat({ steps: [{ at: 3.9, do: 'click', x: 5000, y: 1 }] })] })])).join('\n');
  for (const x of [/10 words/, /no issue/, /today first/, /six seconds/, /too late/, /outside/]) assert.match(bad, x);
});

const left = (d: Awaited<ReturnType<typeof desk>>) => d.now().missing.map((m: any) => m.what).join('\n');
test('another repository is looked at again, also when it changes while GitHub is asked', async (t) => {
  const d = await desk(t), ask = d.hub.fetch;
  d.github([], [hit(12, { html_url: 'https://github.com/example/harbor/issues/12' })]);
  await whole(d);
  assert.equal(left(d), '');
  const who = (repo: string) => ({ app: 'Harbor', repo, who: '', intro: d.now().intro, ask: d.now().ask });
  await d.go('edit', { ...who('example/harbor'), who: '@someone' });
  assert.equal(left(d), '', 'the same place keeps what was found');
  await d.go('edit', who('other/project'));
  assert.match(left(d), /^Look for it on GitHub first\.$/);
  assert.match(d.now().reply, /github\.com\/other\/project\/issues\/12/);
  assert.doesNotMatch(d.now().reply, /example/);
  const p = d.now();
  d.hub.fetch = async (...a: unknown[]) => { d.hub.fetch = ask; await d.post('packs/edit', { id: p.id, rev: p.rev, ...who('third/one') }); return ask(...a); };
  assert.match((await d.post('packs/look', { id: p.id, rev: p.rev, idea: p.ideas[0].id, words: 'file dialog' })).error, /changed where the app is/);
  assert.equal((await d.get('packs')).packs[0].ideas[0].looked, null);
});

test('one of those that were found clears its line, and only a tick clears an open pull request', async (t) => {
  const d = await desk(t), id = () => d.now().ideas[0].id;
  await whole(d);
  d.github([hit(9, { state: 'closed' })], [hit(77)]);
  await d.go('look', { idea: id(), words: 'file dialog' });
  assert.match(left(d), /^Read what was found\. Use one as its number, or tick “I read them\. Nobody is building it yet”\.$/);
  await d.go('idea', d.form({ refs: '77' }));
  assert.equal(left(d), '');
  d.github([hit(56), hit(57)], [hit(77)]);
  await d.go('look', { idea: id(), words: 'file dialog' });
  assert.match(left(d), /on it already: #56, #57\. Read that first, then tick “I read them\. Nobody is building it yet”\.$/);
  assert.equal(d.now().missing[0].on, 'look');
  await d.go('none', { idea: id(), on: true });
  assert.equal(left(d), '');
  assert.ok(fs.readFileSync(new URL('../web/packs.js', import.meta.url), 'utf8').includes("'I read them. Nobody is building it yet'"), 'the box on the page says the same');
});

test('stars and a second line do not hide what must not be said', async (t) => {
  const d = await desk(t), said = 'The TangerineLedger prices rise thirty percent before autumn.';
  await whole(d);
  await d.post('settings/set', { patch: { neverSay: 'Acme Corp' } });
  await d.post('bank/forget', { evidence: (d.p.bank.addEvidence({ project: KEY, source: 'note', author: 'Owner', role: 'owner', text: said }) as any).id });
  const beats = (say: string) => d.form().beats.map((b: any, i: number) => (i ? { ...b, say } : b));
  for (const [o, want] of [[{ beats: beats('**Click Acme** Corp here') }, /never-say list: acme corp/i], [{ title: 'Click Acme', title2: 'Corp here' }, /never-say/], [{ line: 'In **Acme** Corp' }, /never-say/], [{ beats: beats('**The TangerineLedger prices** rise thirty percent before autumn.') }, /asked to forget/], [{ title: 'The TangerineLedger prices rise', title2: 'thirty percent before autumn.' }, /asked to forget/]] as const) {
    await d.go('idea', d.form(o));
    assert.match(d.now().unsafe.join(), want, JSON.stringify(o));
  }
  await d.go('idea', d.form());
  assert.deepEqual(d.now().unsafe, []);
});

test('what the video needs is in the one list, with the scene as the form counts it', async (t) => {
  const d = await desk(t), of = (o: object, ...rest: object[]) => d.form({ beats: [{ ...d.form().beats[0], ...o }, d.form().beats[1], ...rest] });
  await whole(d);
  assert.equal(left(d), '');
  await d.go('idea', of({ secs: 8 }));
  assert.match(left(d), /^Scene 1 shows today for 8\.0 seconds\. 6 at most/);
  assert.match((await d.go('out', { url: 'https://x.com/a/status/1' })).error, /^Not yet: Scene 1/);
  await d.go('idea', of({ secs: 1.5 }));
  assert.match(left(d), /^Scene 1 is over before its words are read\. Give it 2\.4 seconds\.$/);
  // One without a picture is not in the video. It is said, and the ones after it keep their number.
  const [a, b] = d.form().beats;
  await d.go('idea', d.form({ beats: [{ ...a, from: null, say: 'New' }, { ...a, from: 0, secs: 4.5 }, { ...b, from: 1, secs: 1.5 }] }));
  assert.match(left(d), /^Scene 1 has no picture yet, so the video leaves it out\. Fill it, or take it out\.\nScene 3 is over before/);
  const s = d.now().ideas[0].beats;
  assert.deepEqual([s.length, new Set(s.map((x: any) => x.id)).size, s[1].id, s[2].id], [3, 3, a.id, b.id], 'a scene is known wherever it stands');
  await d.go('idea', d.form({ beats: [{ ...b, from: 2, say: 'Same click', secs: 4.5 }, { ...a, from: 1, say: 'Today it covers', secs: 4.5 }] }));
  assert.equal(left(d), 'Show how it is today first. Move scene 2 up.');
  assert.equal(d.now().ideas[0].beats[0].id, b.id);
  await d.go('idea', d.form({ title: 'one two three four five', title2: 'six seven eight nine ten', beats: [{ ...a, from: 1, say: 'Today', secs: 6 }, { ...b, from: 0, say: 'Same', secs: 8 }] }));
  assert.equal(left(d), 'Its title is 10 words. Nine at most.');
});

test('three ideas with the lengths they begin with are ready, and too quick is said when all is there', async (t) => {
  const d = await desk(t);
  await d.go('edit', { app: 'Harbor', repo: '', who: '', intro: 'Three:', ask: 'Can I?' });
  for (const line of ['One', 'Two', 'Three']) await d.go('add', { line });
  const all = async (secs?: number) => { for (const i of d.now().ideas) await d.go('idea', { ...d.form(), idea: i.id, refs: '', beats: i.beats.map((b: any, from: number) => ({ ...b, from, say: 'Look here', ...(secs ? { secs } : {}) })) }); };
  await all(3);
  assert.doesNotMatch(left(d), /too quick/, 'nobody knows how long it will be');
  for (const i of d.now().ideas) for (const n of ['0', '1']) await d.picture(Number(n), 'shot', { idea: i.id });
  assert.equal(left(d), 'The video takes 26.7 seconds, too quick for three ideas. Give some scenes more time, until it takes 35.');
  await all(4.5);
  assert.equal(left(d), '');
  await all(8);
  assert.match(left(d), /takes 56\.7 seconds\. 55 at most/);
});

test('trouble with GitHub is said in words that fit a look', async (t) => {
  const d = await desk(t), ask = d.hub.fetch;
  await whole(d);
  const look = async (answer: () => Response) => { d.hub.fetch = async () => answer(); return (await d.go('look', { idea: d.now().ideas[0].id, words: 'x' })).error; }, wait = (s: number) => () => new Response('{}', { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + s) } });
  assert.equal(await look(() => new Response('{}', { status: 422 })), 'GitHub shows no repository called example/harbor. A private one needs a key, in Settings. You can change the name under “Who and what”.');
  assert.equal(await look(wait(40)), 'GitHub takes only a few searches a minute. Look again in a minute.');
  assert.equal(await look(() => { throw new Error('off'); }), 'GitHub did not answer. Try again in a moment.');
  d.hub.fetch = ask;
  await d.post('github/key', { key: `github_pat_${'a'.repeat(30)}` });
  assert.match(await look(() => new Response('{}', { status: 422 })), /The key may not cover it/);
  assert.equal(await look(wait(170)), 'GitHub takes only a few searches a minute. Look again in 3 minutes.');
  // The same questions elsewhere: no word about a key to somebody who has one.
  d.hub.fetch = async () => wait(170)();
  assert.equal((await d.post('github/add', { repo: 'example/shop' })).error, 'GitHub answers no more questions this hour. Try again in 3 minutes.');
});

test('words that GitHub reads as a filter are only words, and a hit from elsewhere is dropped', async (t) => {
  const d = await desk(t);
  await d.go('add', { line: 'One' });
  d.github([], [hit(4, { repository_url: 'https://api.github.com/repos/stranger/thing' }), hit(5, { repository_url: 'https://api.github.com/repos/Example/Harbor' })]);
  const r = await d.go('look', { idea: d.now().ideas[0].id, words: 'dark OR light NOT the --watch flag, well-known' });
  assert.match(d.asked[0]!, /q=dark or light not the watch flag  well-known repo:example\/harbor is:pull-request$/);
  assert.deepEqual(r.ideas[0].looked.hits.map((x: any) => x.n), [5]);
});

test("a stranger's title with forgotten words clears the look and nothing else, and the next look stays", async (t) => {
  const d = await desk(t);
  await whole(d);
  d.github([], [hit(5, { title: `Discuss: ${SAID}` })]);
  await d.go('look', { idea: d.now().ideas[0].id, words: 'file dialog' });
  const had = d.now(), old = d.p.db.get('SELECT * FROM packs')!, id = (d.p.bank.addEvidence({ project: KEY, source: 'note', author: 'Owner', role: 'owner', text: SAID }) as any).id, first = await d.get(`forgets?evidence=${id}`);
  assert.deepEqual([first.other, first.recordings], [['what you looked for on GitHub'], 0]);
  await d.post('bank/forget', { evidence: id });
  let p = (await d.get('packs')).packs[0];
  assert.deepEqual([p.ideas[0], kept(d)], [{ ...had.ideas[0], looked: null }, 2]);
  d.github([], []);
  p = await d.post('packs/look', { id: p.id, rev: p.rev, idea: p.ideas[0].id, words: 'file dialog' });
  scrub(d.p.db, d.p.files, d.p.bank);
  assert.equal((await d.get('packs')).packs[0].ideas[0].looked.words, 'file dialog');
  // A backup from before brings the old look back, and only that goes again.
  d.p.db.run('UPDATE packs SET ideas = ?', old.ideas);
  scrub(d.p.db, d.p.files, d.p.bank);
  assert.deepEqual((await d.get('packs')).packs[0].ideas[0].looked, null);
  // With pictures it says so, and names whose feedback it is.
  await d.post('packs/idea', { id: p.id, rev: (await d.get('packs')).packs[0].rev, ...d.form({ history: 'The TangerineLedger prices rise thirty percent before autumn.' }) });
  const two = (d.p.bank.addEvidence({ project: KEY, source: 'note', author: 'Owner', role: 'owner', text: 'The TangerineLedger prices rise thirty percent before autumn.' }) as any).id;
  assert.deepEqual((await d.get(`forgets?evidence=${two}`)).other, ['your feedback for Harbor with its pictures']);
});

test('what is out can get another link, and goes with its pictures when it is thrown away', async (t) => {
  const d = await desk(t);
  await whole(d);
  await d.go('out', { url: 'https://x.com/a/status/1' });
  const at = d.now().posted_at;
  assert.equal((await d.go('out', { url: 'http://x.com/a' })).status, 400);
  await d.go('out', { url: 'https://x.com/a/status/2' });
  assert.deepEqual([d.now().posted_url, d.now().posted_at, kept(d)], ['https://x.com/a/status/2', at, 2]);
  assert.equal((await d.go('bin')).status, 200);
  assert.equal(kept(d), 0);
});

test('a word on the never-say list is known at once on a page that is open', async (t) => {
  const d = await desk(t), got: string[] = [], bus = d.p.bus as any, emit = bus.emit.bind(bus);
  bus.emit = (x: string, ...a: unknown[]) => { got.push(x); return emit(x, ...a); };
  await d.post('settings/set', { patch: { neverSay: 'dialog' } });
  assert.ok(got.includes('packs') && got.includes('share'), got.join());
  got.length = 0;
  await d.post('settings/set', { patch: { neverSay: 'dialog' } });
  assert.ok(!got.includes('packs'), 'the same list again is no news');
});

test('every picture keeps its shape and is seen whole, and the pointer lands where it was pressed', () => {
  const round = (o: object) => Object.values(o).map((n) => Math.round(n as number));
  for (const [w, h] of [[1600, 900], [3440, 1440], [1600, 120], [1170, 2532], [600, 700]] as const) {
    const f = fit(BOX, [w, h]);
    assert.ok(Math.abs(f.w / f.h - w / h) < 1e-9 && f.x >= 0 && f.y >= 0 && f.x + f.w <= BOX[0] + 1e-9 && f.y + f.h <= BOX[1] + 1e-9, `${w} x ${h}`);
  }
  // Drawn: what lies where on the 1920 x 905 of the screen. A dialog cut out of a window takes its place and does not lie on it.
  const size: Record<string, number[]> = { wide: [3440, 1440], cut: [600, 700] }, put: [string, number, ...number[]][] = [], g: any = new Proxy({ globalAlpha: 1, drawImage(p: any, ...a: number[]) { put.push([p.name, this.globalAlpha, ...a.map(Math.round)]); } }, { get: (o: any, k) => o[k] ?? (() => ({ addColorStop() {}, width: 10 })) });
  (globalThis as any).Path2D ??= class {};
  const pack = ready({ app: 'A', shot: BOX, ideas: [{ name: 'N', title: ['T'], refs: ['#1'], beats: [{ say: 'a', secs: 6, shot: 'wide', size: size.wide, look: 'all', steps: [{ at: 1, do: 'click', x: 1, y: 1, to: 'cut' }] }] }] }), img = (n: string) => ({ name: n, naturalWidth: size[n]![0], naturalHeight: size[n]![1] });
  draw(g, pack, 1.7 + 0.9, img);
  assert.deepEqual(put, [['wide', 1, 0, 51, 1920, 804]]);
  put.length = 0;
  draw(g, pack, 1.7 + 3, img);
  assert.deepEqual(put.map(([n, a]) => [n, a]), [['wide', 0], ['cut', 1]]);
  assert.deepEqual(round({ w: put[1]![4], h: put[1]![5] }), [776, 905]);
  assert.deepEqual(faults({ app: 'A', shot: BOX, ideas: [{ title: ['T'], refs: ['#1'], beats: [{ say: 'a b', secs: 4 }] }] }), []);
});
