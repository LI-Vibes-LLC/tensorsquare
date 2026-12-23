// What the screens can do and what an agent can do is one list, said in two places. They may never part.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ACTS, ALONE, ALONE_READS, AREAS, LOOKS, says } from '../src/catalog.ts';
import type { Parts } from '../src/square/parts.ts';
import { shop } from './square-parts.ts';

test('Every read and every press of the screens is in the catalogue, or stays with the owner for a reason that is said', async (t) => {
  const s = await shop(t), { looks, acts } = s.s.agents.names;
  assert.deepEqual([...Object.keys(LOOKS), ...Object.keys(ALONE_READS)].sort(), [...looks].sort());
  assert.deepEqual([...Object.keys(ACTS), ...Object.keys(ALONE)].sort(), [...acts].sort());
  for (const k of Object.keys(ACTS)) assert.ok(!(k in ALONE), k);
  for (const [k, e] of Object.entries({ ...LOOKS, ...ACTS })) {
    assert.ok(e.area in AREAS, k);
    assert.ok(e.title.length > 5 && e.title.length < 90 && !/[\u2014]/.test(e.title), `${k}: ${e.title}`);
    for (const [f, v] of Object.entries(e.with ?? {})) assert.ok(/^[a-zA-Z0-9]+$/.test(f) && says(v).length > 1, `${k}.${f}`);
  }
  for (const [k, why] of Object.entries({ ...ALONE, ...ALONE_READS })) assert.ok(why.length > 15, k);
});
test('Whatever is public, final, opens something or starts an agent that asks nobody asks for the owner first', () => {
  const none = { db: { get: () => undefined } } as unknown as Parts, asks = (k: string, b: object = {}) => { const w = ACTS[k]!.word; return typeof w === 'function' ? w(b, none) : w; };
  for (const k of ['tests/start', 'tests/resume', 'tests/again', 'loop/now', 'loop/again', 'loop/heard', 'loop/issue', 'loop/look', 'loop/sort', 'stranger/visit']) assert.ok(asks(k), k);
  for (const k of ['voice', 'neverSay', 'strangerAddress', 'strangerGoal']) assert.ok(asks('settings/set', { patch: { [k]: '' } }), k);
  for (const k of ['site/send', 'site/publish', 'site/back', 'night/tellsite', 'tests/reveal', 'tests/close', 'bank/settle', 'bank/retire', 'bank/undo', 'bank/forget', 'question/answer', 'updates/install', 't3/disconnect', 'sessions/end', 'connections/revoke', 'connections/line', 'share/bin', 'night/bin', 'tests/bin', 'packs/bin']) assert.ok(asks(k), k);
  assert.ok(asks('settings/set', { patch: { look: 'rain', botDoor: true } }) && asks('settings/set', { patch: { nights: true } }) && asks('settings/set', { patch: { updates: 'night' } }) && asks('settings/set', { patch: { startMode: 'auto' } }));
  assert.equal(asks('settings/set', { patch: { look: 'rain', botDoor: false } }) ?? null, null);
  assert.ok(asks('task/start', { mode: 'auto' }) && !asks('task/start', {}) && !asks('task/start', { mode: 'approval-required' }));
  for (const [k, on] of [['share/open', 1], ['loop/open', 1], ['loop/public', 1], ['bank/link', 1]] as const) assert.ok(on && asks(k, { on: true }) && !asks(k, { on: false }), k);
  assert.ok(asks('loop/aim', { auto: true }) && asks('loop/aim', { open: true }) && asks('loop/aim', {}));
});
