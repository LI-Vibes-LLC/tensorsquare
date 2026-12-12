import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createOwner } from '../src/auth/owner.js';
import { readBundle } from '../src/backup/export.js';
import { restoreBundle } from '../src/backup/restore.js';
import { closeSquare, openSquare } from '../src/boot.js';
import { loadConfig } from '../src/config.js';
import type { Square } from '../src/square.js';
import { harness, type Harness } from './helpers.js';

// QC23: the second B8 round.

let h: Harness;
const opened: Square[] = [];

beforeEach(async () => {
  h = await harness();
});

afterEach(async () => {
  for (const s of opened.splice(0)) closeSquare(s);
  await h.close();
});

async function download(s: { base: string; cookie: string; api: Harness['api'] }): Promise<Buffer> {
  const made = await s.api('POST', '/api/v1/exports');
  expect(made.status, JSON.stringify(made.body)).toBe(200);
  const id = (made.body.manifest as { id: string }).id;
  const r = await fetch(`${s.base}/api/v1/exports/${id}/download`, { headers: { cookie: s.cookie } });
  expect(r.status).toBe(200);
  return Buffer.from(await r.arrayBuffer());
}

function fresh(): Square {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-restore-'));
  const s = openSquare(loadConfig({ TS_HANDLE: 'restored', TS_DATA_DIR: dir, TS_PORT: '7999', TS_ALLOW_PRIVATE_AGENT_URLS: '1' }));
  opened.push(s);
  return s;
}

const blobCount = (s: Square) => {
  const root = path.join(s.config.dataDir, 'artifacts');
  return fs.existsSync(root) ? fs.readdirSync(root).reduce((n, d) => n + fs.readdirSync(path.join(root, d)).length, 0) : 0;
};

describe('QC23', () => {
  it('QC23-6: a refused upload leaves nothing on disk', async () => {
    const b = await h.addAgent({ name: 'Builder', vendor: 'anthropic' });
    const w = (await h.api('POST', '/api/v1/work', { title: 'T', goal: 'G', criteria: ['x'], assignee_id: b.id })).body.work as { id: string };
    const c = await h.mcp(b.key);
    await h.tool(c, 'square_work_start', { work_id: w.id });
    await h.tool(c, 'square_artifact_put', { work_id: w.id, name: 'a.txt', media_type: 'text/plain', text: 'one' });
    const before = blobCount(h.sq);
    expect((await h.tool(c, 'square_artifact_put', { work_id: w.id, name: 'a.txt', media_type: 'text/plain', text: 'a different body' })).error).toBe('CONFLICT');
    // History behind its custody bound: refused, and nothing stored.
    h.clock.advance(10 * 60_000);
    expect((await h.tool(c, 'square_artifact_put', { work_id: w.id, name: 'b.txt', media_type: 'text/plain', text: 'another body' })).error).toBeDefined();
    expect(blobCount(h.sq)).toBe(before);
  });

  it('QC23-7: history a Square was restored with comes along when it is exported and restored again', async () => {
    await h.addAgent({ name: 'Fable', vendor: 'anthropic' });
    const first = await download(h);
    const original = readBundle(first).manifest.instance_id;
    // Restore into a second Square served over HTTP, export that, restore into a third.
    const h2 = await harness({ beforeOpen: () => undefined });
    try {
      // h2 already has an owner (the harness makes one): restore into its own fresh one instead, then copy its archive.
      const mid = fresh();
      restoreBundle(mid, first);
      fs.mkdirSync(path.join(h2.sq.config.dataDir, 'restored'), { recursive: true });
      for (const f of fs.readdirSync(path.join(mid.config.dataDir, 'restored'))) fs.copyFileSync(path.join(mid.config.dataDir, 'restored', f), path.join(h2.sq.config.dataDir, 'restored', f));
      const second = readBundle(await download(h2));
      expect(second.inherited?.map((a) => a.manifest.instance_id)).toEqual([original]);
      expect(second.manifest.history.inherited).toBe(1);
    } finally {
      await h2.close();
    }
  });

  it('QC23-8: an artifact file already in place but damaged stops the restore', async () => {
    const b = await h.addAgent({ name: 'Builder', vendor: 'anthropic' });
    const w = (await h.api('POST', '/api/v1/work', { title: 'T', goal: 'G', criteria: ['x'], assignee_id: b.id })).body.work as { id: string };
    const c = await h.mcp(b.key);
    await h.tool(c, 'square_work_start', { work_id: w.id });
    await h.tool(c, 'square_artifact_put', { work_id: w.id, name: 'a.txt', media_type: 'text/plain', text: 'the real bytes' });
    const bytes = await download(h);
    const sha = Object.keys(readBundle(bytes).artifacts)[0]!;
    const target = fresh();
    const f = path.join(target.config.dataDir, 'artifacts', sha.slice(0, 2), sha);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, 'truncat');
    expect(() => restoreBundle(target, bytes)).toThrow(/damaged/);
  });

  it('QC23-11: a restore history couldn’t record is finished by running it again; owner:create waits for it', async () => {
    await h.addAgent({ name: 'Fable', vendor: 'anthropic' });
    const bytes = await download(h);
    const target = fresh();
    const append = target.journal.append;
    target.journal.append = () => {
      throw new Error('history.db is read-only');
    };
    expect(() => restoreBundle(target, bytes)).toThrow();
    target.journal.append = append;
    await expect(createOwner(target.db, target.sealer, { username: 'tom', password: 'correct horse battery', totpSecret: 'JBSWY3DPEHPK3PXP' })).rejects.toThrow(/restore/);
    expect(restoreBundle(target, bytes).paused).toBe(true);
    expect(target.journal.list({ limit: 5 }).map((e) => e.type)).toContain('square.restored');
    await createOwner(target.db, target.sealer, { username: 'tom', password: 'correct horse battery', totpSecret: 'JBSWY3DPEHPK3PXP' });
  });
});
