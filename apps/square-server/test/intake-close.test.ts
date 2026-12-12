import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { GrantRule } from '@tensorsquare/policy';
import { applyIntakeRetention, flushIntakeRestoreAudit, intakeAfterRestore } from '../src/intake/intake.js';
import { getSetting, setSetting } from '../src/db.js';
import { getPrincipal } from '../src/principals.js';
import { harness, type Harness } from './helpers.js';
import { v7 } from './intake-helpers.js';

// B3's closing pass (round b3-final). Each case fails if its finding comes back.

let h: Harness;
afterEach(async () => {
  await h?.close();
});

async function makeIntake(name = 'Support form') {
  const r = await h.api('POST', '/api/v1/intakes', { name });
  expect(r.status).toBe(201);
  return { id: (r.body.intake as { id: string }).id, key: r.body.key as string };
}
const post = (key: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${h.base}/api/v1/intake/submissions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': v7(h.sq.now()), authorization: `Bearer ${key}`, ...headers },
    body: JSON.stringify(body),
  });
const fieldsOf = (id: string) => JSON.parse((h.sq.db.prepare('SELECT fields FROM intake_submissions WHERE id = ?').get(id) as { fields: string }).fields) as Record<string, string>;
const events = (prefix: string) => h.sq.journal.list({ limit: 500 }).filter((e) => e.type.startsWith(prefix));
const READ: GrantRule = { effect: 'allow', action: 'intake.read' as GrantRule['action'], target: '*' };
const stale = () => h.sq.db.prepare('UPDATE sessions SET auth_at = 0').run();
const confirmRequired = (r: { status: number; body: { error?: string } }) => r.status === 403 && r.body.error === 'CONFIRM_REQUIRED';
const owner = () => getPrincipal(h.sq.db, h.sq.ownerId()!)!;

describe('B3 closing pass', () => {
  it('final-2: only the token\'s own span is removed; ordinary prose that looks like an assignment is kept as typed', async () => {
    h = await harness();
    const f = await makeIntake();
    const prose = 'The secret: ORDER12345678 failed again';
    const r = await post(f.key, { message: prose, 'secret: ref': 'x', note: 'call me, token ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8 thanks', hidden: `key tsi_${'A1b2C3d4'.repeat(2)}​${'A1b2C3d4'.repeat(3)} end` });
    expect(r.status).toBe(201);
    const got = fieldsOf(((await r.json()) as { id: string }).id);
    expect(got.message).toBe(prose);
    expect(got['secret: ref']).toBe('x');
    expect(got.note).toBe('call me, token [removed: looked like a credential] thanks');
    expect(got.hidden).toBe('key [removed: looked like a credential] end');
  });

  it('final-4: a new key for a reader, or a new app signed in as one, needs a fresh proof', async () => {
    h = await harness();
    const a = await h.addAgent({ name: 'Reader', vendor: 'openai', reachability: ['pull'], rules: [READ] });
    const b = await h.addAgent({ name: 'Plain', vendor: 'openai', reachability: ['pull'] });
    stale();
    expect(confirmRequired(await h.api('POST', `/api/v1/agents/${a.id}/rotate-key`))).toBe(true);
    expect((await h.api('POST', `/api/v1/agents/${b.id}/rotate-key`)).status).toBe(200);
    expect((await h.api('PUT', '/api/v1/apps', { enabled: true })).status).toBe(200);
    const CALLBACK = 'http://127.0.0.1:9/callback';
    const reg = (await (await fetch(`${h.base}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Local app', redirect_uris: [CALLBACK] }) })).json()) as { client_id: string };
    const challenge = createHash('sha256').update(randomBytes(32).toString('base64url')).digest('base64url');
    const q = new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: CALLBACK, code_challenge: challenge, code_challenge_method: 'S256', state: 's', resource: `${h.base}/mcp` });
    const az = await fetch(`${h.base}/oauth/authorize?${q}`, { redirect: 'manual' });
    const request = new URL(az.headers.get('location')!, h.base).searchParams.get('request')!;
    expect(confirmRequired(await h.api('POST', `/api/v1/apps/requests/${request}`, { agent_id: a.id }))).toBe(true);
  });

  it('final-5: a release is admitted to history before anything becomes readable; without history, nothing is released', async () => {
    h = await harness();
    const f = await makeIntake();
    await post(f.key, { message: 'one' });
    intakeAfterRestore(h.sq);
    const j = h.sq.journal as unknown as { append: (e: unknown) => void };
    const real = j.append.bind(j);
    j.append = () => {
      throw new Error('history unavailable');
    };
    try {
      expect((await h.api('POST', `/api/v1/intakes/${f.id}/held`, { action: 'release' })).status).not.toBe(200);
    } finally {
      j.append = real;
    }
    expect((h.sq.db.prepare('SELECT COUNT(*) AS n FROM intake_submissions WHERE held_since_restore IS NOT NULL').get() as { n: number }).n).toBe(1);
    expect((await h.api('POST', `/api/v1/intakes/${f.id}/held`, { action: 'release' })).status).toBe(200);
    expect(events('intake.held_releas').map((e) => e.type)).toEqual(['intake.held_released', 'intake.held_releasing']);
  });

  it('final-7: a HEAD of the export sends nothing and records nothing', async () => {
    h = await harness();
    const f = await makeIntake();
    await post(f.key, { message: 'one' });
    const r = await fetch(`${h.base}/api/v1/intakes/${f.id}/export`, { method: 'HEAD', headers: { cookie: h.cookie } });
    expect(r.status).toBe(405);
    expect(events('intake.export')).toEqual([]);
  });

  it('final-11: the preview and the fresh-proof check use the rules a new agent really gets, standing denies included', async () => {
    h = await harness();
    // The owner's standing deny for all agents (TensorHall anti-jobs, as the Hall registers it).
    const { registerNewAgentRules } = await import('../src/principals.js');
    registerNewAgentRules(() => ({ rules: [{ effect: 'deny', action: 'intake.read' as GrantRule['action'], target: '*' }], record: () => undefined }));
    try {
      const preview = (await h.api('POST', '/api/v1/access-preview', { rules: [READ] })).body.allowed as string[];
      expect(preview).not.toContain('intake.read');
      stale();
      expect((await h.api('POST', '/api/v1/agents', { name: 'Reader', vendor: 'openai', reachability: ['pull'], rules: [READ] })).status).toBe(200);
    } finally {
      registerNewAgentRules(null);
    }
  });

  it('final-12: repeating one restore keeps its cutoff', async () => {
    h = await harness();
    const f = await makeIntake();
    const at = new Date(h.sq.now()).toISOString();
    intakeAfterRestore(h.sq, at);
    h.clock.advance(60_000);
    const queued = h.sq.now();
    h.clock.advance(60_000);
    intakeAfterRestore(h.sq, at);
    // And a bare repeat that changes nothing keeps it too.
    intakeAfterRestore(h.sq);
    const fresh = (await h.api('POST', `/api/v1/intakes/${f.id}/key`)).body.key as string;
    expect((await post(fresh, { message: 'after the restore' }, { 'idempotency-key': v7(queued) })).status).toBe(201);
    expect((await h.api('GET', `/api/v1/intakes/${f.id}/submissions?held=1`)).body.submissions).toEqual([]);
  });

  it('a3-rc-13: a restore that rolls back after the intake step leaves no history of it; one that commits is recorded once, after commit', async () => {
    h = await harness();
    await makeIntake();
    const keyed = () => (h.sq.db.prepare('SELECT COUNT(*) AS n FROM intakes WHERE key_hash IS NOT NULL').get() as { n: number }).n;
    expect(keyed()).toBe(1);
    // The restore's outer transaction (A3's rule table), failing after the intake rule ran.
    expect(() =>
      h.sq.db.transaction(() => {
        intakeAfterRestore(h.sq, new Date(h.sq.now()).toISOString());
        throw new Error('a later rule failed');
      })(),
    ).toThrow('a later rule failed');
    expect(keyed()).toBe(1);
    expect(events('intake.restored')).toEqual([]);
    expect(flushIntakeRestoreAudit(h.sq)).toBe(false);
    // Committed: nothing in history until the caller appends after its commit; then once, and never again.
    h.sq.db.transaction(() => intakeAfterRestore(h.sq, new Date(h.sq.now()).toISOString()))();
    expect(keyed()).toBe(0);
    expect(events('intake.restored')).toEqual([]);
    expect(flushIntakeRestoreAudit(h.sq)).toBe(true);
    expect(flushIntakeRestoreAudit(h.sq)).toBe(false);
    expect(events('intake.restored').length).toBe(1);
    expect(events('intake.restored')[0]!.payload).toMatchObject({ keys: 1 });
  });

  it('a3-rc-13: a receipt history refused stays, and the worker’s retention pass appends it later', async () => {
    h = await harness();
    await makeIntake();
    const j = h.sq.journal as unknown as { append: (e: unknown) => unknown };
    const real = j.append.bind(j);
    j.append = () => {
      throw new Error('history unavailable');
    };
    try {
      intakeAfterRestore(h.sq, new Date(h.sq.now()).toISOString());
    } finally {
      j.append = real;
    }
    expect(events('intake.restored')).toEqual([]);
    applyIntakeRetention(h.sq);
    expect(events('intake.restored').length).toBe(1);
  });

  it('the cutoff is the restore’s own start time, never a value the restored copy carries', async () => {
    h = await harness();
    const f = await makeIntake();
    // The copy carries a later cutoff (an older install's, or a clock that was wrong once).
    setSetting(h.sq.db, 'intake_restored_at', new Date(h.sq.now() + 7 * 86_400_000).toISOString());
    const at = new Date(h.sq.now()).toISOString();
    intakeAfterRestore(h.sq, at);
    expect(getSetting(h.sq.db, 'intake_restored_at')).toBe(at);
    // A submission made after this restore is taken as new, not held.
    h.clock.advance(60_000);
    const fresh = (await h.api('POST', `/api/v1/intakes/${f.id}/key`)).body.key as string;
    expect((await post(fresh, { message: 'after the restore' }, { 'idempotency-key': v7(h.sq.now()) })).status).toBe(201);
    expect((await h.api('GET', `/api/v1/intakes/${f.id}/submissions?held=1`)).body.submissions).toEqual([]);
  });

  it('final-18: the listing says reading is paused while the Square is', async () => {
    h = await harness();
    await makeIntake();
    expect((await h.api('GET', '/api/v1/intakes')).body.paused).toBe(false);
    h.sq.setPaused(owner(), true);
    expect((await h.api('GET', '/api/v1/intakes')).body.paused).toBe(true);
  });
});

describe('B3 closing pass: the relay example (final-8, 13, 17)', () => {
  const load = async () =>
    (await import(pathToFileURL(path.resolve(import.meta.dirname, '../../../docs/examples/intake-relay/functions/api/contact.js')).href)) as {
      onRequestPost: (c: { request: Request; env: Record<string, string> }) => Promise<Response>;
    };
  const env = { INTAKE_URL: 'https://square.example.test/api/v1/intake/submissions', INTAKE_KEY: 'tsi_example' };
  const req = (body: string | Uint8Array) => new Request('https://site.example.test/api/contact', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body });
  it('no thanks without the Square; invalid text refused; the required fields are named beside the allowed ones', async () => {
    const mod = await load();
    let calls = 0;
    const real = globalThis.fetch;
    globalThis.fetch = (async () => (calls++, new Response(JSON.stringify({ id: `isb_${'a'.repeat(26)}`, stored: 'new' }), { status: 201, headers: { 'content-type': 'application/json' } }))) as typeof fetch;
    try {
      const id = v7(Date.now());
      const bot = await mod.onRequestPost({ request: req(new URLSearchParams({ message: 'hi', website: 'spam', submission_id: id }).toString()), env });
      expect(await bot.text()).not.toMatch(/thanks/i);
      expect((await mod.onRequestPost({ request: req(`message=%FF&submission_id=${id}`), env })).status).toBe(400);
      expect((await mod.onRequestPost({ request: req(new Uint8Array([0x6d, 0x65, 0x73, 0x73, 0x61, 0x67, 0x65, 0x3d, 0xff])), env })).status).toBe(400);
      expect(calls).toBe(0);
    } finally {
      globalThis.fetch = real;
    }
    const src = await (await import('node:fs')).promises.readFile(path.resolve(import.meta.dirname, '../../../docs/examples/intake-relay/functions/api/contact.js'), 'utf8');
    expect(src).toMatch(/const REQUIRED = \[/);
  });
});

// b3-close2 (round b2's B3 leftovers). Each case fails if its finding comes back.
describe('B3 closing pass 2', () => {
  it('QC-b2-1: a webhook signing secret is removed from a value, refused as a field name; every high-precision kind is in the span finder', async () => {
    const { highPrecisionKinds } = await import('@tensorsquare/policy');
    const k = highPrecisionKinds();
    for (const kind of k.detector) expect(k.patterns).toContain(kind);
    h = await harness();
    const f = await makeIntake();
    const secret = `whsec_${'Q2xhc3NpY0V4YW1wbGVTZWNyZXQx'.repeat(2)}`;
    const r = await post(f.key, { message: `the hook secret is ${secret} ok` });
    expect(r.status).toBe(201);
    expect(fieldsOf(((await r.json()) as { id: string }).id).message).toBe('the hook secret is [removed: looked like a credential] ok');
    expect((await post(f.key, { [secret]: 'x' })).status).toBe(400);
  });

  it('QC-b2-2: a new key for a disabled reader needs a fresh proof too', async () => {
    h = await harness();
    const a = await h.addAgent({ name: 'Reader', vendor: 'openai', reachability: ['pull'], rules: [READ] });
    expect((await h.api('PATCH', `/api/v1/agents/${a.id}`, { status: 'disabled' })).status).toBe(200);
    stale();
    expect(confirmRequired(await h.api('POST', `/api/v1/agents/${a.id}/rotate-key`))).toBe(true);
  });

  it('QC-b2-3: an export whose first read fails is recorded as interrupted; a missing intake keeps its plain answer', async () => {
    h = await harness();
    const f = await makeIntake();
    await post(f.key, { message: 'one' });
    const fs = await import('node:fs');
    const db = path.join(h.sq.config.dataDir, 'square.db');
    fs.renameSync(db, `${db}.away`);
    try {
      const r = await fetch(`${h.base}/api/v1/intakes/${f.id}/export`, { headers: { cookie: h.cookie } });
      expect(r.status).toBeGreaterThanOrEqual(500);
    } finally {
      fs.renameSync(`${db}.away`, db);
    }
    expect(events('intake.export').map((e) => e.type)).toEqual(['intake.export_interrupted']);
    expect((await fetch(`${h.base}/api/v1/intakes/itk_${'x'.repeat(26)}/export`, { headers: { cookie: h.cookie } })).status).toBe(404);
    expect(events('intake.export')).toHaveLength(1);
  });

  it('QC-b2-4: without sessionStorage the example form never reuses an old id', async () => {
    const src = await (await import('node:fs')).promises.readFile(path.resolve(import.meta.dirname, '../../../docs/examples/intake-relay/contact.html'), 'utf8');
    expect(src).toMatch(/catch \{\s*id = uuidv7\(\);\s*\}/);
    expect(src).not.toMatch(/fallback/);
  });
});
