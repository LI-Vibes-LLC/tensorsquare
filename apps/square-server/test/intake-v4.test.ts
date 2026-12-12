import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { GrantRule } from '@tensorsquare/policy';
import { intakeAfterRestore, senderDigest } from '../src/intake/intake.js';
import { signedOutApis } from '../src/shell.js';
import { harness, type Harness } from './helpers.js';
import { v7 } from './intake-helpers.js';

// B3 v4 (round b3-verify, the owner's "simplify, one more round"): no field-name guessing; a restore takes reading away
// outright and holds pre-restore retries; a smaller relay; and the small fixes. Each case fails if its finding comes back.

let h: Harness;
afterEach(async () => {
  await h?.close();
});

async function makeIntake(name = 'Support form') {
  const r = await h.api('POST', '/api/v1/intakes', { name });
  expect(r.status).toBe(201);
  return { id: (r.body.intake as { id: string }).id, key: r.body.key as string };
}
const post = (key: string | null, body: unknown, headers: Record<string, string> = {}, raw?: string, pathPart = '/api/v1/intake/submissions') =>
  fetch(`${h.base}${pathPart}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': v7(h.sq.now()), ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
    body: raw ?? JSON.stringify(body),
  });
const count = (sql: string, ...a: unknown[]) => (h.sq.db.prepare(sql).get(...a) as { n: number }).n;
const fieldsOf = (id: string) => JSON.parse((h.sq.db.prepare('SELECT fields FROM intake_submissions WHERE id = ?').get(id) as { fields: string }).fields) as Record<string, string>;
const events = (prefix: string) => h.sq.journal.list({ limit: 500 }).filter((e) => e.type.startsWith(prefix));
const READ: GrantRule = { effect: 'allow', action: 'intake.read' as GrantRule['action'], target: '*' };
const grant = async (agentId: string, rules: GrantRule[]) => {
  const access = (await h.api('GET', `/api/v1/agents/${agentId}/access`)).body as { rules: GrantRule[]; rules_rev: string };
  const r = await h.api('PATCH', `/api/v1/agents/${agentId}`, { rules: [...access.rules, ...rules], rules_rev: access.rules_rev });
  expect(r.status).toBe(200);
};
const stale = () => h.sq.db.prepare('UPDATE sessions SET auth_at = 0').run();

describe('B3 v4: delete first', () => {
  it('(1) field names never decide: only values shaped like real keys or tokens are removed', async () => {
    h = await harness();
    const f = await makeIntake();
    const key = `tsi_${'A1b2C3d4'.repeat(5)}`;
    const sent = { password: 'hunter2', pin: '1234', cvc: '123', 'secret santa?': 'socks', message: `token ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8 here`, note: `key ${key.slice(0, 9)}​${key.slice(9)}` };
    const r = await post(f.key, sent);
    expect(r.status).toBe(201);
    const got = fieldsOf(((await r.json()) as { id: string }).id);
    expect([got.password, got.pin, got.cvc, got['secret santa?']]).toEqual(['hunter2', '1234', '123', 'socks']);
    expect(got.message).toMatch(/removed/);
    expect(got.note).toMatch(/removed/);
  });

  it('(2) a restore takes every intake.read allow away outright; the owner grants again the normal way', async () => {
    h = await harness();
    const f = await makeIntake();
    await post(f.key, { message: 'one' });
    const a = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] });
    await grant(a.id, [READ]);
    expect(intakeAfterRestore(h.sq)).toEqual({ keys: 1, held: 1, readers: 1 });
    expect((await h.api('GET', `/api/v1/agents/${a.id}/access`)).body.allowed as string[]).not.toContain('intake.read');
    const list = (await h.api('GET', '/api/v1/intakes')).body;
    expect(list).not.toHaveProperty('readers_suspended');
    expect(list.readers).toEqual([]);
    expect((await h.api('POST', '/api/v1/intakes/readers', { allow: true })).status).toBe(404);
    await grant(a.id, [READ]);
    expect((await h.api('GET', '/api/v1/intakes')).body.readers).toEqual([{ id: a.id, name: 'Codex' }]);
  });

  it('(3) a submission whose id is dated before the restore is held on arrival; a later one is not', async () => {
    h = await harness();
    const f = await makeIntake();
    const before = h.sq.now();
    h.clock.advance(60_000);
    intakeAfterRestore(h.sq);
    const fresh = (await h.api('POST', `/api/v1/intakes/${f.id}/key`)).body.key as string;
    const old = await post(fresh, { message: 'queued before the restore' }, { 'idempotency-key': v7(before) });
    expect(old.status).toBe(201);
    h.clock.advance(1_000);
    const late = await post(fresh, { message: 'after' }, { 'idempotency-key': v7(h.sq.now()) });
    expect(late.status).toBe(201);
    const held = (await h.api('GET', `/api/v1/intakes/${f.id}/submissions?held=1`)).body.submissions as { fields: { message: string } }[];
    expect(held.map((s) => s.fields.message)).toEqual(['queued before the restore']);
    const live = (await h.api('GET', `/api/v1/intakes/${f.id}/submissions`)).body.submissions as { fields: { message: string } }[];
    expect(live.map((s) => s.fields.message)).toEqual(['after']);
  });
});

describe('B3 v4: the relay example (verify-7..10, 29)', () => {
  const load = async () =>
    (await import(pathToFileURL(path.resolve(import.meta.dirname, '../../../docs/examples/intake-relay/functions/api/contact.js')).href)) as {
      onRequestPost: (c: { request: Request; env: Record<string, string> }) => Promise<Response>;
    };
  const env = { INTAKE_URL: 'https://square.example.test/api/v1/intake/submissions', INTAKE_KEY: 'tsi_example' };
  const req = (form: Record<string, string>) => new Request('https://site.example.test/api/contact', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() });
  const withSquare = async (answer: () => Response, fn: (sent: { headers: Headers; body: string }[]) => Promise<void>) => {
    const sent: { headers: Headers; body: string }[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (_u: string, init: RequestInit) => (sent.push({ headers: new Headers(init.headers), body: String(init.body) }), answer())) as typeof fetch;
    try {
      await fn(sent);
    } finally {
      globalThis.fetch = real;
    }
  };
  it('thanks only for the Square\'s own stored answer; an expired id asks to send again; never an id among the fields', async () => {
    const mod = await load();
    const id = v7(Date.now());
    const json = (status: number, body: unknown) => () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    await withSquare(json(201, { id: `isb_${'a'.repeat(26)}`, stored: 'new' }), async (sent) => {
      expect((await mod.onRequestPost({ request: req({ message: 'hi' }), env })).status).toBe(400);
      expect(sent.length).toBe(0);
      const r = await mod.onRequestPost({ request: req({ message: 'hi', submission_id: id }), env });
      expect(r.status).toBe(200);
      expect(await r.text()).toMatch(/Thanks/);
      expect(sent[0]!.headers.get('idempotency-key')).toBe(id);
      expect(sent[0]!.body).not.toContain('submission_id');
    });
    await withSquare(() => new Response('<html>a login page</html>', { status: 200, headers: { 'content-type': 'text/html' } }), async () => {
      const r = await mod.onRequestPost({ request: req({ message: 'hi', submission_id: id }), env });
      expect(r.status).toBe(502);
      expect(await r.text()).not.toMatch(/Thanks/);
    });
    await withSquare(json(400, { error: 'INVALID_REQUEST', message: 'That Idempotency-Key is more than 6 days old' }), async () => {
      const r = await mod.onRequestPost({ request: req({ message: 'hi', submission_id: id }), env });
      expect(r.status).toBe(400);
      expect(await r.text()).toMatch(/send (it|your message) again/i);
    });
  });
});

describe('B3 v4: small fixes', () => {
  it('verify-4: the browser\'s draft filter knows every prefix the Square issues, intake keys included', () => {
    const alt = (file: string) => /ts\(\?:([a-z|]+)\)_/.exec(fs.readFileSync(path.resolve(import.meta.dirname, file), 'utf8'))?.[1];
    expect(alt('../../web/src/hooks.ts')).toBe(alt('../../../packages/policy/src/secrets.ts'));
    expect(alt('../../web/src/hooks.ts')?.split('|')).toContain('i');
  });

  it('verify-6, 20: release takes only what the held list shows; a stale single release is refused', async () => {
    h = await harness();
    const f = await makeIntake();
    const r = await post(f.key, { message: 'kept' });
    const { id } = (await r.json()) as { id: string };
    // An expired row, still held: not counted, not shown, so never released.
    h.sq.db.prepare("INSERT INTO intake_submissions (id, intake_id, sender_digest, received_at, fields, bytes) VALUES (?, ?, 'old', ?, '{\"m\":\"x\"}', 9)").run(`isb_${'e'.repeat(26)}`, f.id, new Date(h.sq.now() - 200 * 86_400_000).toISOString());
    intakeAfterRestore(h.sq);
    h.sq.db.prepare('UPDATE intake_submissions SET held_since_restore = ? WHERE id = ?').run(new Date(h.sq.now()).toISOString(), `isb_${'e'.repeat(26)}`);
    const out = await h.api('POST', `/api/v1/intakes/${f.id}/held`, { action: 'release' });
    expect(out.body.count).toBe(1);
    expect(count('SELECT COUNT(*) AS n FROM intake_submissions WHERE id = ? AND held_since_restore IS NOT NULL', `isb_${'e'.repeat(26)}`)).toBe(1);
    await h.api('DELETE', `/api/v1/intakes/${f.id}/submissions/${id}`);
    expect((await h.api('POST', `/api/v1/intakes/${f.id}/held`, { action: 'release', submission: id })).status).toBe(409);
  });

  it('verify-15: a failed retention sweep is a failed worker pass', async () => {
    h = await harness();
    h.sq.db.exec('DROP TABLE intake_submissions');
    const report = await h.worker.intake();
    expect(report.errors.some((e) => e.startsWith('intake:'))).toBe(true);
    expect(report.errors.join(' ')).not.toMatch(/intake_submissions/);
  });

  it('verify-16: the sender digest is of the id\'s 16 bytes', () => {
    expect(senderDigest('itk_x', '01936f3e8c4a7b2d9e1f0a1b2c3d4e5f')).toBe('13f71e1f2208ca01fd6b413b4ad692add894198157e2ebde906835f3416c8c29');
  });

  it('verify-17, 22: a page\'s array stays within its 1 MiB as serialized; the forms list is recorded too', async () => {
    h = await harness();
    const f = await makeIntake();
    const at = (i: number) => new Date(h.sq.now() - (i + 1) * 1000).toISOString();
    const item = (i: number, v: string) => JSON.stringify({ id: `isb_${String(i).padStart(26, '0')}`, received_at: at(i), fields: { m: v } });
    const pad = 16_384 - Buffer.byteLength(item(0, ''));
    const ins = h.sq.db.prepare('INSERT INTO intake_submissions (id, intake_id, sender_digest, received_at, fields, bytes) VALUES (?, ?, ?, ?, ?, ?)');
    for (let i = 0; i < 64; i++) ins.run(`isb_${String(i).padStart(26, '0')}`, f.id, `d${i}`, at(i), JSON.stringify({ m: 'x'.repeat(pad) }), pad);
    expect(Buffer.byteLength(item(0, 'x'.repeat(pad)))).toBe(16_384);
    const a = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] });
    await grant(a.id, [READ]);
    const c = await h.mcp(a.key);
    const page = await h.tool(c, 'square_intake_submissions', { intake: f.id, limit: 100 });
    expect(Buffer.byteLength(JSON.stringify(page.submissions))).toBeLessThanOrEqual(1024 * 1024);
    expect((page.submissions as unknown[]).length).toBe(63);
    await h.tool(c, 'square_intake_submissions');
    expect(events('intake.forms_read_by_agent').map((e) => (e.payload as { forms: number }).forms)).toEqual([1]);
  });

  it('verify-21: on a Square without the intake\'s tables, or with nothing new, a restore records nothing', async () => {
    h = await harness();
    await makeIntake();
    intakeAfterRestore(h.sq);
    expect(intakeAfterRestore(h.sq)).toEqual({ keys: 0, held: 0, readers: 0 });
    expect(events('intake.restored').length).toBe(1);
    h.sq.db.exec('DROP TABLE intake_submissions; DROP TABLE intakes;');
    expect(intakeAfterRestore(h.sq)).toEqual({ keys: 0, held: 0, readers: 0 });
    expect(events('intake.restored').length).toBe(1);
  });

  it('verify-24, 25: a closed cutover answers any spelling of the path as the shell does; the Bearer scheme is read as elsewhere', async () => {
    h = await harness({ env: { TS_CUTOVER_CLOSED: '1' } });
    const shell = express().use(signedOutApis());
    const srv = shell.listen(0);
    try {
      const ref = await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/API/V1/INTAKE/SUBMISSIONS`, { method: 'POST' });
      const live = await post(null, { m: 'x' }, {}, undefined, '/API/V1/INTAKE/SUBMISSIONS');
      expect(live.status).toBe(ref.status);
      expect(await live.text()).toBe(await ref.text());
    } finally {
      srv.close();
    }
    await h.close();
    h = await harness();
    const f = await makeIntake();
    expect((await post(null, { m: 'lower' }, { authorization: `bearer ${f.key}` })).status).toBe(201);
    expect((await post(null, { m: 'bare' }, { authorization: f.key })).status).toBe(401);
  });

  it('verify-26: a new bot whose first rules let it read submissions needs a fresh proof', async () => {
    h = await harness();
    stale();
    expect((await h.api('POST', '/api/v1/agents', { name: 'Reader', vendor: 'openai', reachability: ['pull'], rules: [READ] })).body.error).toBe('CONFIRM_REQUIRED');
    expect((await h.api('POST', '/api/v1/agents', { name: 'Plain', vendor: 'openai', reachability: ['pull'] })).status).toBe(200);
  });

  it('verify-27: a form post with invalid UTF-8 after percent-decoding is refused', async () => {
    h = await harness();
    const f = await makeIntake();
    const form = (body: string) => post(f.key, null, { 'content-type': 'application/x-www-form-urlencoded' }, body);
    expect((await form('message=%FF')).status).toBe(400);
    expect((await form('%E2%82=x')).status).toBe(400);
    const ok = await form('message=%E2%82%AC+5');
    expect(ok.status).toBe(201);
    expect(fieldsOf(((await ok.json()) as { id: string }).id)).toEqual({ message: '€ 5' });
    expect(count('SELECT COUNT(*) AS n FROM intake_submissions')).toBe(1);
  });
});
