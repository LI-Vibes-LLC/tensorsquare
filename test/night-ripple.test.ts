import assert from 'node:assert/strict';
import { test } from 'node:test';
import { KEY, shop } from './square-parts.ts';

test('After a change only tasks that used the old value are named, not everyone who heard it in the first words', async (t) => {
  const { t3, p, get } = await shop(t) as any, who = (threadId: string) => ({ kind: 'agent', connectionId: 'c', name: 'x', projects: 'all', project: KEY, task: { machine: t3.environmentId, threadId } });
  p.bank.settle({ project: KEY, kind: 'decision', subject: 'Launch price', statement: 'The launch price is $24 a month.', value: '$24' });
  const add = (title: string, status: string, says: string) => t3.add({ title, projectId: 'p1', status }, [['you', 'Go.'], ['agent', says]]).threadId, tasks: Record<string, string> = {};
  for (let i = 0; i < 8; i++) tasks[`idle${i}`] = add(`Other work ${i}`, 'completed', 'Done.');
  tasks.wrote = add('Page', 'completed', 'The page says $24 a month now.');
  tasks.asked = add('Mail', 'completed', 'The mail is ready.');
  tasks.works = add('Checkout', 'running', 'On it.');
  for (let i = 0; i < 4; i++) await p.hub.sync();
  for (const id of Object.values(tasks)) p.bank.brief(KEY, who(id), 3300);
  p.bank.ask('what is the launch price', { projects: [KEY], caller: who(tasks.asked!) });
  p.bank.settle({ project: KEY, kind: 'decision', subject: 'Launch price', statement: 'The launch price is $29 a month.', value: '$29' });
  const [r] = (await get('learn')).ripple;
  assert.deepEqual(r.tasks.map((x: any) => x.title).sort(), ['Checkout', 'Mail', 'Page']);
});
