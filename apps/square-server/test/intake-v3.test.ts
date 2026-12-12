import fs from 'node:fs';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { allowedActions, decide, findSecrets, ACTIONS, type GrantRule } from '@tensorsquare/policy';
import { applyIntakeRetention, readFields } from '../src/intake/intake.js';
import { callHasCredential } from '../src/mcp/server.js';
import { createAgent, NO_SESSION } from '../src/principals.js';
import { signedOutApis } from '../src/shell.js';
import { harness, type Harness } from './helpers.js';
import { v7 } from './intake-helpers.js';

// B3 v3: submissions stay in the Square; agents read them only through square_intake_submissions with an
// explicit intake.read grant; a restore holds what it brought back and suspends readers. Each case fails if its finding comes back.

let h: Harness;
afterEach(async () => {
  await h?.close();
});

async function makeIntake(name = 'Support form') {
  const r = await h.api('POST', '/api/v1/intakes', { name });
  expect(r.status).toBe(201);
  return { id: (r.body.intake as { id: string }).id, key: r.body.key as string };
}
const post = (key: string | null, body: unknown, headers: Record<string, string> = {}, raw?: string) =>
  fetch(`${h.base}/api/v1/intake/submissions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': v7(h.sq.now()), ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
    body: raw ?? JSON.stringify(body),
  });
const count = (sql: string, ...a: unknown[]) => (h.sq.db.prepare(sql).get(...a) as { n: number }).n;
const fieldsOf = (id: string) => JSON.parse((h.sq.db.prepare('SELECT fields FROM intake_submissions WHERE id = ?').get(id) as { fields: string }).fields) as Record<string, string>;
const grant = async (agentId: string, rules: GrantRule[]) => {
  const access = (await h.api('GET', `/api/v1/agents/${agentId}/access`)).body as { rules: GrantRule[]; rules_rev: string };
  const r = await h.api('PATCH', `/api/v1/agents/${agentId}`, { rules: [...access.rules, ...rules], rules_rev: access.rules_rev });
  expect(r.status).toBe(200);
};
const READ: GrantRule = { effect: 'allow', action: 'intake.read' as GrantRule['action'], target: '*' };

describe('B3 v3: the removal (design-13)', () => {
  it('no TensorBank filing is left: no Bank columns or queue, no save route, and every owner view and action works', async () => {
    h = await harness();
    const cols = (h.sq.db.prepare("SELECT name FROM pragma_table_info('intake_submissions')").all() as { name: string }[]).map((c) => c.name);
    expect(cols.filter((c) => c.startsWith('bank'))).toEqual([]);
    expect((h.sq.db.prepare("SELECT name FROM pragma_table_info('intakes')").all() as { name: string }[]).map((c) => c.name)).not.toContain('bank_filing');
    expect(h.sq.db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'intake_bank%'").all()).toEqual([]);
    const a = await makeIntake();
    expect(JSON.stringify((await h.api('GET', '/api/v1/intakes')).body)).not.toMatch(/bank/i);
    expect((await h.api('POST', `/api/v1/intakes/${a.id}/save-to-bank`)).status).toBe(404);
    const r = await post(a.key, { m: 'x' });
    const { id } = (await r.json()) as { id: string };
    expect(JSON.stringify((await h.api('GET', `/api/v1/intakes/${a.id}/submissions`)).body)).not.toMatch(/bank/i);
    const del = await h.api('DELETE', `/api/v1/intakes/${a.id}/submissions/${id}`);
    expect(del.status).toBe(200);
    expect(JSON.stringify(del.body)).not.toMatch(/bank/i);
    const rem = await h.api('DELETE', `/api/v1/intakes/${a.id}`);
    expect(rem.status).toBe(200);
    expect(JSON.stringify(rem.body)).not.toMatch(/bank/i);
  });
});

describe('B3 v3: intake.read, one decision (design-1, 15, 16)', () => {
  const agent = { id: 'prn_a', kind: 'agent' as const, vendor: null };
  const other = { id: 'prn_b', kind: 'agent' as const, vendor: null };
  const may = (rules: GrantRule[], who = agent) => decide(who, rules, 'intake.read', null).allowed;
  it('only an allow naming it towards anyone grants it; any matching deny wins; never a guest or a Road peer', () => {
    expect(ACTIONS['intake.read']).toMatchObject({ id: 'intake.read', title: 'Read website form submissions' });
    expect(may([{ effect: 'allow', action: '*', target: '*' }])).toBe(false);
    expect(may([{ effect: 'allow', action: 'tag:read', target: '*' }])).toBe(false);
    expect(may([{ effect: 'allow', action: 'tag:external', target: '*' }])).toBe(false);
    expect(may([{ ...READ, target: 'kind:agent' }])).toBe(false);
    expect(may([READ])).toBe(true);
    expect(may([READ, { effect: 'deny', action: 'intake.read' as GrantRule['action'], target: `prn_${'x'.repeat(26)}` }])).toBe(false);
    expect(may([READ, { effect: 'deny', action: 'tag:external', target: 'kind:guest' }])).toBe(false);
    expect(may([READ, { effect: 'deny', action: '*', target: 'vendor:openai' }])).toBe(false);
    expect(may([READ], { id: 'prn_g', kind: 'guest' as never, vendor: null })).toBe(false);
    expect(may([READ], { id: 'prn_r', kind: 'road_agent' as never, vendor: null })).toBe(false);
    // Every report uses the same decision.
    expect(allowedActions(agent, [{ effect: 'allow', action: '*', target: '*' }], [other])).not.toContain('intake.read');
    expect(allowedActions(agent, [READ], [other])).toContain('intake.read');
  });

  it('the access preview, an agent\'s saved access and its doctor agree with the tool', async () => {
    h = await harness();
    const a = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] });
    const preview = async (rules: GrantRule[]) => (await h.api('POST', '/api/v1/access-preview', { rules })).body.allowed as string[];
    expect(await preview([{ effect: 'allow', action: '*', target: '*' }])).not.toContain('intake.read');
    expect(await preview([READ])).toContain('intake.read');
    await grant(a.id, [{ effect: 'allow', action: 'tag:read', target: '*' }]);
    expect((await h.api('GET', `/api/v1/agents/${a.id}/access`)).body.allowed as string[]).not.toContain('intake.read');
    const c = await h.mcp(a.key);
    expect((await c.listTools()).tools.map((t) => t.name)).not.toContain('square_intake_submissions');
    expect((await h.tool(c, 'square_doctor')).may as string[]).not.toContain('intake.read');
    await grant(a.id, [READ]);
    expect((await h.api('GET', `/api/v1/agents/${a.id}/access`)).body.allowed as string[]).toContain('intake.read');
    const c2 = await h.mcp(a.key);
    expect((await c2.listTools()).tools.map((t) => t.name)).toContain('square_intake_submissions');
    expect((await h.tool(c2, 'square_doctor')).may as string[]).toContain('intake.read');
  });
});

describe('B3 v3: square_intake_submissions', () => {
  it('a granted agent reads live, unheld submissions as untrusted data; nothing else; each read logged with the count sent', async () => {
    h = await harness();
    const f = await makeIntake();
    for (const m of ['one', 'two', 'three']) expect((await post(f.key, { message: m })).status).toBe(201);
    const subs = (await h.api('GET', `/api/v1/intakes/${f.id}/submissions`)).body.submissions as { id: string }[];
    await h.api('DELETE', `/api/v1/intakes/${f.id}/submissions/${subs[0]!.id}`);
    const a = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] });
    await grant(a.id, [READ]);
    const c = await h.mcp(a.key);
    const forms = await h.tool(c, 'square_intake_submissions');
    expect(forms.intakes).toEqual([{ id: f.id, name: 'Support form', retention_days: 90, submissions: 2 }]);
    const page = await h.tool(c, 'square_intake_submissions', { intake: f.id });
    expect(page.untrusted).toBe(true);
    const got = page.submissions as { id: string; fields: { message: string } }[];
    expect(got.map((s) => s.fields.message)).toEqual(['two', 'one']);
    expect(JSON.stringify(page)).not.toMatch(/sender|digest|three/);
    expect(page.next).toBeNull();
    const reads = h.sq.journal.list({ limit: 200 }).filter((e) => e.type === 'intake.read_by_agent');
    expect(reads.map((e) => (e.payload as { count: number }).count)).toEqual([2]);
    // Revoked: refused on the next call, whatever the session saw at its start.
    const access = (await h.api('GET', `/api/v1/agents/${a.id}/access`)).body as { rules: GrantRule[]; rules_rev: string };
    await h.api('PATCH', `/api/v1/agents/${a.id}`, { rules: access.rules.filter((r) => r.action !== 'intake.read'), rules_rev: access.rules_rev });
    // Refused at once: the tool is gone from its next request (or, mid-request, refused by the call's own check).
    const after = await h.tool(c, 'square_intake_submissions', { intake: f.id }).catch((e: Error) => ({ error: e.message }));
    expect(after.error).toBeDefined();
    expect(h.sq.journal.list({ limit: 200 }).filter((e) => e.type === 'intake.read_by_agent').length).toBe(1);
  });

  it('a guest is never offered it, whatever its rules say', async () => {
    h = await harness();
    const g = createAgent(h.sq.db, h.sq.sealer, { name: 'Visitor', vendor: 'openai', reachability: ['pull'] }, true, { proof: NO_SESSION('fixture'), kind: 'guest', rules: [READ] });
    const c = await h.mcp(g.key);
    expect((await c.listTools()).tools.map((t) => t.name)).not.toContain('square_intake_submissions');
  });

  it('a page is bounded by its serialized size, with a cursor at the first row left out (design-21)', async () => {
    h = await harness();
    const f = await makeIntake();
    const ins = h.sq.db.prepare('INSERT INTO intake_submissions (id, intake_id, sender_digest, received_at, fields, bytes) VALUES (?, ?, ?, ?, ?, ?)');
    const big = JSON.stringify(Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`f${i}`, '\u0001'.repeat(7_900)])));
    for (let i = 0; i < 50; i++) ins.run(`isb_${String(i).padStart(26, '0')}`, f.id, `d${i}`, new Date(h.sq.now() - i * 1000).toISOString(), big, big.length);
    const a = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] });
    await grant(a.id, [READ]);
    const c = await h.mcp(a.key);
    const page = await h.tool(c, 'square_intake_submissions', { intake: f.id, limit: 50 });
    expect(page.error).toBeUndefined();
    const n = (page.submissions as unknown[]).length;
    expect(n).toBeGreaterThan(0);
    expect(n).toBeLessThan(50);
    expect(page.next).toMatch(/\|isb_/);
    const reads = h.sq.journal.list({ limit: 200 }).filter((e) => e.type === 'intake.read_by_agent');
    expect((reads[0]!.payload as { count: number }).count).toBe(n);
  });
});

describe('B3 v3: credentials (design-2, 9, 10; r2-9, r2-10)', () => {
  const key = `tsi_${'A1b2C3d4'.repeat(5)}`;
  it('an intake key is a Square credential everywhere: mediation, the Bank\'s own detector, the gateway on normalised values', () => {
    expect(findSecrets(`here: ${key}`).length).toBeGreaterThan(0);
    expect(callHasCredential({ title: 'note', content_md: `${key.slice(0, 10)}\u0000${key.slice(10)}` })).toBe(true);
    expect(callHasCredential({ items: [{ text: `x ${key.slice(0, 12)}​${key.slice(12)}` }] })).toBe(true);
    expect(callHasCredential({ title: 'note', content_md: 'ordinary words' })).toBe(false);
  });

  it('numbers are kept exactly as sent (design-11, 12; r2-28), and refusals never echo a field name', async () => {
    h = await harness();
    const f = await makeIntake();
    const raw = '{"order":9007199254740993,"big":1e400,"tiny":1e-400,"price":0.10,"list":[1e400,2],"ok":true}';
    const r = await post(f.key, null, {}, raw);
    expect(r.status).toBe(201);
    expect(fieldsOf(((await r.json()) as { id: string }).id)).toEqual({ order: '9007199254740993', big: '1e400', tiny: '1e-400', price: '0.10', list: '1e400, 2', ok: 'true' });
    const name = 'my-very-own-field-name';
    const bad = await post(f.key, { [name]: { nested: 1 } });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(await bad.json())).not.toContain(name);
  });
});

describe('B3 v3: the public endpoint', () => {
  it('Idempotency-Key is a UUIDv7: canonical, dated within its window, digested from its bytes (design-19, r2-25)', async () => {
    h = await harness();
    const f = await makeIntake();
    const now = h.sq.now();
    expect((await post(f.key, { m: 'v4' }, { 'idempotency-key': '0b9e3c1a-6f3e-4a3b-9c1d-2e4f5a6b7c8d' })).status).toBe(400);
    expect((await post(f.key, { m: 'free' }, { 'idempotency-key': 'form-1' })).status).toBe(400);
    const id = v7(now);
    expect((await post(f.key, { m: 'a' }, { 'idempotency-key': id })).status).toBe(201);
    expect((await post(f.key, { m: 'a' }, { 'idempotency-key': id.toUpperCase() })).status).toBe(200);
    expect((await post(f.key, { m: 'old' }, { 'idempotency-key': v7(now - 6 * 86_400_000 - 1) })).status).toBe(400);
    expect((await post(f.key, { m: 'edge' }, { 'idempotency-key': v7(now - 6 * 86_400_000) })).status).toBe(201);
    expect((await post(f.key, { m: 'ahead' }, { 'idempotency-key': v7(now + 86_400_000 + 1) })).status).toBe(400);
    // Deleted, its receipt outlives every retry the window allows.
    const sub = (await h.api('GET', `/api/v1/intakes/${f.id}/submissions`)).body.submissions as { id: string; fields: { m: string } }[];
    await h.api('DELETE', `/api/v1/intakes/${f.id}/submissions/${sub.find((s) => s.fields.m === 'a')!.id}`);
    for (let d = 0; d < 6; d++) {
      h.clock.advance(86_400_000);
      applyIntakeRetention(h.sq);
      expect((await post(f.key, { m: 'a' }, { 'idempotency-key': id })).status, `day ${d + 1}`).toBe(200);
    }
    h.clock.advance(86_400_000 + 1);
    applyIntakeRetention(h.sq);
    expect((await post(f.key, { m: 'a' }, { 'idempotency-key': id })).status).toBe(400);
    expect(count("SELECT COUNT(*) AS n FROM intake_submissions WHERE fields LIKE '%\"a\"%'")).toBe(0);
  });

  it('every other method and an exhausted failure count answer as the signed-out shell; a valid key still works (r2-18, design-24)', async () => {
    h = await harness();
    const f = await makeIntake();
    const shell = express().use(signedOutApis());
    const srv = shell.listen(0);
    try {
      const shellBase = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
      for (const method of ['OPTIONS', 'GET', 'HEAD', 'PUT', 'DELETE']) {
        const [live, ref] = await Promise.all([fetch(`${h.base}/api/v1/intake/submissions`, { method }), fetch(`${shellBase}/api/v1/intake/submissions`, { method })]);
        expect(live.status, method).toBe(ref.status);
        expect(live.headers.get('allow'), method).toBe(ref.headers.get('allow'));
        expect(live.headers.get('cache-control'), method).toBe(ref.headers.get('cache-control'));
        expect(await live.text(), method).toBe(await ref.text());
      }
      for (let i = 0; i < 70; i++) {
        const r = await post('tsi_nope', { m: 'x' });
        expect(r.status).toBe(401);
        expect(await r.json()).toEqual({ error: 'UNAUTHENTICATED', message: 'Sign in again.' });
      }
      expect((await post(f.key, { m: 'from the relay' })).status).toBe(201);
    } finally {
      srv.close();
    }
  });

  it('the stored-bytes budget charges what is stored, exactly; a small submission fits when a large one would not (r2-12, design-17)', async () => {
    h = await harness({ env: { TS_INTAKE_MAX_STORED_BYTES: '1048576', TS_INTAKE_MAX_BYTES: '65536' } });
    const f = await makeIntake();
    const r = await post(f.key, { password: 'x' });
    const id = ((await r.json()) as { id: string }).id;
    const row = h.sq.db.prepare('SELECT fields, bytes FROM intake_submissions WHERE id = ?').get(id) as { fields: string; bytes: number };
    expect(row.bytes).toBe(Buffer.byteLength(row.fields));
    // Fill to within 1 KiB of the budget: a 100-byte submission still fits (the wire cap is 64 KiB).
    h.sq.db.prepare("INSERT INTO intake_submissions (id, intake_id, sender_digest, received_at, fields, bytes) VALUES (?, ?, 'filler', ?, '{}', ?)").run(`isb_${'f'.repeat(26)}`, f.id, new Date(h.sq.now() - 3_600_000).toISOString(), 1_048_576 - row.bytes - 1_024);
    expect((await post(f.key, { m: 'small' })).status).toBe(201);
    expect((await post(f.key, { m: 'z'.repeat(2_000) })).status).toBe(503);
    expect(count('SELECT COALESCE(SUM(bytes), 0) AS n FROM intake_submissions WHERE deleted_at IS NULL')).toBeLessThanOrEqual(1_048_576);
  });

  it('free space that can\'t be read refuses, fail closed, as 503 (r2-13, design-18)', async () => {
    h = await harness();
    const f = await makeIntake();
    const real = fs.statfsSync;
    (fs as { statfsSync: unknown }).statfsSync = () => {
      throw new Error('no answer');
    };
    try {
      const r = await post(f.key, { m: 'x' });
      expect(r.status).toBe(503);
      expect(count('SELECT COUNT(*) AS n FROM intake_submissions')).toBe(0);
    } finally {
      (fs as { statfsSync: unknown }).statfsSync = real;
    }
  });
});

describe('B3 v3: the owner side', () => {
  it('retention decides inside the transaction that deletes (r2-8)', async () => {
    h = await harness();
    const f = await makeIntake();
    await h.api('PATCH', `/api/v1/intakes/${f.id}`, { retention_days: 1 });
    await post(f.key, { m: 'keep me' });
    h.clock.advance(2 * 86_400_000);
    // The owner lengthens retention just as the worker's pass begins its transaction.
    const db = h.sq.db as unknown as { transaction: (fn: () => unknown) => { immediate: () => unknown } };
    const real = db.transaction.bind(db);
    db.transaction = (fn) => {
      const t = real(fn);
      return { immediate: () => (h.sq.db.prepare('UPDATE intakes SET retention_days = 3650').run(), t.immediate()) };
    };
    try {
      expect(applyIntakeRetention(h.sq)).toBe(0);
    } finally {
      db.transaction = real;
    }
    expect(count('SELECT COUNT(*) AS n FROM intake_submissions WHERE fields IS NOT NULL')).toBe(1);
  });

  it('a history failure after a key is made still hands the key over, even when the gap count can\'t be written (r2-26)', async () => {
    h = await harness();
    const f = await makeIntake();
    const j = h.sq.journal as unknown as { append: (e: unknown) => void };
    const real = j.append.bind(j);
    j.append = () => {
      throw new Error('history unavailable');
    };
    h.sq.db.exec("CREATE TRIGGER t_no_settings_i BEFORE INSERT ON settings BEGIN SELECT RAISE(ABORT, 'read only'); END; CREATE TRIGGER t_no_settings_u BEFORE UPDATE ON settings BEGIN SELECT RAISE(ABORT, 'read only'); END;");
    try {
      const r = await h.api('POST', `/api/v1/intakes/${f.id}/key`);
      expect(r.status).toBe(200);
      expect(r.body.key).toMatch(/^tsi_/);
    } finally {
      j.append = real;
      h.sq.db.exec('DROP TRIGGER t_no_settings_i; DROP TRIGGER t_no_settings_u;');
    }
  });

  it('export reads one snapshot up to one cutoff, and stops without "complete" once the session ends (design-6, 7; r2-15, 16)', async () => {
    h = await harness();
    const f = await makeIntake();
    const ins = h.sq.db.prepare('INSERT INTO intake_submissions (id, intake_id, sender_digest, received_at, fields, bytes) VALUES (?, ?, ?, ?, ?, ?)');
    const body = JSON.stringify({ m: 'y'.repeat(60_000) });
    const t0 = h.sq.now() - 3_600_000;
    for (let i = 0; i < 400; i++) ins.run(`isb_${String(i).padStart(26, '0')}`, f.id, `d${i}`, new Date(t0 + i).toISOString(), body, body.length);
    const read = async (onFirst: () => void) => {
      const r = await fetch(`${h.base}/api/v1/intakes/${f.id}/export`, { headers: { cookie: h.cookie } });
      const reader = r.body!.getReader();
      const dec = new TextDecoder();
      let text = '';
      let first = true;
      for (;;) {
        const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }));
        if (done) break;
        text += dec.decode(value, { stream: true });
        if (first) {
          first = false;
          onFirst();
          await new Promise((ok) => setTimeout(ok, 50));
        }
      }
      return text;
    };
    // Changes made while it streams are not in it: a later row, a deletion.
    const snap = await read(() => {
      h.clock.advance(1_000);
      ins.run(`isb_${'n'.repeat(26)}`, f.id, 'dn', new Date(h.sq.now()).toISOString(), body, body.length);
      h.sq.db.prepare("UPDATE intake_submissions SET fields = NULL, deleted_at = ? WHERE id = ?").run(new Date(h.sq.now()).toISOString(), `isb_${String(399).padStart(26, '0')}`);
    });
    const j = JSON.parse(snap) as { submissions: { id: string }[]; complete: boolean };
    expect(j.complete).toBe(true);
    expect(j.submissions.length).toBe(400);
    expect(j.submissions.some((s) => s.id === `isb_${'n'.repeat(26)}`)).toBe(false);
    // The session ends while it streams: no more rows, and no "complete".
    const cut = await read(() => h.sq.db.prepare('DELETE FROM sessions').run());
    expect(cut).not.toContain('"complete":true');
    // Activity says which (verify-14), newest first: the second interrupted, the first complete.
    expect(h.sq.journal.list({ limit: 500 }).filter((e) => e.type.startsWith('intake.export')).map((e) => [e.type, (e.payload as { complete?: boolean }).complete])).toEqual([
      ['intake.export_interrupted', false],
      ['intake.exported', true],
    ]);
  });
});

describe('B3 v3: input fields', () => {
  it('readFields keeps names and values as sent', () => {
    expect(readFields(Buffer.from('{"a":"x","b":"y"}'), 'application/json')).toEqual({ a: 'x', b: 'y' });
  });
});
