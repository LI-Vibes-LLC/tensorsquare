import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import { test } from 'node:test';
import { GRACE_MS, Push } from '../src/push.ts';
import { shop } from './square-parts.ts';

test('A phone gets one empty ping for each question, signed, a minute after it came up, and only when nobody is looking', async (t) => {
  const { t3, p } = await shop(t, { demo: false }) as any, sent: { url: string; headers: any; body: unknown }[] = [];
  let here = false, now = Date.now(), answer = 201;
  const push = new Push({ db: p.db, secrets: p.secrets, here: () => here, now: () => now, send: (async (url: string, o: any) => { sent.push({ url, headers: o.headers, body: o.body }); return new Response(null, { status: answer }); }) as any });
  const ask = (title: string) => { const x = t3.add({ title, projectId: 'p1' }, [['you', 'Go.']]); t3.ask(x, [{ id: 'q', header: 'Pick', question: 'Red or blue?', options: [{ label: 'Red' }], multiSelect: false }]); };
  ask('Secret plan');
  await p.hub.sync();
  assert.equal(await push.tick(), 0, 'no device asked for it');
  push.on('sess1', 'Phone', 'https://push.example/send/abc');
  assert.equal(await push.tick(), 0, 'not in the first minute');
  now += GRACE_MS + 1000;
  here = true;
  assert.equal(await push.tick(), 0, 'somebody is looking');
  here = false;
  assert.equal(await push.tick(), 1);
  assert.equal(await push.tick(), 0, 'once for each question');
  const [m] = sent, [, jwt, k] = /^vapid t=([^,]+), k=(.+)$/.exec(m!.headers.authorization)!, [h, b, s] = jwt!.split('.'), claims = JSON.parse(Buffer.from(b!, 'base64url').toString()), raw = Buffer.from(k!, 'base64url');
  assert.equal(m!.body, undefined);
  assert.ok(!JSON.stringify(sent).includes('Secret'), 'no word of it leaves');
  assert.equal(claims.aud, 'https://push.example');
  assert.ok(claims.exp > now / 1000 && claims.exp < now / 1000 + 86_400);
  assert.ok(verify('sha256', Buffer.from(`${h}.${b}`), { key: createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') }, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, Buffer.from(s!, 'base64url')), 'the signature fits the key the browser was given');
  assert.deepEqual(push.waiting(), { n: 1, title: 'Secret plan' });
  // One that asks nothing and waits for a yes counts as well, once.
  t3.add({ title: 'Clean up', projectId: 'p1', status: 'running', waitingForInput: true, updatedAt: new Date(now).toISOString() }, [['you', 'Go.']]);
  await p.hub.sync();
  assert.equal(await push.tick(), 0, 'not in the first minute');
  now += GRACE_MS + 1000;
  assert.equal(await push.tick(), 1);
  assert.equal(await push.tick(), 0);
  assert.equal(push.waiting().n, 2);
  // The phone was reset: the maker of the browser says the address is gone.
  answer = 410;
  ask('Another');
  await p.hub.sync();
  now += GRACE_MS + 1000;
  await push.tick();
  assert.deepEqual(push.devices(), []);
});
test('Only an address out on the web is ever called, and signing a browser out ends its notices', async (t) => {
  const { p, get, post, base, cookie } = await shop(t, { demo: false }) as any;
  for (const endpoint of ['http://push.example/x', 'https://127.0.0.1/x', 'https://localhost/x', 'https://box.tail.ts.net/x', 'https://[::1]/x', 'nope', undefined]) assert.equal((await post('push/on', { endpoint })).status, 400, String(endpoint));
  assert.equal((await post('push/on', { endpoint: 'https://push.example/x' })).status, 200);
  assert.equal((await get('pushkey')).on, true);
  assert.equal(p.secrets.get('push').devices.length, 1);
  const [me] = (await get('settings')).sessions;
  await fetch(`${base}/api/sessions/end`, { method: 'POST', headers: { origin: base, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ id: me.id }) });
  assert.equal(p.secrets.get('push').devices.length, 0);
});
