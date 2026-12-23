import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shop } from './square-parts.ts';

test('A project in which nobody chose a model: a task still starts, with the agent the owner used last', async (t) => {
  const { t3, p, get, post } = await shop(t, { demo: false }) as any;
  t3.noModel = true;
  const [{ machine, id }] = (await get('make')).projects, start = (message: string) => post('task/start', { machine, t3Project: id, message }), used = () => t3.calls.filter((c: any) => c.name === 't3_thread_launch').at(-1).args.modelSelection;
  let r = await start('First of all.');
  assert.equal(r.status, 200, JSON.stringify(r));
  const { providers } = t3.tool('orchestrator_capabilities', {}), other = providers.filter((x: any) => x.canRunChildTask !== false && x.models?.length).at(-1);
  assert.ok(used().instanceId && used().model);
  t3.add({ title: 'Mine', projectId: 'p1', status: 'completed', providerInstanceId: other.providerInstanceId, model: other.models.at(-1).id, updatedAt: new Date(Date.now() + 5000).toISOString() }, [['you', 'Go.']]);
  await p.hub.sync();
  r = await start('And then.');
  assert.equal(r.status, 200, JSON.stringify(r));
  assert.deepEqual(used(), { instanceId: other.providerInstanceId, model: other.models.at(-1).id });
});
