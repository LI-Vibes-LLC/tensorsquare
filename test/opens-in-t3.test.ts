import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shop } from './square-parts.ts';

test('A task opens at the address the owner uses for T3 Code, also one on a linked machine, and one that was there before', async (t) => {
  const { t3, p, get } = await shop(t, { demo: false }) as any, now = new Date().toISOString();
  t3.add({ threadId: 'mcp:launch:a1', title: 'Here', projectId: 'p1', status: 'completed', updatedAt: now, link: 'https://app.t3.codes/threads/x/y' }, [['you', 'Go.']]);
  await p.hub.sync();
  const links = async () => Object.fromEntries((await get('make')).tasks.map((x: any) => [x.title, x.link]));
  assert.equal((await links()).Here, 'https://app.t3.codes/threads/x/y', 'no address known: what T3 Code says');
  p.db.run("UPDATE machines SET base = 'https://square.example:8443/'");
  t3.links = [{ environmentId: 'far', label: 'Far laptop', status: 'reachable' }];
  t3.add({ threadId: 'mcp:launch:b2', title: 'There', projectId: 'p7', status: 'completed', updatedAt: now, env: 'far', link: 't3-thread://far/b2' } as any, [['you', 'Go.']]);
  p.hub.projectsAt = 0;
  await p.hub.sync();
  const l = await links(), me = t3.environmentId;
  assert.equal(l.Here, `https://square.example:8443/threads/${me}/mcp%3Alaunch%3Aa1`);
  assert.equal(l.There, `https://square.example:8443/linked/${me}/far/mcp%3Alaunch%3Ab2`);
});
