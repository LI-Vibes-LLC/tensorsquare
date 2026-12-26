// The kit for the website: what fits the agreement, what must not leak, and a mailbox that neither loses nor repeats. Made-up names, made-up keys.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { leaked, read, square } from '../site-kit/build.ts';
import { contact, FULL, live, squareDone, squareLive, squareMail, vote, WORDS, type Db, type Env, type Files } from '../site-kit/mailbox.ts';
import { alias, KINDS, leaks, liveProblem, mailProblem, problem, problems, sources, squareJson, squareJsonProblem, stamp, type Mail, type Reveals, type Test } from '../site-kit/shape.ts';
import { localDb, serve } from '../site-kit/try.ts';

const KIT = path.join(import.meta.dirname, '..', 'site-kit'), EXAMPLES = path.join(KIT, 'examples'), SITE = 'https://site.example', KEY = 'made-up-key-for-this-test-0123456789';
const { files: FILES, wrong: WRONG } = read(EXAMPLES);
const copy = () => structuredClone(FILES) as Record<string, any>;
const answers = (name: string) => JSON.parse(fs.readFileSync(path.join(EXAMPLES, 'answers', `${name}.json`), 'utf8'));
const folder = (t: TestContext) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'site-kit-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
const uuid = (n: number) => `abcdef00-0000-4000-8000-${String(n).padStart(12, '0')}`;
const sending = (n: number) => `0189abcd-0000-7000-8000-${String(n).padStart(12, '0')}`;
const BOAT = 'tests/example-paper-boat.json', LIGHT = 'tests/example-lighthouse.json', KITE = 'tests/example-kite.json', GARDEN = 'tests/example-garden.json', NIGHT = 'episodes/example-night-one.json', NOTE = 'pages/example-first-note.json';

/** A mailbox with an empty database, and short ways to ask it. */
const box = (o: { files?: Files; env?: Env } = {}) => {
  const db = localDb(), env: Env = o.env ?? { MAIL_DB: db, SQUARE_KEY: KEY }, files = o.files ?? FILES;
  const out = async (r: Response | Promise<Response>) => { const x = await r, text = await x.text(); return { status: x.status, headers: x.headers, text, body: /json/.test(x.headers.get('content-type') ?? '') ? JSON.parse(text) : null }; };
  const post = (at: string, body: unknown, headers: object = {}) => new Request(SITE + at, { method: 'POST', headers: { origin: SITE, 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const auth = (method: string, at: string, body?: unknown, key: string | null = KEY) => new Request(SITE + at, { method, headers: { ...(key === null ? {} : { authorization: `Bearer ${key}` }), ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) });
  return {
    db, env, files, post, auth, out,
    raw: (sql: string) => db.raw.prepare(sql).all() as any[],
    vote: (id: unknown, choice: unknown, voter: unknown = uuid(1), headers: object = {}) => out(vote(post('/api/vote', { id, choice, voter }, headers), env, files)),
    look: (id: string, headers: Record<string, string> = {}) => out(vote(new Request(`${SITE}/api/vote?id=${id}`, { headers }), env, files)),
    send: (fields: Record<string, string> | string, headers: object = {}) => out(contact(new Request(`${SITE}/api/contact`, { method: 'POST', headers: { origin: SITE, accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: typeof fields === 'string' ? fields : new URLSearchParams(fields).toString() }), env)),
    live: (headers: Record<string, string> = {}) => out(live(new Request(`${SITE}/api/live`, { headers }), env)),
    mail: (after?: unknown, o: { key?: string | null; signups?: () => Promise<number | null> } = {}) => out(squareMail(auth('GET', `/api/square/mail${after === undefined ? '' : `?after=${after}`}`, undefined, o.key === undefined ? KEY : o.key), env, files, ...(o.signups ? [o.signups] as const : []))),
    done: (upto: unknown, key: string | null = KEY) => out(squareDone(auth('POST', '/api/square/mail/done', { upto }, key), env)),
    put: (picture: unknown, key: string | null = KEY) => out(squareLive(auth('PUT', '/api/square/live', picture, key), env)),
  };
};
const letter = (n: number, more: Record<string, string> = {}) => ({ kind: 'question', subject: `Subject ${n}`, message: `Message ${n}`, submission_id: sending(n), ...more });
const code = (r: { status: number; body: any }) => [r.status, r.body.code];
const quiet = (t: TestContext) => t.mock.method(console, 'error', () => undefined).mock;

test('every example fits, there is one of each kind, and each says that it is an example', () => {
  assert.deepEqual(WRONG, []);
  for (const [f, d] of Object.entries(FILES)) assert.equal(problem(f, d), null, f);
  assert.deepEqual([...new Set(Object.values(FILES).map((d: any) => d.kind).filter(Boolean))].sort(), [...KINDS].sort());
  assert.deepEqual(['open', 'revealed', 'closed', 'by'].filter((s) => !Object.values(FILES).some((d: any) => d.state === s || (s === 'by' && d.by))), [], 'a test in each state, and a showcase');
  for (const [f, d] of Object.entries(FILES)) if (f !== 'reveals.json') assert.match((d as any).title, /^Example/, f);
  assert.deepEqual([liveProblem(answers('live')), mailProblem(answers('mail')), squareJsonProblem(answers('square'))], [null, null, null]);
});

test('what does not fit is named by file and field, in one sentence', () => {
  const none = undefined, bad: [string, (d: any) => void, RegExp][] = [
    [BOAT, (d) => { d.v = 2; }, /: v must be 1/], [BOAT, (d) => { d.kind = 'page'; }, /kind must be "test"/], [BOAT, (d) => { d.id = 'a b'; }, /id may hold/], [BOAT, (d) => { d.id = none; }, /id is missing/],
    [BOAT, (d) => { d.slug = 'other'; }, /slug is "other", so the file must be tests\/other\.json/], [BOAT, (d) => { d.slug = '../x'; }, /slug may hold/], [BOAT, (d) => { d.rev = 0; }, /rev must be a whole number/], [BOAT, (d) => { d.rev = '1'; }, /rev must/],
    [BOAT, (d) => { d.title = ' '; }, /title is empty/], [BOAT, (d) => { d.published = '2026-02-30T00:00:00Z'; }, /published must be a real time/], [BOAT, (d) => { d.published = '2026-12-29T15:00:00.000Z'; }, /published must/], [BOAT, (d) => { d.published = '2026-12-29'; }, /published must/],
    [BOAT, (d) => { d.question = 5; }, /question must be text/], [BOAT, (d) => { d.state = 'done'; }, /state must be one of: open, revealed, closed/], [BOAT, (d) => { d.asked = {}; }, /asked\.name is missing/], [BOAT, (d) => { d.asked.url = 'http://example.com'; }, /asked\.url must be a link/],
    [BOAT, (d) => { d.asked.url = 'javascript:alert(1)//https://x.com'; }, /asked\.url/], [BOAT, (d) => { d.asked.url = 'https://x.com@evil.example/'; }, /asked\.url/], [BOAT, (d) => { d.prompt = null; }, /prompt is missing/], [BOAT, (d) => { d.rules = 'one'; }, /rules must be a list/], [BOAT, (d) => { d.notes = ['']; }, /notes\[0\] is empty/],
    [BOAT, (d) => { d.files = none; }, /files is missing/], [BOAT, (d) => { d.files[0].src = '/square/other/prompt.txt'; }, /files\[0\]\.src must start with "\/square\/example-paper-boat\/"/], [BOAT, (d) => { d.files[0].src = '/square/example-paper-boat/../x.txt'; }, /files\[0\]\.src must be a plain/],
    [BOAT, (d) => { d.files[0].src = '/square/example-paper-boat/page.html'; }, /files\[0\]\.src must not be a web page/], [BOAT, (d) => { d.files[0].src = '/square/example-paper-boat/a.mp4'; }, /files\[0\]\.src must not be a film/],
    [BOAT, (d) => { d.media = [{ type: 'film' }]; }, /media\[0\]\.type must be one of/], [BOAT, (d) => { d.media[0].id = 'https://youtu.be/x'; }, /media\[0\]\.id must be the 11/], [BOAT, (d) => { d.media[0].alt = none; }, /media\[0\]\.alt is missing/],
    [BOAT, (d) => { d.entries[1].media[0].src = 'https://example.com/b.png'; }, /entries\[1\]\.media\[0\]\.src must start with/], [BOAT, (d) => { d.entries[1].media[0].src = '/square/example-paper-boat/b.svg'; }, /src must be a picture/], [BOAT, (d) => { d.entries[1].media[0].src = '/square/example-paper-boat/%2e%2e/b.png'; }, /src must be a plain/], [BOAT, (d) => { d.entries[1].media[0].src = '/square/example-paper-boat/b..png'; }, /src must be a plain/],
    [BOAT, (d) => { d.entries[0].media = [{ type: 'link', url: 'http://x.com/a', alt: 'x' }]; }, /entries\[0\]\.media\[0\]\.url/], [BOAT, (d) => { d.entries = []; }, /entries must hold two/], [BOAT, (d) => { d.entries.push(d.entries[0]); }, /entries must hold two/], [BOAT, (d) => { d.entries.reverse(); }, /entries\[0\]\.letter must be "A"/],
    [BOAT, (d) => { d.entries[0].minutes = '46'; }, /entries\[0\]\.minutes must be a number/], [BOAT, (d) => { d.entries[1].outputTokens = none; }, /entries\[1\]\.outputTokens is missing/], [BOAT, (d) => { d.entries[1].outputTokens = -1; }, /outputTokens must/], [BOAT, (d) => { d.entries[1].wrong = [1]; }, /wrong\[0\] must be text/],
    [BOAT, (d) => { delete d.entries[0].still; }, /entries\[0\]\.still is missing\. A loop needs a picture/], [BOAT, (d) => { d.entries[0].still = '/square/example-paper-boat/a-loop.mp4'; }, /entries\[0\]\.still must be a picture/], [BOAT, (d) => { d.entries[1].loop = '/square/example-paper-boat/b.webm'; }, /entries\[1\]\.loop must be an \.mp4/], [BOAT, (d) => { d.entries[1].loop = '/square/other/b.mp4'; }, /entries\[1\]\.loop must start with/],
    [BOAT, (d) => { d.votes = { A: 1, B: 1, tie: 0 }; }, /votes must not be there while/], [KITE, (d) => { d.votes = none; }, /votes is missing/], [KITE, (d) => { d.votes.tie = none; }, /votes\.tie is missing/], [GARDEN, (d) => { d.by = none; }, /by is missing/],
    [NIGHT, (d) => { d.n = 0; }, /n must be a whole number from 1/], [NIGHT, (d) => { d.vote = none; }, /vote is missing/], [NIGHT, (d) => { d.vote.b = ''; }, /vote\.b is empty/], [NIGHT, (d) => { d.winner = 'c'; }, /winner must be one of: a, b/], [NIGHT, (d) => { d.vote = null; d.winner = 'a'; }, /there is no vote/], [NIGHT, (d) => { d.media = none; }, /media is missing/],
    [NOTE, (d) => { d.section = 'blog'; }, /section must be one of: news, notes, tests/], [NOTE, (d) => { d.summary = none; }, /summary is missing/],
    ...['a <b>word</b>', 'x <script src=1>', '<!-- hidden -->', '`<img src=x onerror=1>`', '<https://example.com>'].map((m): [string, (d: any) => void, RegExp] => [NOTE, (d) => { d.markdown = m; }, /markdown holds HTML/]),
    ...['[x](javascript:alert(1))', '[x](http://example.com)', '[x](//evil.example)', '[x](/\\evil.example)', '[x][y]\n\n[y]: javascript:alert(1)', '[x](data:text/html,1)', '[x](&#106;avascript:alert(1))'].map((m): [string, (d: any) => void, RegExp] => [NOTE, (d) => { d.markdown = m; }, /markdown: a link in it must/]),
    ...['![x](https://example.com/a.png)', '![x](/square/other/a.png)', '![x](/square/example-first-note/a.html)', '![x][y]'].map((m): [string, (d: any) => void, RegExp] => [NOTE, (d) => { d.markdown = m; }, /markdown(: a picture| holds a picture)/]),
    ['board.json', (d) => { d.slug = 'market'; }, /slug/], ['board.json', (d) => { d.open[0].closes = '2027-03-31'; }, /open\[0\]\.closes must be a real time/], ['board.json', (d) => { d.open[0].guesses[0].day = '2027-02-30'; }, /open\[0\]\.guesses\[0\]\.day must be a real day/], ['board.json', (d) => { d.open[0].guesses[0].who = 'You'; }, /who must be a name, not "You"/],
    ['board.json', (d) => { d.open[0].market.url = 'https://polymarket.com.evil.example/x'; }, /market\.url must be a link to polymarket\.com/], ['board.json', (d) => { d.open[1].market = none; }, /open\[1\]\.market is missing/], ['board.json', (d) => { d.done[0].guesses[1].off = 3; }, /off says 3, but the two days are 2 apart/], ['board.json', (d) => { d.done[0].id = 'call_a1'; }, /"call_a1" is there twice/],
    ['board.json', (d) => { d.scores[0].off = -1; }, /scores\[0\]\.off/], ['board.json', (d) => { d.scores[0].n = 0; }, /scores\[0\]\.n/],
    ['reveals.json', (d) => { d.v = none; }, /v must be 1/], ['reveals.json', (d) => { d.test_boat = { A: 'x' }; }, /test_boat\.B is missing/], ['reveals.json', (d) => { d.test_boat = 'x'; }, /test_boat must be a group/],
  ];
  for (const [f, change, words] of bad) {
    const d = copy()[f];
    change(d);
    const p = problem(f, d);
    assert.ok(p?.startsWith(`${f}: `) && p.endsWith('.') && !p.includes('\n'), `${f} ${change}: ${p}`);
    assert.match(p!, words, String(change));
  }
  for (const [f, d] of [['tests/x.json', null], ['pages/x.json', []], ['board.json', 'x'], ['notes.txt', {}], ['live.json', answers('live')], ['tests/deep/x.json', copy()[BOAT]]] as const) assert.match(problem(f, d)!, new RegExp(`^${f.replaceAll('.', '\\.')}: `));
});

test('fields nobody knows yet, and what is not required, are fine', () => {
  const d = copy();
  d[BOAT].later = { x: 1 };
  d[BOAT].entries[0].speed = 3;
  delete d[BOAT].asked;
  delete d[BOAT].media;
  d[NIGHT].winner = 'a';
  d[NOTE].markdown = 'If 1 < 2 and 3<4, see [the test](/tests/example-kite/) or [below](#x).[^1]\n\n![A boat](/square/example-first-note/a.png)\n\n[^1]: A footnote.';
  assert.deepEqual(problems(d), []);
  d[NIGHT] = { ...d[NIGHT], vote: null, winner: null };
  assert.deepEqual(problems(d), []);
});

test('the build stops for two files with one name, names of no test, a test without names, and an open test that names its maker', () => {
  const one = (change: (d: Record<string, any>) => void) => { const d = copy(); change(d); return problems(d); };
  assert.deepEqual(problems({}), [], 'nothing published yet');
  assert.match(one((d) => { d[NOTE].id = 'test_boat'; }).join(), /id "test_boat" is already in/);
  assert.match(one((d) => { d['pages/example-kite.json'] = { ...d[NOTE], id: 'page_2', slug: 'example-kite' }; }).join(), /slug "example-kite" is already in/);
  assert.deepEqual(one((d) => { d['reveals.json'].test_gone = { A: 'x', B: 'y' }; }), ['reveals.json: test_gone belongs to no test.']);
  assert.deepEqual(one((d) => { delete d['reveals.json'].test_boat; }), [`reveals.json: test_boat is missing, the names for ${BOAT}.`]);
  assert.equal(one((d) => { delete d['reveals.json']; }).length, 3);
  assert.equal(one((d) => { d[BOAT].title = ''; }).length, 1, 'one mistake, one sentence');
  for (const change of [(d: any) => { d.entries[0].summary = 'EXAMPLE NORTH 1.2 made this.'; }, (d: any) => { d.files[0].src = '/square/example-paper-boat/north-1-2.txt'; }, (d: any) => { d.media[0].alt = 'left: south_3.4'; }, (d: any) => { d.later = ['Example\u00a0South 3.4']; }]) assert.match(one((d) => change(d[BOAT])).join(), /^tests\/example-paper-boat\.json: the name behind [AB] stands in it/, String(change));
  for (const f of [LIGHT, KITE]) assert.deepEqual(one((d) => { d[f].title = 'Example South 3.4 did it'; }), [], 'revealed and closed: the name may stand there');
  assert.deepEqual(one((d) => { d['board.json'].open[0].what = 'Example North 1.2'; }), [], 'and on the board always');
});

test('a name of an open test is found however it is written, and only as a name', () => {
  const t = copy()[BOAT] as Test, names = (A: string, B = 'Nobody 9'): Reveals => ({ v: 1, [t.id]: { A, B } }), finds = (name: string, text: string, place = 'page') => leaks(t, names(name), { [place]: text }).length === 1;
  for (const s of ['Opus 5.6', 'opus-5.6', 'OPUS_5_6', 'opus56', 'Opus&nbsp;5.6', 'Opus%205.6', 'Opus <b>5.6</b>', 'x="Claude Opus 5.6"', 'alt="opus 5.6"', '\\nOpus 5.6', 'filmopus56.mp4', 'Op\u200bus 5.6', 'filmOpus5.6']) assert.ok(finds('Claude Opus 5.6', s), s);
  for (const s of ['Opus', 'a magnum opus', 'octopus 5.6', 'opus 5.67', 'Claude', '5.6', 'opus 6.5']) assert.ok(!finds('Claude Opus 5.6', s), s);
  assert.ok(finds('o3', 'made by o3.') && !finds('o3', 'photo3 and o31'));
  assert.ok(finds('DeepSeek V9', 'deepseek-v9') && finds('Deep Seek V9', 'DeepSeek V9'));
  assert.ok(finds('Fable', 'by Fable, of course') && !finds('Fable 5.2', 'a fable of 5 birds'));
  assert.ok(finds('Opus 5.6', 'nothing', 'square/wedding/opus-5-6.png'), 'the address counts too');
  const [said] = leaks(t, names('Opus 5.6'), { 'tests/x/index.html': 'Opus 5.6' });
  assert.match(said!, /^tests\/x\/index\.html: the name behind A /);
  assert.ok(!/opus/i.test(said!), 'the sentence itself does not tell it');
  for (const state of ['revealed', 'closed'] as const) assert.deepEqual(leaks({ ...t, state }, names('Opus 5.6'), { page: 'Opus 5.6' }), []);
  assert.deepEqual(leaks(t, { v: 1 }, { page: 'Opus 5.6' }), []);
});

test('the preview name, the times, /square.json and the files a page names', () => {
  assert.equal(alias('square/wedding-film'), 'square-wedding-film');
  assert.equal(alias('Square/The_Wedding.Film'), 'square-the-wedding-film');
  assert.equal(alias('square/a-very-long-name-for-a-branch'), 'square-a-very-long-name-for', '28, and no "-" at the end');
  assert.equal(alias('--x--'), 'x');
  assert.equal(stamp(new Date(Date.UTC(2026, 11, 29, 15))), '2026-12-29T15:00:00Z');
  const cuts = { A: { w: 576, h: 720 }, B: { w: 360, h: 720 } };
  assert.deepEqual([squareJson(FILES, 'abc', undefined, cuts).loops, squareJson(FILES, 'abc').loops, squareJsonProblem(squareJson(FILES, 'abc', undefined, cuts))], [cuts, undefined, null]);
  for (const [loops, why] of [[{ C: { w: 100, h: 100 } }, /loops must be one of/], [{ A: { w: 50, h: 100 } }, /loops\.A\.w must be a whole number from 100/], [{ B: { w: 400, h: 4000 } }, /loops\.B\.h must be 1280 at most/], [{ A: 1 }, /loops\.A must be a group/], ['x', /loops must be a group/]] as [unknown, RegExp][]) assert.match(squareJsonProblem({ v: 1, commit: 'abc', items: [], loops }) ?? '', why);
  const s = squareJson(FILES, 'abc');
  assert.equal(squareJsonProblem(s), null);
  assert.equal(s.items.length, Object.keys(FILES).length - 1, 'everything but the names');
  assert.deepEqual(s.items.find((i) => i.id === 'test_kite'), { id: 'test_kite', rev: 3 });
  assert.ok(!JSON.stringify(s).includes('North'));
  const at = squareJson(FILES, 'abc', (i) => (i.kind === 'test' ? `/tests/${i.slug}/` : null));
  assert.deepEqual([at.items.find((i) => i.id === 'test_kite'), at.items.find((i) => i.id === 'episode_1')], [{ id: 'test_kite', rev: 3, url: '/tests/example-kite/' }, { id: 'episode_1', rev: s.items.find((i) => i.id === 'episode_1')!.rev }]);
  assert.equal(squareJsonProblem(at), null);
  for (const url of ['tests/x', '//elsewhere.example/x', 'https://elsewhere.example', '/a b', 5]) assert.match(squareJsonProblem({ ...s, items: [{ id: 'test_kite', rev: 1, url }] })!, /url must be an address on this site/);
  assert.deepEqual(sources(FILES[BOAT]), ['prompt.txt', 'a-still.jpg', 'a-loop.mp4', 'b.png', 'b-still.jpg', 'b-loop.mp4'].map((x) => `/square/example-paper-boat/${x}`));
  assert.deepEqual(sources({ markdown: '![x](/square/a/b.png) https://example.com/square/a/c.png' }), ['/square/a/b.png']);
});

test('what the mailbox answers is checked as strictly as the files', () => {
  for (const [change, words] of [[(l: any) => { l.blocks = '0'.repeat(99); }, /blocks must be 100/], [(l: any) => { l.blocks = '4'.repeat(100); }, /blocks/], [(l: any) => { l.working = -1; }, /working/], [(l: any) => { l.at = null; }, /at is missing/], [(l: any) => { l.v = '1'; }, /v must/]] as const) { const l = answers('live'); change(l); assert.match(liveProblem(l)!, words); }
  for (const [change, words] of [[(m: any) => { m.mail.reverse(); }, /mail\[1\]\.seq/], [(m: any) => { m.mail[0].kind = 'x'; }, /mail\[0\]\.kind/], [(m: any) => { m.votes[0].tie = null; }, /votes\[0\]\.tie/], [(m: any) => { m.more = 1; }, /more/], [(m: any) => { delete m.signups; }, /signups/], [(m: any) => { m.mail[0].body.x = {}; }, /body\.x/]] as const) { const m = answers('mail'); change(m); assert.match(mailProblem(m)!, words); }
  assert.match(squareJsonProblem({ v: 1, commit: '', items: [] })!, /commit/);
});

test('a vote counts once for each voter, a second one changes the first, and only then come the names', async () => {
  const b = box();
  assert.deepEqual(code(await b.look('test_boat')), [409, 'open']);
  const first = await b.vote('test_boat', 'A');
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, { ok: true, names: { A: 'Example North 1.2', B: 'Example South 3.4' }, votes: { A: 1, B: 0, tie: 0 } });
  assert.deepEqual([first.headers.get('cache-control'), first.headers.get('x-robots-tag'), first.headers.get('x-content-type-options')], ['no-store', 'noindex', 'nosniff']);
  await b.vote('test_boat', 'tie', uuid(2));
  assert.deepEqual((await b.vote('test_boat', 'B')).body.votes, { A: 0, B: 1, tie: 1 });
  assert.deepEqual((await b.vote('test_boat', 'B', `${uuid(1)}`.toUpperCase())).body.votes, { A: 0, B: 1, tie: 1 }, 'big letters are not a second voter');
  assert.deepEqual((await b.vote('test_light', 'A')).body.votes, { A: 1, B: 0, tie: 0 }, 'each thing has its own votes');
  assert.deepEqual((await b.look('test_light')).body, { ok: true, names: { A: 'Example South 3.4', B: 'Example North 1.2' }, votes: { A: 1, B: 0, tie: 0 } });
  assert.deepEqual((await b.look('test_kite')).body.votes, { A: 61, B: 39, tie: 4 }, 'closed: what the page says is final');
  assert.deepEqual((await b.vote('episode_1', 'b')).body, { ok: true, votes: { a: 0, b: 1 } }, 'no names for an episode');
  assert.deepEqual(code(await b.look('episode_1')), [409, 'open']);
  const files = copy();
  files[NIGHT].winner = 'b';
  const later = box({ files, env: b.env });
  assert.deepEqual((await later.look('episode_1')).body, { ok: true, votes: { a: 0, b: 1 } });
  assert.deepEqual(code(await later.vote('episode_1', 'a')), [409, 'closed']);
});

test('a month after something is over nobody can say who voted, and every number stays', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 29, 15) });
  const b = box(), files = copy(), left = (id: string) => b.raw(`SELECT voter FROM square_votes WHERE id = '${id}'`).length;
  for (const n of [1, 2, 3]) await b.vote('episode_1', n === 3 ? 'a' : 'b', uuid(n));
  await b.vote('test_boat', 'A');
  files[NIGHT].winner = 'b';
  const over = box({ files, env: b.env }), votes = async (x: typeof b) => (await x.mail()).body.votes.find((v: any) => v.id === 'episode_1');
  t.mock.timers.tick(30 * 86_400_000 - 1);
  await over.mail();
  assert.equal(left('episode_1'), 3, 'not before');
  t.mock.timers.tick(1);
  await b.mail();
  assert.equal(left('episode_1'), 3, 'and not while people can still vote');
  assert.deepEqual(await votes(over), { id: 'episode_1', a: 1, b: 2 });
  assert.deepEqual([left('episode_1'), left('test_boat')], [0, 1], 'only of what is over');
  assert.deepEqual([(await over.look('episode_1')).body.votes, await votes(over)], [{ a: 1, b: 2 }, { id: 'episode_1', a: 1, b: 2 }], 'the numbers stay, and are not counted twice');
  // Opened once more, the new votes come on top.
  assert.deepEqual((await b.vote('episode_1', 'a', uuid(9))).body.votes, { a: 2, b: 2 });
});

test('a vote that does not count says why', async () => {
  const b = box(), files = copy();
  files[NIGHT].vote = null;
  const is = async (r: Promise<{ status: number; body: any }>, status: number, why: string) => assert.deepEqual([(await r).status, (await r).body], [status, { ok: false, code: why }], why);
  await is(b.vote('test_none', 'A'), 404, 'unknown');
  for (const id of ['page_first', 'board', '__proto__', 5, null]) await is(b.vote(id, 'A'), 404, 'unknown');
  await is(b.look('test_none'), 404, 'unknown');
  await is(b.vote('test_kite', 'A'), 409, 'closed');
  await is(b.vote('test_garden', 'A'), 409, 'showcase');
  await is(b.look('test_garden'), 409, 'showcase');
  await is(box({ files }).vote('episode_1', 'a'), 409, 'showcase');
  for (const [id, c] of [['test_boat', 'C'], ['test_boat', 'a'], ['test_boat', null], ['test_boat', ['A']], ['episode_1', 'A'], ['episode_1', 'tie']]) await is(b.vote(id, c), 400, 'choice');
  for (const v of ['', 'me', null, 5, `${uuid(1)}x`]) await is(b.vote('test_boat', 'A', v), 400, 'voter');
  await is(b.vote('test_boat', 'A', uuid(1), { origin: 'https://other.example' }), 403, 'forbidden');
  await is(b.vote('test_boat', 'A', uuid(1), { origin: 'null' }), 403, 'forbidden');
  await is(b.look('test_light', { origin: 'https://other.example' }), 403, 'forbidden');
  await is(b.look('test_light', { 'sec-fetch-site': 'cross-site' }), 403, 'forbidden');
  const bare = (h: Record<string, string>) => b.out(vote(new Request(`${SITE}/api/vote`, { method: 'POST', headers: { 'content-type': 'application/json', ...h }, body: JSON.stringify({ id: 'test_boat', choice: 'A', voter: uuid(1) }) }), b.env, FILES));
  await is(bare({}), 403, 'forbidden');
  assert.deepEqual(b.raw(`SELECT name FROM sqlite_master WHERE name = 'square_votes'`).length ? b.raw('SELECT * FROM square_votes') : [], [], 'none of them was written');
  assert.equal((await bare({ 'sec-fetch-site': 'same-origin' })).status, 200);
  const raw = (body: string, h: object = {}) => b.out(vote(b.post('/api/vote', body, h), b.env, FILES));
  for (const body of ['{', '[]', 'null', '"A"', '']) await is(raw(body), 400, 'unknown');
  await is(raw('id=test_boat', { 'content-type': 'application/x-www-form-urlencoded' }), 415, 'unknown');
  await is(raw(JSON.stringify({ id: 'test_boat', choice: 'A', voter: uuid(1), more: 'x'.repeat(2000) })), 413, 'unknown');
  await is(b.out(vote(new Request(`${SITE}/api/vote`, { method: 'DELETE' }), b.env, FILES)), 405, 'method');
  await is(b.out(vote(new Request(`${SITE}/api/vote`, { method: 'POST', headers: { origin: SITE, 'content-type': 'application/json' }, body: new Uint8Array([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]) }), b.env, FILES)), 400, 'unknown');
});

test('more than 300 new voters for one thing in ten minutes are asked to wait, the others are not', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 29, 15) });
  const b = box();
  for (let i = 1; i <= 300; i++) assert.equal((await b.vote('test_boat', 'A', uuid(i))).status, 200);
  assert.deepEqual(code(await b.vote('test_boat', 'A', uuid(301))), [429, 'busy']);
  assert.equal((await b.vote('test_light', 'A', uuid(301))).status, 200, 'another thing');
  assert.deepEqual((await b.vote('test_boat', 'B', uuid(7))).body.votes, { A: 299, B: 1, tie: 0 }, 'who voted before may still change it');
  assert.deepEqual(b.raw('SELECT DISTINCT at FROM square_votes').length, 1);
  t.mock.timers.tick(10 * 60_000 - 1);
  await b.vote('test_boat', 'B', uuid(7));
  assert.equal(b.raw(`SELECT DISTINCT at FROM square_votes WHERE id = 'test_boat'`).length, 1, 'a change keeps its first time, so it does not count as somebody new');
  assert.deepEqual(code(await b.vote('test_boat', 'A', uuid(301))), [429, 'busy']);
  t.mock.timers.tick(1);
  assert.deepEqual((await b.vote('test_boat', 'A', uuid(301))).body.votes, { A: 300, B: 1, tie: 0 });
});

test('the form keeps its own fields only, and the Square gets them once', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 29, 15) });
  const b = box(), r = await b.send(letter(1, { subject: '  Two \r\n lines ', message: ' One\r\nTwo\u0000\u202e ', install: 'linux-service', version: '0.2', email: 'ana@example.com', role: 'admin', website: '' }));
  assert.deepEqual([r.status, r.body], [200, { ok: true, code: 'stored' }]);
  await b.send(letter(2, { kind: 'test', handle: '@example_ana', install: 'moon' }));
  const m: Mail = (await b.mail()).body;
  assert.equal(mailProblem(m), null);
  assert.deepEqual(m.mail, [
    { seq: 1, key: sending(1), kind: 'message', at: '2026-12-29T15:00:00Z', body: { kind: 'question', subject: 'Two lines', message: 'One\nTwo', install: 'linux-service', version: '0.2', email: 'ana@example.com' } },
    { seq: 2, key: sending(2), kind: 'idea', at: '2026-12-29T15:00:00Z', body: { kind: 'test', subject: 'Subject 2', message: 'Message 2', handle: '@example_ana' } }]);
  await b.send(letter(3, { message: `${'x'.repeat(7999)}😀` }));
  assert.equal((await b.mail(2)).body.mail[0].body.message, 'x'.repeat(7999), 'cut, but not through the middle of a sign');
});

test('the form refuses with the answers it always had', async () => {
  const b = box(), is = async (r: Promise<{ status: number; body: any }>, status: number, why: string) => assert.deepEqual([(await r).status, (await r).body], [status, { ok: false, code: why }], why);
  await is(b.send(letter(1), { origin: 'https://other.example' }), 400, 'refused');
  await is(b.send(letter(1, { website: 'x' })), 400, 'refused');
  await is(b.send(JSON.stringify(letter(1)), { 'content-type': 'application/json' }), 415, 'not_form');
  await is(b.send('kind=question&subject=%ff&message=x'), 400, 'undecodable');
  await is(b.send('x'.repeat(16 * 1024 + 1)), 413, 'too_long');
  for (const f of [{ subject: ' ' }, { message: '' }, { kind: 'spam' }] as Record<string, string>[]) await is(b.send(letter(1, f)), 400, 'missing');
  for (const email of ['ana', 'ana@example', 'a@b@example.com', 'ana@example..com', '<ana@example.com>']) await is(b.send(letter(1, { email })), 400, 'bad_email');
  for (const submission_id of ['', 'x', uuid(1)]) await is(b.send(letter(1, { submission_id })), 400, 'no_id');
  await is(b.out(contact(new Request(`${SITE}/api/contact`, { headers: { accept: 'application/json' } }), b.env)), 405, 'method');
  assert.deepEqual((await b.mail()).body.mail, []);
  const plain = await b.send(letter(1), { accept: 'text/html' });
  assert.match(plain.headers.get('content-type')!, /^text\/html/);
  assert.ok(plain.text.includes(WORDS.stored) && plain.text.includes('intake-id'));
  const own = await contact(new Request(`${SITE}/api/contact`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'x' }), b.env, {}, { ...WORDS, not_form: 'Our own words.' });
  assert.deepEqual([own.status, await own.text()], [415, 'Our own words.']);
});

test('a body without a length is read only as far as the limit', async () => {
  const b = box();
  for (const [ask, limit] of [[(r: Request) => contact(r, b.env), 16 * 1024], [(r: Request) => vote(r, b.env, FILES), 1024], [(r: Request) => squareLive(r, b.env), 4096]] as const) {
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({ pull: (c) => { sent += 512; sent > 1_000_000 ? c.close() : c.enqueue(new Uint8Array(512).fill(97)); } });
    const put = limit === 4096;
    const r = await ask(new Request(SITE, { method: put ? 'PUT' : 'POST', body, duplex: 'half', headers: { origin: SITE, authorization: `Bearer ${KEY}`, 'content-type': limit > 5000 ? 'application/x-www-form-urlencoded' : 'application/json' } } as RequestInit));
    assert.equal(r.status, 413);
    assert.ok(sent <= limit + 2048, `${sent} of ${limit}`);
  }
  assert.deepEqual(code(await b.send(letter(1), { 'content-length': '99999' })), [413, 'too_long'], 'and one that says it is too long is not read at all');
});

test('an answer that got lost: asked again, the Square gets the same messages, and none twice', async () => {
  const b = box();
  for (let n = 1; n <= 103; n++) await b.send(letter(n));
  const one: Mail = (await b.mail(0)).body, again: Mail = (await b.mail(0)).body;
  assert.deepEqual(again, one);
  assert.deepEqual([one.mail.length, one.mail[0]!.seq, one.more], [100, 1, true], 'the oldest first, 100 at a time');
  await b.send(letter(104));
  assert.deepEqual((await b.done(100)).body, { ok: true });
  assert.deepEqual((await b.done(100)).body, { ok: true }, 'the answer to this one got lost as well');
  const rest: Mail = (await b.mail(100)).body;
  assert.deepEqual([rest.mail.map((m) => m.seq), rest.more], [[101, 102, 103, 104], false], 'what came in between is still there');
  assert.deepEqual((await b.mail(0)).body.mail, rest.mail, 'also for a Square that forgot where it was');
});

test('sent twice is one message, also after it was fetched and deleted', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 29, 15) });
  const b = box();
  await b.send(letter(1));
  const before = (await b.mail()).body.mail;
  t.mock.timers.tick(60_000);
  assert.equal((await b.send(letter(1))).status, 200);
  assert.equal((await b.send(letter(1, { submission_id: sending(1).toUpperCase(), message: 'Other words' }))).status, 200);
  assert.deepEqual((await b.mail()).body.mail, before);
  assert.equal(before.length, 1);
  await b.done(1);
  assert.deepEqual((await b.send(letter(1))).body, { ok: true, code: 'stored' });
  assert.deepEqual((await b.mail()).body.mail, []);
  assert.deepEqual(b.raw('SELECT * FROM square_gone').map((r) => Object.keys(r)), [['key', 'at']], 'only the random name is left');
  await b.send(letter(2));
  const seq = (await b.mail()).body.mail[0].seq;
  assert.ok(seq > 1, 'a number never comes twice, also when everything was deleted');
  t.mock.timers.tick(31 * 86_400_000);
  await b.done(seq);
  assert.deepEqual(b.raw('SELECT key FROM square_gone').map((r) => r.key), [sending(2)], 'and after a month that goes too');
});

test('at 5,000 waiting messages the form says it is full, and has room again when the Square was there', async () => {
  const b = box();
  await b.send(letter(1));
  b.db.raw.exec(`WITH RECURSIVE c(n) AS (SELECT 2 UNION ALL SELECT n + 1 FROM c WHERE n < ${FULL}) INSERT INTO square_mail (key, kind, at, body) SELECT 'k' || n, 'message', '2026-12-29T15:00:00Z', '{}' FROM c`);
  assert.deepEqual(code(await b.send(letter(5001))), [503, 'full']);
  assert.deepEqual(code(await b.send(letter(1))), [200, 'stored'], 'one that is here already is not refused');
  await b.done(1);
  assert.equal((await b.send(letter(5001))).status, 200);
});

test('nothing under /api/square/ answers without the key, and the refusal is always the same', async () => {
  const b = box(), seen = new Set<string>(), picture = answers('live');
  await b.send(letter(1));
  for (const key of [null, '', 'x', KEY.slice(0, -1), `${KEY}x`, KEY.toUpperCase()]) for (const r of [await b.mail(0, { key }), await b.mail('x', { key }), await b.done(1, key), await b.done('x', key), await b.put(picture, key), await b.put('{', key), await b.out(squareMail(b.auth('DELETE', '/api/square/mail', undefined, key), b.env, FILES))]) {
    assert.equal(r.status, 401);
    seen.add(r.text);
  }
  assert.deepEqual([...seen], ['{"ok":false,"code":"key"}']);
  const basic = await squareMail(new Request(`${SITE}/api/square/mail`, { headers: { authorization: `Basic ${KEY}` } }), b.env, FILES);
  assert.equal(basic.status, 401);
  assert.equal((await b.mail()).body.mail.length, 1, 'and nothing was deleted');
  assert.deepEqual((await b.live()).body, { v: 1, at: null });
  assert.deepEqual(code(await b.out(squareMail(b.auth('POST', '/api/square/mail', {}), b.env, FILES))), [405, 'method']);
  assert.deepEqual(code(await b.out(squareDone(b.auth('GET', '/api/square/mail/done'), b.env))), [405, 'method']);
  assert.deepEqual(code(await b.out(squareLive(b.auth('POST', '/api/square/live', picture), b.env))), [405, 'method']);
});

test('a preview without a key: votes and the form work, everything for the Square says not connected', async () => {
  for (const SQUARE_KEY of [undefined, '', '  ']) {
    const b = box({ env: { MAIL_DB: localDb(), ...(SQUARE_KEY === undefined ? {} : { SQUARE_KEY }) } });
    for (const key of [KEY, '', null]) for (const r of [await b.mail(0, { key }), await b.done(1, key), await b.put(answers('live'), key)]) assert.deepEqual(code(r), [503, 'not_connected']);
    assert.equal((await b.vote('test_boat', 'A')).status, 200);
    assert.equal((await b.send(letter(1))).status, 200);
  }
  const b = box({ env: { SQUARE_KEY: KEY } });
  for (const r of [await b.vote('test_boat', 'A'), await b.look('test_light'), await b.send(letter(1)), await b.mail(), await b.done(1), await b.put(answers('live'))]) assert.deepEqual(code(r), [503, 'not_connected']);
  assert.deepEqual((await b.live()).body, { v: 1, at: null }, 'no mailbox, no picture: the page shows the Square at rest');
});

test('the Square hears the counts of everything with a vote, and only how many are on the news list', async () => {
  const b = box();
  await b.vote('test_boat', 'tie');
  await b.vote('episode_1', 'a');
  const m: Mail = (await b.mail(0, { signups: async () => 212 })).body;
  assert.equal(mailProblem(m), null);
  assert.equal(m.signups, 212);
  assert.deepEqual([...m.votes].sort((x, y) => (x.id < y.id ? -1 : 1)), [{ id: 'episode_1', a: 1, b: 0 }, { id: 'test_boat', A: 0, B: 0, tie: 1 }, { id: 'test_kite', A: 61, B: 39, tie: 4 }, { id: 'test_light', A: 0, B: 0, tie: 0 }]);
  assert.equal((await b.mail(0, { signups: async () => { throw new Error('not there'); } })).body.signups, null, 'unknown is not zero');
  for (const after of ['x', '-1', '1.5', '']) assert.deepEqual(code(await b.mail(after)), [400, 'after']);
  for (const upto of ['1', -1, 1.5, null, 1e20]) assert.deepEqual(code(await b.done(upto)), [400, 'upto']);
  assert.deepEqual(code(await b.out(squareDone(b.auth('POST', '/api/square/mail/done', '{'), b.env))), [400, 'not_json']);
});

test('the picture: the last one sent is shown, only with fields both sides know, and nothing over 4 KB', async () => {
  const b = box(), picture = answers('live');
  assert.deepEqual((await b.live()).body, { v: 1, at: null });
  assert.deepEqual((await b.put({ ...picture, secret: 'no' })).body, { ok: true });
  assert.deepEqual((await b.live()).body, picture);
  await b.put({ ...picture, working: 4 });
  const now = await b.live();
  assert.deepEqual([now.body.working, now.headers.get('cache-control')], [4, 'no-store']);
  const r = await b.put({ ...picture, blocks: '5' });
  assert.deepEqual([r.status, r.body], [400, { ok: false, code: 'picture', why: 'live: blocks must be 100 digits from 0 to 3.' }]);
  assert.deepEqual(code(await b.put({ ...picture, more: 'x'.repeat(4096) })), [413, 'too_long']);
  assert.deepEqual(code(await b.put('[1')), [400, 'not_json']);
  assert.equal((await b.live()).body.working, 4);
  assert.deepEqual(code(await b.live({ origin: 'https://other.example' })), [403, 'forbidden']);
  assert.deepEqual(code(await b.out(live(b.post('/api/live', {}), b.env))), [405, 'method']);
});

test('no address of a visitor is kept', async () => {
  const b = box(), who = { 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-for': '203.0.113.7', 'user-agent': 'Made-up browser', cookie: 'a=b', referer: `${SITE}/secret` };
  await b.vote('test_boat', 'A', uuid(1), who);
  await b.send(letter(1), who);
  const all = ['square_mail', 'square_votes', 'square_gone', 'square_live'].flatMap((n) => b.raw(`SELECT * FROM ${n}`));
  assert.equal(all.length, 2);
  assert.ok(!/203\.0|browser|a=b|secret/.test(JSON.stringify(all)));
});

test('a database that fails is an answer, not a crash, and one emptied by hand comes back by itself', async (t) => {
  const said = quiet(t), down: Db = { prepare: () => { throw new Error('down'); }, batch: async () => { throw new Error('down'); } }, b = box({ env: { MAIL_DB: down, SQUARE_KEY: KEY } });
  for (const [r, c] of [[await b.vote('test_boat', 'A'), 'not_connected'], [await b.look('test_light'), 'not_connected'], [await b.live(), 'not_connected'], [await b.mail(), 'not_connected'], [await b.done(1), 'not_connected']] as const) assert.deepEqual(code(r), [503, c]);
  assert.deepEqual(code(await b.send(letter(1, { subject: 'private words' }))), [502, 'unreachable']);
  assert.ok(said.callCount() > 0 && !JSON.stringify(said.calls.map((c) => c.arguments)).includes('private'));
  const c = box();
  await c.vote('test_boat', 'A');
  c.db.raw.exec('DROP TABLE square_votes');
  assert.equal((await c.vote('test_boat', 'A')).status, 503);
  assert.equal((await c.vote('test_boat', 'A')).status, 200);
});

test('laid out as the README says, the build checks, writes what the mailbox needs, and every address answers', async (t) => {
  const root = folder(t), at = (...p: string[]) => path.join(root, ...p), lib = at('src', 'lib', 'square');
  fs.cpSync(path.join(KIT, 'functions'), at('functions'), { recursive: true });
  fs.mkdirSync(lib, { recursive: true });
  for (const f of ['shape.ts', 'mailbox.ts', 'build.ts']) fs.copyFileSync(path.join(KIT, f), path.join(lib, f));
  const card = { 'the card': 'Example: two boats' }, where = { at: '/tests/' }, hooks = square(() => card, (i) => (i.kind === 'test' ? `${where.at}${i.slug}/` : null)).hooks, setup = () => hooks['astro:config:setup']({ config: { root: pathToFileURL(root + path.sep) } });
  setup();
  assert.match(fs.readFileSync(at('functions', '_files.ts'), 'utf8'), /JSON\.parse\("\{\}"\)/, 'a site with nothing published yet still builds');
  for (const d of ['src', 'public']) fs.cpSync(path.join(EXAMPLES, d), at(d), { recursive: true });
  setup();
  const dist = at('dist'), page = path.join(dist, 'tests', 'example-paper-boat', 'index.html'), finish = () => hooks['astro:build:done']({ dir: pathToFileURL(dist + path.sep) });
  fs.mkdirSync(path.dirname(page), { recursive: true });
  fs.mkdirSync(path.join(dist, 'board'));
  fs.writeFileSync(page, '<p>Which one is better?</p>');
  fs.writeFileSync(path.join(dist, 'board', 'index.html'), '<p>Example North 1.2</p>');
  fs.writeFileSync(path.join(dist, '_headers'), '/*\n  X-Frame-Options: DENY\n');
  finish();
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dist, 'square.json'), 'utf8')), squareJson(FILES, process.env.CF_PAGES_COMMIT_SHA || 'local', (i) => (i.kind === 'test' ? `/tests/${i.slug}/` : null)));
  where.at = 'https://elsewhere.example/';
  assert.throws(finish, /so the build stops:\n- .*url must be an address on this site/);
  where.at = '/tests/';
  finish();
  assert.match(fs.readFileSync(path.join(dist, '_headers'), 'utf8'), /DENY\n(?:\n\/square\.json\n {2}Cache-Control: no-store\n)+$/);
  for (const [f, text] of [[page, '<p>By Example North 1.2</p>'], [path.join(dist, 'app.js'), 'x={"test_boat":{"A":"Example North 1.2"}}'], [path.join(dist, 'b.js'), 'x={test_boat:{B:"Example South 3.4"}}']] as const) {
    const old = fs.existsSync(f) ? fs.readFileSync(f) : null;
    fs.writeFileSync(f, text);
    assert.throws(finish, /so the build stops:\n- .*the name behind [AB] stands in it/, f);
    old ? fs.writeFileSync(f, old) : fs.rmSync(f);
  }
  card['the card'] = 'south 3.4';
  assert.throws(finish, /the card: the name behind B/);
  assert.deepEqual(leaked(dist, FILES), []);

  const news = localDb(), asked: string[] = [];
  news.raw.exec(`CREATE TABLE news_signups (id INTEGER PRIMARY KEY, email TEXT); INSERT INTO news_signups (email) VALUES ('ana@example.com'), ('ben@example.com')`);
  const env = { MAIL_DB: localDb(), SQUARE_KEY: KEY, BETA_DB: { ...news, prepare: (sql: string) => { asked.push(sql); return news.prepare(sql); } } };
  const on = async (f: string, request: Request) => { const m = await import(pathToFileURL(at('functions', 'api', `${f}.ts`)).href), r: Response = await m.onRequest({ request, env }); return { status: r.status, body: await r.json() as any }; };
  const b = box();
  assert.equal((await on('vote', b.post('/api/vote', { id: 'test_boat', choice: 'A', voter: uuid(1) }))).body.names.A, 'Example North 1.2');
  assert.equal((await on('contact', b.post('/api/contact', new URLSearchParams(letter(1)).toString(), { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' }))).status, 200);
  assert.equal((await on('square/live', b.auth('PUT', '/api/square/live', answers('live')))).status, 200);
  assert.equal((await on('live', new Request(`${SITE}/api/live`))).body.done, 12);
  const m = (await on('square/mail', b.auth('GET', '/api/square/mail'))).body;
  assert.deepEqual([mailProblem(m), m.mail.length, m.signups], [null, 1, 2]);
  assert.equal((await on('square/mail/done', b.auth('POST', '/api/square/mail/done', { upto: 1 }))).status, 200);
  await on('square/mail', b.auth('GET', '/api/square/mail', undefined, 'wrong'));
  assert.deepEqual(asked, ['SELECT COUNT(*) AS n FROM news_signups'], 'the news list is counted, never read, and only for the right key');

  const breaks = (f: string, text: string | null, words: RegExp) => { const p = at(f), old = fs.existsSync(p) ? fs.readFileSync(p) : null; text === null ? fs.rmSync(p) : fs.writeFileSync(p, text); assert.throws(setup, words, f); old ? fs.writeFileSync(p, old) : fs.rmSync(p); };
  breaks(`src/data/square/${NOTE}`, '{', /pages\/example-first-note\.json: the file is not JSON/);
  breaks(`src/data/square/${NOTE}`, JSON.stringify({ ...copy()[NOTE], section: 'blog' }), /pages\/example-first-note\.json: section must be one of/);
  breaks('src/data/square/notes.txt', 'x', /notes\.txt: the file is not JSON/);
  breaks('public/square/example-paper-boat/b.png', null, /public\/square\/example-paper-boat\/b\.png is not there/);
  breaks('public/square/example-paper-boat/b.png', 'x'.repeat(5 * 1024 * 1024 + 1), /b\.png is over 5 MB/);
  breaks('public/square/example-paper-boat/a-loop.mp4', 'x'.repeat(2_000_001), /a-loop\.mp4 is over 2 MB/);
  setup();
});

test('on this computer: a real server, a real request', async (t) => {
  const s = await serve(0, { MAIL_DB: localDb(), SQUARE_KEY: KEY }, FILES);
  t.after(s.close);
  assert.equal(((await (await fetch(`${s.url}/square.json`)).json()) as any).commit, 'local');
  const sent = await fetch(`${s.url}/api/contact`, { method: 'POST', headers: { accept: 'application/json' }, body: new URLSearchParams(letter(1)) });
  assert.deepEqual(await sent.json(), { ok: true, code: 'stored' });
  const m = await (await fetch(`${s.url}/api/square/mail`, { headers: { authorization: `Bearer ${KEY}` } })).json() as Mail;
  assert.equal(m.mail[0]!.body.message, 'Message 1');
  assert.equal((await fetch(`${s.url}/api/square/mail`)).status, 401);
  assert.equal((await fetch(`${s.url}/nothing`)).status, 404);
});

test('the kit needs nothing: what runs on Cloudflare imports nothing of Node, and every import names its file', () => {
  for (const f of fs.readdirSync(KIT, { recursive: true, encoding: 'utf8' }).filter((f) => /\.(ts|md|json|txt)$/.test(f))) {
    const s = fs.readFileSync(path.join(KIT, f), 'utf8');
    assert.ok(!/[\u2013\u2014]/.test(s), `${f}: a long dash`);
    if (!f.endsWith('.ts')) continue;
    for (const [, from] of s.matchAll(/^(?:import|export) .*from '([^']+)'/gm)) assert.match(from!, /^(build|try)\.ts$/.test(f) ? /^(node:|\.\/.*\.ts$)/ : /^\.{1,2}\/.*\.ts$/, f);
  }
});
