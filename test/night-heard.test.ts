import assert from 'node:assert/strict';
import { test } from 'node:test';
import { KEY, shop } from './square-parts.ts';

test('A task says which decisions it had, and which of them changed since', async (t) => {
  const { p, get } = await shop(t) as any, b = p.bank, who = { kind: 'agent', connectionId: 'c', name: 'A', projects: 'all', project: KEY, task: { machine: 'other name', threadId: 't9' } };
  const price = b.settle({ project: KEY, kind: 'decision', subject: 'Pro price', statement: 'Pro is $29.', value: '$29' });
  b.settle({ project: KEY, kind: 'rule', subject: 'Tests', statement: 'Every fix has a test.' });
  b.settle({ project: KEY, kind: 'decision', subject: 'Colour', statement: 'The colour is green.' });
  assert.deepEqual(await get('heard?thread=t9').then((x: any) => [x.start, x.later]), [0, []]);
  b.brief(KEY, who, 3300);
  assert.deepEqual(await get('heard?thread=t9').then((x: any) => [x.start, x.later]), [3, []]);
  b.ask('pro price', { projects: [KEY], caller: who });
  b.settle({ project: KEY, kind: 'decision', subject: 'Pro price', statement: 'Pro is $35.', value: '$35', replaces: price.id });
  const x = await get('heard?thread=t9'), one = x.later.find((f: any) => f.id === price.id);
  assert.equal(one.then, 'Pro is $35.');
  assert.equal(x.later.length, 1);
  b.retire(b.facts({}).find((f: any) => f.subject === 'Colour').id, 'No longer true');
  assert.match((await get('heard?thread=t9')).later.find((f: any) => f.subject === 'Colour').then, /not in force/);
});
test('What went along at a start is kept for a month, what was asked for stays', async (t) => {
  const { p } = await shop(t) as any, b = p.bank, who = (threadId: string) => ({ kind: 'agent', connectionId: 'c', name: 'A', projects: 'all', project: KEY, task: { machine: 'm', threadId } });
  const f = b.settle({ project: KEY, kind: 'decision', subject: 'Pro price', statement: 'Pro is $29.', value: '$29' });
  b.brief(KEY, who('old'), 3300);
  b.brief(KEY, who('asked'), 3300);
  b.ask('pro price', { projects: [KEY], caller: who('asked') });
  p.db.run('UPDATE bank_receipts SET at = ?', Date.now() - 40 * 86_400_000);
  b.swept = 0;
  b.brief(KEY, who('new'), 3300);
  assert.deepEqual(b.given(f.id).map((x: any) => x.threadId).sort(), ['asked', 'new']);
});
