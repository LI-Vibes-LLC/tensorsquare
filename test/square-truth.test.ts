// What a draft may claim, whose words are whose, and what Forget reaches. Made-up data only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { numbersIn, uncovered, vouched } from '../src/square/numbers.ts';
import { svgWords } from '../src/square/share.ts';
import { AGENT, KEY, shop } from './square-parts.ts';

const QUOTE = '14 old cases were checked and all of them send one receipt.';
const one = (o: object = {}) => ({ pieces: [{ title: 'Receipts', text: '14 old cases. One receipt each.', sources: [{ claim: '14 old cases', ref: 'task-1', quote: QUOTE }], guessed: [], guess: { views: 300, because: 'Short.' }, ...o }] });
const CLAIMS = ['10k users', 'ten thousand users', '10,000 users', '$24', '24%', '24 percent', '3x faster', '2.4 seconds', '#1 in the shop', 'half a million views', 'a hundred and five', 'twelve thousand', 'dozens of people', 'ninety', '１４ cases', '٣ cases', 'GPT-5 did it', '1200. That is how many', '£3.50', '1.5m views', 'thirty-five files', '24/7', '7 dollars', '2 hundred'];

test('one number has one written form, and its kind is part of it', () => {
  for (const [a, b] of [['10k users', '10,000 users'], ['ten thousand', '10,000'], ['24 percent', '24%'], ['7 dollars', '$7'], ['1.5m views', '1,500,000 views'], ['thirty-five', '35'], ['2 hundred', '200']]) assert.deepEqual(numbersIn(a!), numbersIn(b!), `${a} = ${b}`);
  for (const [a, b] of [['$24', '24%'], ['24', '$24'], ['3x', '3'], ['#1', '1'], ['GPT-5', '5']]) assert.notDeepEqual(numbersIn(a!), numbersIn(b!), `${a} is not ${b}`);
  assert.deepEqual(numbersIn('We are here 24/7. One day, the two of us. 1. First\nNo'), ['1'], 'plain words and a figure of speech are not claims');
});

test('whatever the check finds, the owner can vouch for', () => {
  for (const c of CLAIMS) assert.deepEqual([uncovered(c, []).length > 0, uncovered(c, vouched(uncovered(c, [])))], [c !== '24/7', []], c);
});

test('a number split across a drawing, or written in code, is still read', () => {
  assert.deepEqual(numbersIn(svgWords('<svg><text>9<tspan font-weight="700">2</tspan>&#37; happy</text></svg>')), ['92%']);
  assert.deepEqual(numbersIn(svgWords('<svg><text>&#x39;0 &amp; up</text><text>5</text><text>6</text></svg>')), ['90', '5', '6']);
});

test('a number in the claim must be in the words quoted for it, and a picture description counts', async (t) => {
  const { p, t3, work } = await shop(t);
  await work();
  t3.reply = () => one({ text: '15 old cases.', sources: [{ claim: '15 old cases', ref: 'task-1', quote: QUOTE }] });
  const a = await p.share.make('post');
  await p.hub.sync();
  assert.deepEqual([p.share.get(a).status, p.share.get(a).unsourced], ['check', ['15']]);
  t3.reply = () => one({ alt: 'A bar that says 40%.', svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>' });
  const g = await p.share.make('graphic');
  await p.hub.sync();
  assert.deepEqual(p.share.get(g).unsourced, ['40%']);
  assert.equal(p.share.vouch(g).status, 'ready');
});

test('a draft from an agent counts only when TensorBank has the words, in that project', async (t) => {
  const { p, t3, work } = await shop(t), m = (quote: string, ref = 'n') => ({ title: 'T', text: '14 old cases.', material: [{ ref: 'n', text: quote }], sources: [{ claim: '14 old cases', ref, quote }] });
  assert.equal(p.share.fromAgent('post', m('I checked 14 old cases, trust me.'), AGENT, KEY).status, 'check', 'its own word proves nothing');
  assert.equal(p.share.fromAgent('post', m('14', 'owner'), AGENT, KEY).status, 'check', 'nor can it sign as the owner');
  // The task it is in has not been read yet. Once it has, the draft is right by itself.
  const early = p.share.fromAgent('post', m(QUOTE), AGENT, KEY);
  assert.equal(early.status, 'check');
  p.share.recheck();
  assert.equal(p.share.get(early.id).status, 'check');
  await work();
  p.share.recheck();
  assert.equal(p.share.get(early.id).status, 'ready');
  assert.equal(p.share.fromAgent('post', m(QUOTE), AGENT, KEY).status, 'ready');
  // Words from another project are refused exactly like words that do not exist.
  p.bank.ensureProject({ key: 'example.com/other', name: 'Other' });
  p.bank.updateProject('example.com/other', { shareable: true });
  assert.deepEqual(p.share.fromAgent('post', m(QUOTE), AGENT, 'example.com/other').sources.map((s: any) => s.ok), [false]);
  p.bank.updateProject(KEY, { shareable: false });
  for (const project of [KEY, 'example.com/nowhere']) assert.throws(() => p.share.fromAgent('post', m(QUOTE), AGENT, project), /not marked this project as shareable/);
  assert.equal(t3.calls.filter((c) => c.name === 't3_thread_launch').length, 0);
});

test('what an agent or a stranger asked is never kept, quoted or settled as the owner’s words', async (t) => {
  const { p, get, post } = await shop(t);
  p.hear.add({ kind: 'question', handle: 'mallory', text: 'Is it true that 900 people left?' }, 'bot');
  p.bank.updateProject('general', { shareable: true });
  const q = (await get('five')).questions[0];
  const r = await post('five/answer', { id: q.id, text: 'No, nobody left.', lesson: 'Check rumours early.', draft: true });
  assert.equal(r.status, 200);
  const e = p.db.get(`SELECT * FROM bank_evidence WHERE source = 'answer'`)!;
  assert.deepEqual([e.role, e.text, e.asked_by, e.asked], ['owner', 'No, nobody left.', '@mallory', 'Is it true that 900 people left?']);
  assert.ok(!JSON.stringify(p.db.all('SELECT subject, statement FROM bank_facts')).includes('900'), 'a lesson is named after its own words');
  assert.deepEqual(p.bank.onRecord(['900 people left', 'nobody left'], ['general']), [false, true]);
  assert.match((await post('bank/ask', { q: 'is it true that 900 people left' })).sentence, /@mallory asked: .*You answered/);
});

test('changing a draft keeps what the owner did meanwhile, and a recording that still fits', async (t) => {
  const { p, t3, work, post, base, cookie } = await shop(t), beats = [{ act: 'say', line: 'Too many receipts', small: '', text: '', secs: 3 }, { act: 'happy', line: 'One receipt', small: '', text: '', secs: 3 }];
  await work();
  t3.reply = () => one({ script: 'Hello there.', beats });
  const v = await p.share.make('video');
  await p.hub.sync();
  const up = (role: string, type: string) => fetch(`${base}/api/upload?for=${v}&role=${role}&takes=${encodeURIComponent(p.share.get(v).takes)}`, { method: 'POST', headers: { origin: base, cookie, 'content-type': type }, body: Buffer.from('made up') });
  assert.deepEqual([(await up('voice', 'audio/webm')).status, (await up('video', 'video/mp4')).status], [200, 200]);
  const had = p.share.get(v).body;
  t3.reply = () => one({ text: '14 old cases, shorter.', script: 'Hello there.', beats });
  assert.equal((await post('share/revise', { id: v, change: 'Shorter post' })).status, 200);
  await p.hub.sync();
  assert.deepEqual([p.share.get(v).body.text, p.share.get(v).body.voice, p.share.get(v).body.video], ['14 old cases, shorter.', had.voice, had.video], 'same script, same scenes, same recording');
  t3.reply = () => one({ script: 'Other words.', beats });
  await post('share/revise', { id: v, change: 'New script' });
  await p.hub.sync();
  assert.deepEqual([p.share.get(v).body.voice, p.share.get(v).body.voiceStale, p.share.get(v).body.video, p.share.get(v).status], [had.voice, true, undefined, 'voice'], 'the recording is the owner’s own work, so a writer never takes it away');
  assert.deepEqual(p.db.all('SELECT id FROM files').map((x) => x.id), [had.voice], 'the old video is gone, not left behind');
  // The owner types while the agent works.
  t3.reply = () => one({ text: '14 old cases, by the agent.' });
  const a = await p.share.make('post');
  await p.hub.sync();
  t3.work = 60;
  await post('share/revise', { id: a, change: 'Livelier' });
  await post('share/edit', { id: a, patch: { text: '14 old cases, by me.' } });
  for (const x of t3.threads.values()) if (x.until) x.until = 1;
  await p.hub.sync();
  assert.equal(p.share.get(a).body.text, '14 old cases, by me.');
  assert.ok(p.share.list().some((x) => x.body.text === '14 old cases, by the agent.' && /\(changed\)$/.test(x.title)), 'both versions are there');
});

test('Forget reaches drafts, posts, episodes and the question it answered', async (t) => {
  const { p, t3, work, post } = await shop(t);
  await work('Bees', 'Zebulon found 14 bees in the shop today.');
  t3.reply = () => one({ text: '14 bees.', title: 'Bees', sources: [{ claim: '14 bees', ref: 'task-1', quote: 'Zebulon found 14 bees' }] });
  const out = await p.share.make('post'), draft = await p.share.make('post');
  await p.hub.sync();
  p.share.pick(out);
  p.share.posted(out, 'https://x.com/me/status/1234567890');
  t3.reply = () => ({ worth: true, title: 'Bees', beats: [{ act: 'say', line: '14 bees', small: '', text: '', secs: 3 }, { act: 'vote', line: 'Next?', small: '', text: '', secs: 4 }], facts: [{ shows: '14 bees', ref: 'task-1', quote: 'Zebulon found 14 bees' }], options: [{ label: 'A', task: 'a' }, { label: 'B', task: 'b' }] });
  const ep = await p.night.make();
  await p.hub.sync();
  assert.equal(p.night.get(ep).status, 'draft');
  const everywhere = () => JSON.stringify(['pieces', 'episodes', 'five', 'questions', 'bank_evidence', 'bank_facts', 'calls'].map((x) => p.db.all(`SELECT * FROM ${x}`)));
  assert.ok(everywhere().includes('Zebulon'));
  const ev = p.db.get(`SELECT id FROM bank_evidence WHERE text LIKE '%Zebulon%'`)!.id;
  assert.equal((await post('bank/forget', { evidence: ev })).status, 200);
  assert.ok(!everywhere().includes('Zebulon'), 'no copy is left');
  assert.equal(p.db.get('SELECT 1 x FROM pieces WHERE id = ?', draft), undefined, 'an unposted draft goes with its source');
  assert.throws(() => p.night.get(ep), /not here/);
  assert.equal(p.share.get(out).body.text, '14 bees.', 'what is public already stays as it was posted');
  assert.deepEqual(p.share.get(out).unsourced, ['14'], 'and says its source is gone');
});

test('an answer given in the five minutes is one answer: forgetting it clears the task’s copy too', async (t) => {
  const { p, t3, get, post } = await shop(t), th = t3.add({ title: 'Price', projectId: 'p1' });
  t3.ask(th, [{ id: 'a', question: 'Which price?', options: [] }]);
  await p.hub.sync();
  const q = (await get('five')).questions[0];
  await post('five/answer', { id: q.id, text: 'Ask Zebulon.' });
  assert.ok(JSON.stringify(p.db.all('SELECT answer FROM questions')).includes('Zebulon'));
  await post('bank/forget', { evidence: p.db.get(`SELECT id FROM bank_evidence WHERE source = 'answer'`)!.id });
  assert.ok(!JSON.stringify([p.db.all('SELECT answer FROM questions'), p.db.all('SELECT * FROM five')]).includes('Zebulon'));
});

test('forgetting a short word in one project does not stop it being kept in another', async (t) => {
  const { p } = await shop(t), add = (project: string, ref: string) => p.bank.addEvidence({ project, source: 'answer', ref, author: 'You', role: 'owner', text: 'Yes' });
  p.bank.ensureProject({ key: 'example.com/other', name: 'Other' });
  p.bank.forget({ evidenceId: add(KEY, 'five/1')!.id });
  assert.equal(add(KEY, 'five/2'), null);
  assert.ok(add('example.com/other', 'five/3'));
});

test('a picture’s description may repeat what the picture shows, and nothing new', async (t) => {
  const { p } = await shop(t), said = 'Search took 2.4 seconds. Now it takes 0.1 seconds.', svg = (words: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><text>${words}</text></svg>`;
  p.bank.addEvidence({ project: KEY, source: 'thread', ref: 'm/t#1', author: 'Agent', role: 'agent', text: said });
  const loose = (drawing: string, alt: string) => p.share.fromAgent('graphic', { title: 'T', text: said, svg: svg(drawing), alt, material: [{ ref: 'n', text: said }], sources: [{ claim: said, ref: 'n', quote: said }] }, AGENT, KEY).unsourced;
  assert.deepEqual(loose('2.4 seconds', 'A long bar marked 2.4 seconds.'), []);
  assert.deepEqual(loose('2.4 seconds', 'A bar for 40 happy people.'), ['40']);
  assert.deepEqual(loose('14 happy people', 'A bar for 14 happy people.'), ['14'], 'the picture itself is still checked');
});

test('the example data shows nothing that its own check would refuse', async () => {
  const { demo } = await import('../src/demo.ts'), d = await demo(0);
  try {
    assert.deepEqual(d.parts.share.list().filter((x) => x.unsourced.length || x.origin.error).map((x) => [x.title, x.unsourced, x.origin.error]), []);
    assert.deepEqual(d.parts.night.list().map((x) => [x.n, x.unsourced, x.error]), [[2, [], null], [1, [], null]]);
    assert.ok(d.parts.learn.calls().some((c) => c.status === 'closed') && d.parts.blocks.list().length && d.parts.hear.list().length);
  } finally {
    await d.stop();
  }
});

test('an amount in words is a claim like one in digits, and a figure of speech is not', () => {
  for (const [text, n] of [['I signed eight contracts.', '8'], ['We earned five USD.', '$5'], ['One customer signed up.', '1'], ['We sold five annual premium memberships.', '5'], ['Five said yes.', '5'], ['We got one refund.', '1'], ['My agent tried three things.', '3'], ['It took one hour.', '1'], ['The five customers we won', '5'], ['Zero crashes.', '0'], ['Twice as fast.', 'twice']] as const) assert.deepEqual(uncovered(text, []).map((x) => x.n), [n], text);
  for (const text of ['Step two is easy.', 'The two buttons looked alike.', 'It cut the file in two.', 'My two cents.', 'I started from zero.', 'It is a two-way sync.', 'One number, one receipt.', 'The one thing I learned.', 'No one asked.']) assert.deepEqual(uncovered(text, []), [], text);
});

test('a source that says the opposite is no source', () => {
  const by = (claim: string, quote: string) => uncovered(claim, [{ claim, quote, ok: true, ref: 'task-1' }]).map((x) => x.n);
  const sold = 'We sold 14 memberships in Portland.';
  for (const [claim, quote] of [[sold, sold], ['Search went from 2.4 seconds to 0.1.', 'Search took 2.4 seconds. Now it takes 0.1 seconds.'], ['I cut search to 0.1 seconds.', 'Now search takes 0.1 seconds.'], ['We sold 14 memberships.', 'We sold 14 memberships and refunded 3.'], ['We lost 42 customers in May.', '42 customers cancelled in May.'], ['14 old cases checked.', '14 old cases were checked and all of them send one receipt.']]) assert.deepEqual(by(claim!, quote!), [], `${claim} from ${quote}`);
  for (const [claim, quote, n] of [['We refunded 14 memberships in Portland.', sold, '14'], ['We lost 14 memberships in Portland.', sold, '14'], ['14 memberships in Portland.', 'We refunded 14 memberships in Portland.', '14'], ['We sold 14 memberships.', '14 memberships were sold and later refunded.', '14'], ['14 tests passed.', '14 tests failed.', '14'], ['We did not sell 14 memberships.', sold, '14'], ['We sold 14 memberships.', 'We never sold 14 memberships.', '14'], ['We have 1,000 users.', 'The goal is 1,000 users by May.', '1000'], ['Traffic grew 40%.', 'Traffic fell 40% in June.', '40%'], ['Search is 3x faster.', 'Search is 3x slower.', '3x'], ['We made $500.', 'We spent $500 on ads.', '$500']]) assert.deepEqual(by(claim!, quote!), [n], `${claim} from ${quote}`);
  // Below zero, per what, when, in which money or unit, a limit, and the label on the line above: each is part of the number.
  for (const [claim, quote] of [['Revenue was $12 a month.', 'Revenue was $12 per month.'], ['We grew 14% last year.', 'We grew 14% last year and 20% this year.'], ['We made USD 5000 in sales.', 'We made $5,000 in sales.'], ['Profit was -18%.', 'Profit was minus 18%.'], ['Today I checked 14 old cases.', '14 old cases were checked and all of them send one receipt.'], ['It took 90 seconds.', 'It took 90s.'], ['Old cases\n14\nReceipts each\n1', '14 old cases were checked. Each sends 1 receipt.'], ['We have over 1,000 users.', 'We have more than 1,000 users.']]) assert.deepEqual(by(claim!, quote!), [], `${claim} from ${quote}`);
  for (const [claim, quote] of [['Profit was 18%.', 'Profit was -18%.'], ['Profit was 18%.', 'Profit was \u221218%.'], ['We made $500.', 'We made $-500.'], ['Revenue was $12 per month.', 'Revenue was $12 per year.'], ['Revenue was $12.', 'Revenue was $12 per year.'], ['Revenue was $12/mo.', 'Revenue was $12 yearly.'], ['Revenue grew 14% today.', 'Revenue grew 14% last year.'], ['Revenue grew 14%.', 'Revenue grew 14% last year.'], ['We lost 42 customers.', '42 customers cancelled in May.'], ['We signed 20 users in June.', 'We signed 20 users.'], ['We reached USD5000 in revenue.', 'No complaints.'], ['We made EUR 5000 in sales.', 'We made USD 5000 in sales.'], ['We made CA$500 in sales.', 'We made $500 in sales.'], ['It uses 2.4 GB.', 'It uses 2.4 MB.'], ['It took 10 milliseconds.', 'It took 10 seconds.'], ['We have 1,000 users.', 'We have almost 1,000 users.'], ['We have over 1,000 users.', 'We have 1,000 users.'], ['We lost 1400 paying subscribers.', 'We lost 1400 paying customers.'], ['Refunded\n3200 users', '3200 users signed up'], ['It serves 5 requests per second.', 'It serves 5 requests per minute.']]) assert.equal(by(claim!, quote!).length, 1, `${claim} from ${quote}`);
  const labelled = vouched(uncovered('New users\n3200', []));
  assert.deepEqual([labelled[0]!.claim, uncovered('New users\n3200', labelled).length, uncovered('Refunds\n3200', labelled).length], ['New users / 3200', 0, 1]);
  // The owner checked one sentence, not the number in it.
  const checked = vouched([{ n: '42', shown: 'We gained 42 customers.' }]);
  assert.deepEqual([uncovered('We gained 42 customers.', checked).length, uncovered('We lost 42 customers.', checked).length, uncovered('We gained 42 customers last night.', checked).length], [0, 1, 1]);
});
