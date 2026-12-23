import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-ignore: plain JavaScript, on purpose
import { kindOf, rulesIn, settleAll, titleOf, valueOf } from '../web/rules.js';
import { shop } from './square-parts.ts';

test('A pasted list with two rules that start alike is settled whole, and a second time changes nothing', async (t) => {
  const { p, post } = await shop(t) as any;
  const found = rulesIn('# Before you commit\n- Before committing, run the tests.\n- Before committing, if only the guides changed, run the spelling check.\n- Never push without asking.\n');
  assert.equal(found.length, 3);
  const settle = async (subject: string, statement: string) => { const r = await post('bank/settle', { project: 'everywhere', kind: 'rule', subject, statement, standing: null }); if (r.status !== 200) throw Object.assign(new Error(r.error), { status: r.status }); };
  assert.equal(await settleAll(found, settle), 3);
  const all = () => p.bank.facts({}).filter((f: any) => f.project === 'everywhere').map((f: any) => f.statement).sort();
  assert.deepEqual(all(), found.map((r: any) => r.statement).sort());
  assert.equal(await settleAll(found, settle), 0);
  assert.equal(all().length, 3);
  await assert.rejects(settleAll(found, async () => { throw Object.assign(new Error('Away'), { status: 503 }); }), /Away/);
});
test('One sentence says what it is about, its kind and its value', () => {
  for (const [s, title, kind, value] of [
    ['The free trial lasts 14 days.', 'Free trial', 'decision', '14 days'], ['Pro is $29 a month.', 'Pro', 'decision', '$29'], ['Never push without asking.', 'Never push without asking', 'rule', ''],
    ['Every bug fix comes with a test.', 'Every bug fix', 'rule', ''], ['The beta ends on 1 March.', 'Beta', 'decision', '1 March'], ['A team has 5 to 25 seats.', 'Team', 'decision', ''], ['It runs on Fly.', 'It runs on Fly', 'decision', ''],
    ['There is no dark mode.', 'There is no dark mode', 'decision', ''], ['We support Safari 15.', 'We support Safari', 'decision', ''], ['', '', 'decision', ''],
  ]) assert.deepEqual([titleOf(s), kindOf(s), valueOf(s)], [title, kind, value], s);
});
