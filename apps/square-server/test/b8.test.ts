import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createOwner, ownerPrincipalId } from '../src/auth/owner.js';
import { authenticateAgentKey } from '../src/principals.js';
import { readBundle } from '../src/backup/export.js';
import { restoreBundle } from '../src/backup/restore.js';
import { closeSquare, openSquare } from '../src/boot.js';
import { loadConfig } from '../src/config.js';
import { harness, type Harness } from './helpers.js';

// B8: export and restore (AC-25), emergency stop under a history outage (AC-28).

const CANARY = 'sk-canary-b8-0123456789abcdefABCDEF';
let h: Harness;

beforeEach(async () => {
  h = await harness();
});

afterEach(async () => {
  await h.close();
});

async function seeded() {
  const fable = await h.addAgent({ name: 'Fable', vendor: 'anthropic' });
  const gone = await h.addAgent({ name: 'Gone', vendor: 'openai' });
  await h.api('DELETE', `/api/v1/agents/${gone.id}`);
  const t = await h.api('POST', '/api/v1/threads', { to: [fable.id], text: 'Remember the Q3 numbers', ask: true });
  const c = await h.api('POST', '/api/v1/connections', { provider: 'model', name: 'Endpoint', config: { base_url: 'http://127.0.0.1:9/v1', models: ['m1'] }, capabilities: { call: 'on' }, agents: [fable.id] });
  const cid = (c.body.connection as { id: string }).id;
  const link = await h.api('POST', `/api/v1/connections/${cid}/secret-link`, { name: 'api_key' });
  await h.api('POST', '/api/v1/secret-entry', { token: new URL(link.body.url as string).hash.slice(1), value: CANARY });
  h.sq.db.prepare("UPDATE connections SET status = 'connected' WHERE id = ?").run(cid);
  return { fable, gone, thread: t.body.thread_id as string, cid };
}

async function exported(): Promise<Buffer> {
  const made = await h.api('POST', '/api/v1/exports');
  expect(made.status, JSON.stringify(made.body)).toBe(200);
  const id = (made.body.manifest as { id: string }).id;
  const r = await fetch(`${h.base}/api/v1/exports/${id}/download`, { headers: { cookie: h.cookie } });
  expect(r.status).toBe(200);
  return Buffer.from(await r.arrayBuffer());
}

function fresh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-restore-'));
  return openSquare(loadConfig({ TS_HANDLE: 'restored', TS_DATA_DIR: dir, TS_PORT: '7999', TS_ALLOW_PRIVATE_AGENT_URLS: '1' }));
}

describe('B8: export (AC-25)', () => {
  it('a bundle is readable and carries no credential of any kind', async () => {
    const s = await seeded();
    const bytes = await exported();
    const text = gunzipSync(bytes).toString('utf8');
    expect(text).toContain('Remember the Q3 numbers');
    expect(text).not.toContain(CANARY);
    expect(text).not.toContain(s.fable.key);
    expect(text).not.toMatch(/\$argon2/);
    for (const t of ['agent_keys', 'sessions', 'vault_secrets', 'owner', 'recovery_codes', 'delivery_credentials', 'secret_requests', 'oauth_states', 'road_invites']) expect(Object.keys(readBundle(bytes).tables)).not.toContain(t);
    const b = readBundle(bytes);
    expect(b.manifest.history.events).toBeGreaterThan(0);
    expect(b.manifest.excluded.length).toBeGreaterThan(5);
  });

  it('a changed bundle is refused', async () => {
    await seeded();
    const bytes = await exported();
    const j = JSON.parse(gunzipSync(bytes).toString('utf8')) as { tables: { messages: { id: string }[] } };
    j.tables.messages = [];
    expect(() => readBundle(gzipSync(Buffer.from(JSON.stringify(j))))).toThrow(/changed or damaged/);
  });

  it('restoring brings everything back readable and nothing back able to act', async () => {
    const s = await seeded();
    const bytes = await exported();
    const target = fresh();
    try {
      const rep = restoreBundle(target, bytes);
      expect(rep.paused).toBe(true);
      expect(target.paused()).toBe(true);
      // Readable: the conversation is there.
      expect((target.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE thread_id = ?').get(s.thread) as { n: number }).n).toBeGreaterThan(0);
      // Nothing can act: no key works, the removed agent stays removed, the connection has no credential and isn't on.
      expect(authenticateAgentKey(target.db, s.fable.key)).toBeNull();
      expect((target.db.prepare('SELECT status FROM principals WHERE id = ?').get(s.gone.id) as { status: string }).status).toBe('removed');
      expect(target.vault.list(s.cid)).toEqual([]);
      expect((target.db.prepare('SELECT status FROM connections WHERE id = ?').get(s.cid) as { status: string }).status).toBe('setup');
      // Its own history begins by naming what it came from.
      expect(target.journal.list({ limit: 5 }).map((e) => e.type)).toContain('square.restored');
      // The new owner takes over the restored owner (what it did stays attributed to it), not a second owner.
      await createOwner(target.db, target.sealer, { username: 'tom', password: 'correct horse battery', totpSecret: 'JBSWY3DPEHPK3PXP' });
      expect(ownerPrincipalId(target.db)).toBe(h.sq.ownerId());
      expect((target.db.prepare("SELECT COUNT(*) AS n FROM principals WHERE kind = 'owner'").get() as { n: number }).n).toBe(1);
      // And into a Square that isn't fresh, never.
      expect(() => restoreBundle(target, bytes)).toThrow();
    } finally {
      closeSquare(target);
    }
  });
});

describe('B8: emergency stop (AC-28)', () => {
  it('stops everything with history down, shows the gap, and never resumes on its own', async () => {
    const s = await seeded();
    const append = h.sq.journal.append.bind(h.sq.journal);
    h.sq.journal.append = () => {
      throw new Error('custody down');
    };
    const r = await h.api('POST', '/api/v1/emergency', { keys: true });
    h.sq.journal.append = append;
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ paused: true, agents_disabled: 1 });
    expect(r.body.unrecorded as number).toBeGreaterThan(0);
    expect((await h.api('GET', '/api/v1/activity/status')).body.unlogged_controls as number).toBeGreaterThan(0);
    expect(authenticateAgentKey(h.sq.db, s.fable.key)).toBeNull();
    // History back: still paused after the worker runs.
    await h.worker.tick();
    expect(h.sq.paused()).toBe(true);
  });
});
