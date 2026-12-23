import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shop } from './square-parts.ts';

test('The helpers an agent starts by itself are part of its task, and no tasks and no memory of their own; a task the owner had delegated stays one', async (t) => {
  const { t3, p, get } = await shop(t, { demo: false }) as any, now = new Date().toISOString();
  const task = t3.add({ title: 'Big change', projectId: 'p1', status: 'completed', updatedAt: now }, [['you', 'Change it all.'], ['agent', 'I had two helpers.']]);
  t3.add({ title: 'Look for uses', projectId: 'p1', status: 'idle', updatedAt: now, parentThreadId: task.threadId, relationshipToParent: 'subagent', creationSource: 'provider' }, [['agent', 'The zebra is in three files.']]);
  t3.add({ title: 'Write the guide', projectId: 'p1', status: 'completed', updatedAt: now, parentThreadId: task.threadId, relationshipToParent: 'subagent', creationSource: 'mcp' }, [['agent', 'Written.']]);
  await p.hub.sync();
  await p.hub.sync();
  assert.deepEqual((await get('make')).tasks.map((x: any) => x.title).sort(), ['Big change', 'Write the guide']);
  assert.equal(p.db.get("SELECT COUNT(*) n FROM bank_evidence WHERE text LIKE '%zebra%'").n, 0);
});
