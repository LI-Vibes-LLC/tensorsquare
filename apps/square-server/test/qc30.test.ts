import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { DEFAULT_AGENT_RULES } from '@tensorsquare/policy';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getPrincipal } from '../src/principals.js';
import { queueWakes, sendWakes } from '../src/wake/wake.js';
import { harness, type Harness } from './helpers.js';

// QC30: the third round after a TensorBank pull (wake-ups past large backlogs).

let h: Harness;
let builder: { id: string; key: string };
let friend: { id: string; key: string };
let other: { id: string; key: string };
let rx: http.Server;
let rxUrl = '';
let got: string[] = [];

beforeEach(async () => {
  h = await harness();
  builder = await h.addAgent({ name: 'Builder', vendor: 'openai' });
  friend = await h.addAgent({ name: 'Friend', vendor: 'openai' });
  other = await h.addAgent({ name: 'Other', vendor: 'openai' });
  got = [];
  rx = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      got.push(b);
      res.end();
    });
  });
  await new Promise<void>((r) => rx.listen(0, '127.0.0.1', r));
  rxUrl = `http://127.0.0.1:${(rx.address() as AddressInfo).port}/wake`;
});

afterEach(async () => {
  await new Promise((r) => rx.close(r));
  await h.close();
});

const rules = (extra: Record<string, string>[] = []) => [...DEFAULT_AGENT_RULES, { effect: 'allow', action: 'wake.subscribe', target: '*' }, ...extra];

const subscribe = async () => {
  await h.api('PATCH', `/api/v1/agents/${builder.id}`, { rules_rev: await h.rulesRev(builder.id), rules: rules() });
  await h.tool(await h.mcp(builder.key), 'square_wake_subscribe', { url: rxUrl });
};

/** Many asks from one agent to Builder, straight through the Square's pipeline, paced within its limits. */
const send = async (from: { id: string }, n: number, label: string) => {
  const sender = getPrincipal(h.sq.db, from.id)!;
  for (let i = 0; i < n; i++) {
    h.sq.submit({ sender, binding: 'mcp', intent: 'ask', to: ['Builder'], text: `${label} ${i}` });
    if (i % 25 === 24) {
      h.clock.advance(61_000);
      await h.worker.maintain();
    }
  }
  await h.worker.maintain();
};

describe('QC30', () => {
  it('QC30-2/3: past one wake\'s batch, the rest still wake it, and a dropped first batch never hides the rest', async () => {
    await subscribe();
    await send(friend, 500, 'first batch');
    await send(other, 1, 'beyond it');
    expect(queueWakes(h.sq)).toBe(1);
    // The first batch is hidden before it is sent: that wake is dropped, but what lies beyond it is not forgotten.
    await h.api('PATCH', `/api/v1/agents/${builder.id}`, { rules_rev: await h.rulesRev(builder.id), rules: rules([{ effect: 'deny', action: 'thread.read', target: friend.id }]) });
    await sendWakes(h.sq);
    expect(got).toHaveLength(0);
    await h.worker.network();
    expect(got).toHaveLength(1);
  }, 60_000);

  it('QC30-2: hundreds of readable messages already woken for never hide a new one', async () => {
    await subscribe();
    await send(friend, 520, 'old');
    await h.worker.network(); // the first 500
    await h.worker.network(); // the rest
    expect(got).toHaveLength(2);
    await send(other, 1, 'new');
    await h.worker.network();
    expect(got).toHaveLength(3);
  }, 60_000);

  it('QC30-4: a new notice behind 200 others it was woken for still wakes it', async () => {
    await subscribe();
    const add = h.sq.db.prepare("INSERT INTO notices (id, principal_id, kind, subject, text, created_at) VALUES (?, ?, 'info', 'x', 'something changed', ?)");
    for (let i = 0; i < 210; i++) add.run(`ntc_old${String(i).padStart(4, '0')}`, builder.id, new Date(h.clock.now() + i).toISOString());
    await h.worker.network();
    expect(got).toHaveLength(1);
    add.run('ntc_new', builder.id, new Date(h.clock.now() + 1000).toISOString());
    await h.worker.network();
    expect(got).toHaveLength(2);
  });
});
