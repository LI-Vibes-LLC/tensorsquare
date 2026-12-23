import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { shop } from './square-parts.ts';

test('What stops in silence is said on the first screen: a refused key, an old backup, a helper that failed', async (t) => {
  const { t3, p, get, post, base, dataDir } = await shop(t, { demo: false }) as any, what = async () => (await get('make')).trouble.map((x: any) => x.what) as string[];
  const knock = (token: string) => fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' }).then((r) => r.status);
  assert.deepEqual(await what(), []);
  const made = await post('connections/add', { name: 'Old laptop', kind: 'agent', projects: 'all' });
  assert.equal(await knock(made.token), 200);
  await post('connections/revoke', { id: made.id });
  assert.equal(await knock(made.token), 401);
  await knock('tsak_wrongwrongwrongwrongwrongwrong');
  assert.deepEqual((await what()).sort(), ['Something asks for the memory with a wrong key', '“Old laptop” still asks with a key you removed'].sort());
  const dir = path.join(dataDir, 'backups'), d = new Date(Date.now() - 9 * 86_400_000).toISOString().replace(/[-:]/g, '').replace('.', '');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `square-${d}.tsbk`), 'x');
  p.db.run(`INSERT INTO helpers(id, purpose, machine, thread_id, status, error, started_at, finished_at) VALUES('h1', 'drafts', ?, 't', 'failed', 'It ran out of time.', ?, ?)`, t3.environmentId, Date.now(), Date.now());
  assert.ok((await what()).includes('The last backup is 9 days old'));
  assert.ok((await what()).includes('Drafts: the agent stopped before it was done'));
  for (const x of (await get('make')).trouble) await post('trouble/hide', { id: x.id });
  assert.deepEqual(await what(), [], 'seen is seen');
  await post('copy/make', {});
  assert.ok(!(await what()).some((x) => x.includes('backup')));
});
