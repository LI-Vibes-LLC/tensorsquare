// Beat the Market: guesses at a day by the owner and their models, scored in days, and the board on the website. And an episode people vote on there. Stand-ins only, made-up data.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { problems } from '../site-kit/shape.ts';
import { family } from '../src/square/learn.ts';
import { filesOf, LIVE, web } from './site-parts.ts';
import { DAY, until } from './square-parts.ts';

const day = (n: number) => new Date(Date.now() + n * DAY).toISOString().slice(0, 10), MARKET = 'https://polymarket.com/event/next-alder-model/next-alder-by-march-31';
const MODELS = [{ name: 'Alder 5.6', agent: 'claudeAgent', model: 'alder-5-6' }, { name: 'Alder 5.5', agent: 'claudeAgent', model: 'alder-5-5' }, { name: 'Birch 6.3', agent: 'codex', model: 'birch-6-3' }];

test('a guess at a day: locked, asked of each model once, and scored in days', async (t) => {
  const { p, post, get, t3 } = await web(t);
  assert.deepEqual(['Opus 5.6', 'GPT-6.3 Astra', 'Fable', 'o3', 'Alder-5'].map(family), ['Opus', 'GPT Astra', 'Fable', 'o3', 'Alder']);
  assert.match((await post('learn/call', { what: 'Next Alder model', unit: 'date', closesAt: Date.now() + 60 * DAY, mine: '2027-02-30' })).error, /must be a day/);
  assert.match((await post('learn/call', { what: 'Next Alder model', unit: 'date', closesAt: Date.now() + 60 * DAY, mine: day(20), market: 'https://polymarket.com/event/next-alder-model' })).error, /one market/);
  const c = await post('learn/call', { what: 'Next Alder model', unit: 'date', closesAt: Date.now() + 60 * DAY, mine: day(20), because: 'They like January.', shown: true, market: MARKET });
  assert.deepEqual([c.status, c.shown, c.guesses.length], [200, true, 1], c.error);
  assert.match((await post('learn/guess', { id: c.id, value: day(3) })).error, /locked/);
  assert.match((await post('learn/ask', { id: c.id })).error, /Choose your models/);
  assert.match((await post('settings/set', { patch: { contenders: [MODELS[0], { ...MODELS[2], name: 'alder 5.6' }] } })).error, /same name/);
  assert.equal((await post('settings/set', { patch: { contenders: MODELS } })).status, 200);
  const r = await post('learn/ask', { id: c.id });
  assert.deepEqual([r.status, r.asked], [200, ['Alder', 'Birch']], r.error);
  const asked = t3.calls.filter((x: any) => x.name === 't3_thread_launch').map((x: any) => x.args);
  assert.deepEqual(asked.map((a: any) => a.modelSelection), [{ instanceId: 'claudeAgent', model: 'alder-5-6' }, { instanceId: 'codex', model: 'birch-6-3' }]);
  assert.ok(asked.every((a: any) => !/They like January/.test(a.message)), 'nobody hears what the others guessed');
  await p.hub.sync();
  const now = (await get('learn')).calls.find((x: any) => x.id === c.id);
  assert.deepEqual([now.guesses.map((g: any) => g.who), now.asked.map((a: any) => a.status)], [['You', 'Alder', 'Birch'], ['done', 'done']]);
  assert.match((await post('learn/ask', { id: c.id })).error, /have guessed already/);
  // An agent of the owner may guess too, by the same rule.
  assert.throws(() => p.learn.guess(c.id, { actor: 'conn:x', name: 'Agent' }, 12), /must be a day|text/);
  assert.match((await post('learn/close', { id: c.id, result: day(9) })).error, /still to come/);
  p.db.run('UPDATE guesses SET value = value - 40 WHERE call_id = ?', c.id);
  assert.equal((await post('learn/close', { id: c.id, result: day(-18) })).status, 200);
  const l = await get('learn');
  assert.deepEqual([l.days.find((s: any) => s.mine), l.scores], [{ who: 'You', mine: true, n: 1, off: 2 }, []], 'days are not mixed with times');
});

test('the board: seen at a preview once, then one press for each new guess, with the owner’s name and not “You”', async (t) => {
  const { p, post, get, hub, go, at, item } = await web(t);
  const board = async () => post('learn/site', { seen: (await get('learn')).board });
  assert.match((await board()).error, /Put a guess on the board/);
  const c = await post('learn/call', { what: 'Next Alder model', unit: 'date', closesAt: Date.now() + 60 * DAY, mine: day(20), because: 'They like January.', market: MARKET });
  await post('learn/show', { id: c.id, shown: true });
  assert.match((await post('learn/site', { seen: 'old' })).error, /Somebody guessed since you looked/);
  assert.match((await board()).error, /Say your name in Settings/);
  await post('settings/set', { patch: { ownerName: 'Ana Example' } });
  const x = await board();
  assert.deepEqual([x.status, x.state, x.slug, x.can.includes('publish')], [200, 'draft', 'board', false], x.error);
  assert.match((await post('site/edit', { id: 'board', rev: x.rev, slug: 'my-board' })).error, /Change that where the board is/);
  await go('send', 'board', 'preview');
  await go('publish', 'board', 'live');
  const b = () => (filesOf(hub, 'main') as any)['board.json'];
  assert.deepEqual([b().open[0].guesses[0].who, b().open[0].market, problems(filesOf(hub, 'main'))], ['Ana Example', { slug: 'next-alder-by-march-31', url: MARKET }, []]);
  assert.equal((await get('site')).board, false);
  // Somebody guesses. The site shows the old board until the owner presses once.
  p.learn.guess(c.id, { actor: 'model:birch', name: 'Birch' }, day(33), 'A quiet spring.');
  assert.equal((await get('site')).board, true);
  const y = await board();
  assert.deepEqual([y.state, y.previewUrl, y.can[0]], ['preview', null, 'publish']);
  await go('publish', 'board', 'live');
  assert.deepEqual([b().open[0].guesses.length, b().rev, (await get('site')).board], [2, 2, false]);
  // It came out. The result and the days go up the same way.
  p.db.run('UPDATE guesses SET value = value - 40');
  await post('learn/close', { id: c.id, result: day(-19) });
  await board();
  await go('publish', 'board', 'live');
  assert.deepEqual([b().open, b().done[0].guesses.map((g: any) => g.off), b().scores.map((s: any) => [s.who, s.off]), problems(filesOf(hub, 'main'))], [[], [1, 12], [['Ana Example', 1], ['Birch', 12]], []]);
  // A word on the never-say list stops it, in what a model wrote as well.
  const d = await post('learn/call', { what: 'Next Birch model', unit: 'date', closesAt: Date.now() + 60 * DAY, mine: day(9), shown: true });
  p.learn.guess(d.id, { actor: 'model:birch', name: 'Birch' }, day(12), 'The plumbline release comes first.');
  await post('settings/set', { patch: { neverSay: 'plumbline' } });
  await board();
  assert.match((await post('site/publish', { id: 'board', rev: item('board').rev })).error, /never-say list: plumbline/);
  void at;
});

test('an episode on the website: people vote there too, and what won is said there', async (t) => {
  const { p, post, hub, go, at, site, reachSite, get } = await web(t);
  const id = 'ep_test1', beats = [{ act: 'walk', line: 'Two receipts, one sale.', small: '', text: '', secs: 3 }, { act: 'vote', line: 'What next?', small: '', text: '', secs: 5 }];
  p.db.run(`INSERT INTO episodes(id, n, title, beats, options, facts, status, created_at) VALUES(?, 1, 'The second receipt', ?, ?, '{"list":[],"projects":[]}', 'approved', ?)`, id, JSON.stringify(beats), JSON.stringify([{ label: 'The slow search', task: 'x' }, { label: 'The empty screen', task: 'y' }]), Date.now());
  const e = async () => get(`episode?id=${id}`), rev = async () => ({ id, rev: (await e()).rev });
  assert.match((await post('night/site', await rev())).error, /Post the episode first/);
  p.db.run(`UPDATE episodes SET status = 'posted', posted_url = 'https://youtu.be/abcdefghijk', posted_at = ? WHERE id = ?`, Date.now(), id);
  p.db.run(`UPDATE episodes SET facts = ? WHERE id = ?`, JSON.stringify({ list: [{ shows: 'Two receipts, one sale.', ref: 'owner', quote: 'Checked by you', ok: true }], projects: [] }), id);
  site.key = (await post('site/mailkey')).key;
  const x = await post('night/site', await rev());
  assert.deepEqual([x.status, x.kind, x.title], [200, 'episode', 'The second receipt'], x.error);
  await go('send', id, 'preview');
  await go('publish', id, 'live');
  const f = () => (filesOf(hub, 'main') as any)['episodes/the-second-receipt.json'];
  assert.deepEqual([f().vote, f().media[0], f().summary, problems(filesOf(hub, 'main'))], [{ a: 'The slow search', b: 'The empty screen' }, { type: 'youtube', id: 'abcdefghijk', alt: 'The second receipt' }, 'Two receipts, one sale.', []]);
  for (const choice of ['b', 'b', 'a']) assert.equal((await reachSite(new Request(`${LIVE}/api/vote`, { method: 'POST', headers: { origin: LIVE, 'content-type': 'application/json' }, body: JSON.stringify({ id, choice, voter: randomUUID() }) }))).status, 200);
  await post('site/collect');
  await post('night/votes', { id, a: 1, b: 1 });
  assert.deepEqual((await e()).site.votes, { a: 1, b: 2 });
  const w = await post('night/close', { id });
  assert.deepEqual([w.status, w.winner], [200, 1], 'X and the site are counted together');
  assert.equal((await post('night/tellsite', { id })).status, 200);
  await at(id, 'live');
  assert.deepEqual([f().winner, (await e()).site.over, problems(filesOf(hub, 'main'))], ['b', true, []]);
  void until;
});
