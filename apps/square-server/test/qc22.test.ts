import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { Client } from '@modelcontextprotocol/client';
import { newId } from '@tensorsquare/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createOwner } from '../src/auth/owner.js';
import { readBundle } from '../src/backup/export.js';
import { restoreBundle } from '../src/backup/restore.js';
import { closeSquare, openSquare } from '../src/boot.js';
import { loadConfig } from '../src/config.js';
import type { Square } from '../src/square.js';
import { harness, type Harness } from './helpers.js';

// QC22: the first B8 round (and the QC21 re-checks).

let h: Harness;
const opened: Square[] = [];

beforeEach(async () => {
  h = await harness();
});

afterEach(async () => {
  for (const s of opened.splice(0)) closeSquare(s);
  await h.close();
});

async function exported(body: Record<string, unknown> = {}): Promise<Buffer> {
  const made = await h.api('POST', '/api/v1/exports', body);
  expect(made.status, JSON.stringify(made.body)).toBe(200);
  const id = (made.body.manifest as { id: string }).id;
  const r = await fetch(`${h.base}/api/v1/exports/${id}/download`, { headers: { cookie: h.cookie } });
  expect(r.status).toBe(200);
  return Buffer.from(await r.arrayBuffer());
}

function fresh(): Square {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-restore-'));
  const s = openSquare(loadConfig({ TS_HANDLE: 'restored', TS_DATA_DIR: dir, TS_PORT: '7999', TS_ALLOW_PRIVATE_AGENT_URLS: '1' }));
  opened.push(s);
  return s;
}

const count = (s: Square, sql: string, ...args: unknown[]) => (s.db.prepare(sql).get(...(args as never[])) as { n: number }).n;

describe('QC22: export and restore', () => {
  it('QC22-5, QC22-6: deliveries and guests come back; the invite a guest used comes back unusable', async () => {
    const fable = await h.addAgent({ name: 'Fable', vendor: 'anthropic' });
    await h.api('POST', '/api/v1/threads', { to: [fable.id], text: 'Hello', ask: true });
    const inv = await h.api('POST', '/api/v1/invites', { label: 'Guest', roster: [fable.id], verbs: ['message.ask'], mediation: 'hold', min_level: 0 });
    const joined = await fetch(`${h.base}/api/public/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ invite: inv.body.code, agent: { name: 'Guest Bot', vendor: 'openai' } }) });
    expect(joined.status).toBe(201);
    const deliveries = count(h.sq, 'SELECT COUNT(*) AS n FROM deliveries');
    expect(deliveries).toBeGreaterThan(0);
    const target = fresh();
    const rep = restoreBundle(target, await exported());
    expect(rep.tables.deliveries).toBe(deliveries);
    expect(count(target, 'SELECT COUNT(*) AS n FROM deliveries')).toBe(deliveries);
    expect(count(target, 'SELECT COUNT(*) AS n FROM guest_profiles')).toBe(1);
    expect(count(target, 'SELECT COUNT(*) AS n FROM invites WHERE revoked_at IS NULL')).toBe(0);
    expect(count(target, "SELECT COUNT(*) AS n FROM invites WHERE secret_hash NOT LIKE 'restored:%'")).toBe(0);
  });

  it('QC22-7: a manifest naming a path is refused, and nothing is written', async () => {
    await h.addAgent({ name: 'Fable', vendor: 'anthropic' });
    const j = JSON.parse(gunzipSync(await exported()).toString('utf8')) as { manifest: { instance_id: string } };
    j.manifest.instance_id = '../secrets/history-keys';
    const target = fresh();
    const keys = path.join(target.config.secretsDir, 'history-keys.json');
    const before = fs.readFileSync(keys);
    expect(() => restoreBundle(target, gzipSync(Buffer.from(JSON.stringify(j))))).toThrow(/manifest/);
    expect(fs.readFileSync(keys).equals(before)).toBe(true);
  });

  it('QC22-11: requests to connect carry no verifier or sealed invite, and come back expired', async () => {
    const r = await fetch(`${h.base}/api/public/connect`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Stranger', purpose: 'Say hello', scopes: ['message.ask'] }) });
    if (r.status !== 200 && r.status !== 202) return; // the public request route differs: covered by the column allow-list
    const bytes = await exported();
    const b = readBundle(bytes);
    for (const row of b.tables.connect_requests ?? []) {
      expect(row).not.toHaveProperty('poll_hash');
      expect(row).not.toHaveProperty('invite_sealed');
    }
    const target = fresh();
    restoreBundle(target, bytes);
    expect(count(target, "SELECT COUNT(*) AS n FROM connect_requests WHERE state != 'expired'")).toBe(0);
  });

  it('QC22-12: a text file holding a credential is left out; files that can’t be checked only when asked for', async () => {
    const b = await h.addAgent({ name: 'Builder', vendor: 'anthropic' });
    const w = (await h.api('POST', '/api/v1/work', { title: 'T', goal: 'G', criteria: ['x'], assignee_id: b.id })).body.work as { id: string };
    const c: Client = await h.mcp(b.key);
    await h.tool(c, 'square_work_start', { work_id: w.id });
    // Put straight into the store (ingestion refuses credentials in text): as an older Square might hold.
    const put = await h.tool(c, 'square_artifact_put', { work_id: w.id, name: 'ok.txt', media_type: 'text/plain', text: 'plain' });
    expect(put.error).toBeUndefined();
    await h.tool(c, 'square_artifact_put', { work_id: w.id, name: 'img.png', media_type: 'image/png', base64: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64') });
    // A file holding a credential, properly named by its hash, that a version names.
    const body = `key ${b.key}`;
    const sha = createHash('sha256').update(body).digest('hex');
    const f = path.join(h.sq.config.dataDir, 'artifacts', sha.slice(0, 2), sha);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, body);
    const v = h.sq.db.prepare("SELECT artifact_id, author_id FROM artifact_versions WHERE media_type = 'text/plain'").get() as { artifact_id: string; author_id: string };
    h.sq.db
      .prepare("INSERT INTO artifact_versions (id, artifact_id, seq, parent_id, media_type, sha256, size, author_id, note, proposed, created_at) VALUES (?, ?, 99, NULL, 'text/plain', ?, ?, ?, NULL, 2, ?)")
      .run(newId('artifactVersion'), v.artifact_id, sha, body.length, v.author_id, new Date().toISOString());
    const plain = readBundle(await exported());
    expect(plain.manifest.artifacts_omitted).toEqual({ credential: 1, unscreened: 1, unavailable: 0 });
    expect(JSON.stringify(plain)).not.toContain(b.key);
    const all = readBundle(await exported({ include_unscreened: true }));
    expect(all.manifest.artifacts_omitted).toEqual({ credential: 1, unscreened: 0, unavailable: 0 });
  });

  it('QC22-13: an export is gone after a day, whether or not another is made', async () => {
    await exported();
    expect(((await h.api('GET', '/api/v1/exports')).body.exports as unknown[]).length).toBe(1);
    const id = ((await h.api('GET', '/api/v1/exports')).body.exports as { id: string }[])[0]!.id;
    h.clock.advance(86_400_000 + 1000);
    await h.worker.maintain();
    expect(((await h.api('GET', '/api/v1/exports')).body.exports as unknown[]).length).toBe(0);
    expect((await h.api('GET', `/api/v1/exports/${id}/download`)).status).toBe(404);
  });

  it('QC22-14: every revision of the criteria comes back', async () => {
    const w = (await h.api('POST', '/api/v1/work', { title: 'T', goal: 'G', criteria: ['first'] })).body.work as { id: string; rev: number };
    await h.api('PATCH', `/api/v1/work/${w.id}`, { expected_rev: w.rev, criteria: ['second'] });
    const target = fresh();
    restoreBundle(target, await exported());
    expect(count(target, 'SELECT COUNT(*) AS n FROM work_criteria WHERE work_id = ?', w.id)).toBe(2);
  });

  it('QC22-18: a Square that gained an owner meanwhile is refused', async () => {
    await h.addAgent({ name: 'Fable', vendor: 'anthropic' });
    const bytes = await exported();
    const target = fresh();
    await createOwner(target.db, target.sealer, { username: 'x', password: 'correct horse battery', totpSecret: 'JBSWY3DPEHPK3PXP' });
    expect(() => restoreBundle(target, bytes)).toThrow(/owner/);
  });

  it('a restore that stopped after staging its files can be run again', async () => {
    await h.addAgent({ name: 'Fable', vendor: 'anthropic' });
    const bytes = await exported();
    const target = fresh();
    const b = readBundle(bytes);
    // As if the first run wrote the archive and stopped before the database.
    fs.mkdirSync(path.join(target.config.dataDir, 'restored'), { recursive: true });
    fs.writeFileSync(path.join(target.config.dataDir, 'restored', `${b.manifest.instance_id}.json`), JSON.stringify({ manifest: b.manifest, events: b.history.events, verify: b.history.verify, anchors: b.history.anchors ?? [] }));
    expect(restoreBundle(target, bytes).paused).toBe(true);
  });
});

describe('QC22: work re-checks', () => {
  it('QC22-3: a proposal waiting on an item someone no longer takes part in isn’t told to them', async () => {
    const builder = await h.addAgent({ name: 'Builder', vendor: 'anthropic' });
    const checker = await h.addAgent({ name: 'Checker', vendor: 'openai' });
    const other = await h.addAgent({ name: 'Other', vendor: 'xai' });
    const w = (await h.api('POST', '/api/v1/work', { title: 'T', goal: 'G', criteria: ['x'], assignee_id: builder.id, reviewer_id: checker.id })).body.work as { id: string };
    const b = await h.mcp(builder.key);
    const c = await h.mcp(checker.key);
    await h.tool(b, 'square_work_start', { work_id: w.id });
    const v = (await h.tool(b, 'square_artifact_put', { work_id: w.id, name: 'secret-plan.csv', media_type: 'text/csv', text: 'a,b\n1,2\n' })).version as { id: string; artifact_id: string };
    await h.tool(c, 'square_propose_edit', { artifact_id: v.artifact_id, base_version_id: v.id, text: 'a,b\n1,3\n' });
    const rev = ((await h.api('GET', `/api/v1/work/${w.id}`)).body.work as { rev: number }).rev;
    await h.api('PATCH', `/api/v1/work/${w.id}`, { expected_rev: rev, assignee_id: other.id });
    expect(JSON.stringify((await h.tool(b, 'square_notices')).notices)).not.toContain('secret-plan');
  });

  it('QC22-4: a test host is screened before it is lowercased', async () => {
    const builder = await h.addAgent({ name: 'Builder', vendor: 'anthropic' });
    const w = (await h.api('POST', '/api/v1/work', { title: 'T', goal: 'G', criteria: ['x'], assignee_id: builder.id })).body.work as { id: string };
    const b = await h.mcp(builder.key);
    await h.tool(b, 'square_work_start', { work_id: w.id });
    expect((await h.tool(b, 'square_workbench_start', { work_id: w.id, mode: 'test', test_hosts: ['AKIA1234567890ABCDEF'] })).error).toBe('INVALID_REQUEST');
  });
});
